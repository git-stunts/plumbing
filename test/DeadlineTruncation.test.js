import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import GitPlumbing from '../index.js';
import ShellRunner from '../ShellRunner.js';

// Oracle: git-stunts/plumbing#71. A command stopped at its deadline did not
// finish, so the output it wrote before the deadline is a prefix, not the
// whole, and execute() must never return it as the command's answer.
//
// Media: a runner fake that ends stdout after a prefix and then reports the
// deadline, as the shell runners do (git-stunts/plumbing#71, section 2d), so
// the prefix is certain; then a real stand-in that never finishes, where only
// the outcome is asserted, because when the deadline fires relative to the
// stand-in's first write depends on scheduling. No assertion reads a clock.
const DEADLINE_MS = 1000;
const PREFIX = 'PART';

/** A runner whose command wrote a prefix and was then stopped at its deadline. */
const stoppedAfterPrefix = async () => ({
  stdoutStream: new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(PREFIX));
      controller.close();
    },
  }),
  exitPromise: Promise.resolve({ code: 1, signal: 'SIGKILL', stderr: '', timedOut: true }),
});

/** A stand-in that writes part of its output and then never finishes. */
const writesPartThenNeverEnds = (options) =>
  ShellRunner.run({
    ...options,
    command: 'sh',
    args: ['-c', `printf ${PREFIX}; exec sleep 100000`],
    timeout: DEADLINE_MS,
  });

/** Settles a call to its answer or its error, so either can be asserted. */
function outcomeOf(promise) {
  return promise.then(
    (stdout) => ({ stdout }),
    (error) => error
  );
}

describe('execute() of a command stopped at its deadline while writing stdout', () => {
  let repoPath;

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-deadline-'));
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it('rejects with a timeout that carries the prefix, never returning it', async () => {
    const git = new GitPlumbing({ runner: stoppedAfterPrefix, cwd: repoPath });

    const outcome = await outcomeOf(git.execute({ args: ['cat-file', 'blob', 'HEAD'] }));

    expect(outcome.stdout).toBeUndefined();
    expect(outcome.details?.timedOut).toBe(true);
    expect(outcome.details?.stdout).toBe(PREFIX);
  });

  it('rejects with a timeout when a real command never finishes', async () => {
    const git = new GitPlumbing({ runner: writesPartThenNeverEnds, cwd: repoPath });

    const outcome = await outcomeOf(git.execute({ args: ['cat-file', 'blob', 'HEAD'] }));

    expect(outcome.stdout).toBeUndefined();
    expect(outcome.details?.timedOut).toBe(true);
  });
});
