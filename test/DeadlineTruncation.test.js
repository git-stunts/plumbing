import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import GitPlumbing from '../index.js';
import ShellRunner from '../ShellRunner.js';

// Oracle: git-stunts/plumbing#71. A command stopped at its deadline did not
// finish, so a reader of its output must never see a clean end of stream: the
// bytes it has are a prefix, not the whole.
//
// Medium: real pipes and a stand-in that writes part of its output and never
// finishes, so only the deadline can end it. No assertion reads a clock and
// nothing races the deadline.
const DEADLINE_MS = 1000;
const BLOB_BYTES = 4 * 1024 * 1024;

/** A stand-in that writes part of its output and then never finishes. */
const writesPartThenNeverEnds = (options) =>
  ShellRunner.run({
    ...options,
    command: 'sh',
    args: ['-c', 'printf PART; exec sleep 100000'],
    timeout: DEADLINE_MS,
  });

describe('a command stopped at its deadline while writing stdout', () => {
  let repoPath;
  let oid;

  beforeEach(async () => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-deadline-'));
    const setup = await GitPlumbing.createDefault({ cwd: repoPath });
    await setup.execute({ args: ['init'] });
    oid = await setup.execute({
      args: ['hash-object', '-w', '--stdin'],
      input: new Uint8Array(BLOB_BYTES).fill(0x78),
    });
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it('fails execute() with a timeout instead of returning the partial output', async () => {
    const git = new GitPlumbing({ runner: writesPartThenNeverEnds, cwd: repoPath });

    const outcome = await git.execute({ args: ['cat-file', 'blob', oid] }).then(
      (stdout) => ({ stdout }),
      (error) => error
    );

    expect(outcome.stdout).toBeUndefined();
    expect(outcome.details?.timedOut).toBe(true);
    expect(outcome.details?.stdout).toBe('PART');
  });
});
