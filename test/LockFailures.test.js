import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import GitPlumbing, { CommandRetryPolicy } from '../index.js';
import GitErrorClassifier from '../src/domain/services/GitErrorClassifier.js';
import ShellRunner from '../ShellRunner.js';

// Medium: real git on the runtime that runs the test.
// Oracle: git-stunts/plumbing#112. Git puts names of paths and refs in its
// messages, so the text `lock` alone says nothing. A lock failure is what git
// says about a lock.
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Plumbing Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Plumbing Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const retryPolicy = new CommandRetryPolicy({ maxAttempts: 3, initialDelayMs: 1 });

describe('a failure of real git', () => {
  let directory;
  let git;
  let runs;
  let first;
  let second;

  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'plumbing-locks-'));
    git = new GitPlumbing({
      cwd: directory,
      runner: (options) => {
        runs += 1;
        // The messages that git prints in English.
        return ShellRunner.run({ ...options, env: { ...IDENTITY, LC_ALL: 'C', ...options.env } });
      },
    });
    await git.execute({ args: ['init', '-q'] });
    const tree = await git.execute({ args: ['mktree'], input: '' });
    first = await git.execute({ args: ['commit-tree', tree, '-m', 'one'] });
    second = await git.execute({ args: ['commit-tree', tree, '-p', first, '-m', 'two'] });
    await git.execute({ args: ['update-ref', 'refs/heads/topic', first] });
    await git.execute({ args: ['update-ref', 'HEAD', first] });
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** The error of a command, and how many times git ran. */
  async function failureOf(args) {
    runs = 0;
    const error = await git.execute({ args, retryPolicy }).then(
      (answer) => {
        throw new Error(`expected a rejection, got ${answer}`);
      },
      (caught) => caught
    );
    return { code: error.code, exitCode: error.details.code, runs };
  }

  for (const name of [
    'docs/lock.md',
    'blocks.txt',
    'yarn.lock',
    "x: Unable to create '/x.lock': File exists.",
    "x: cannot lock ref 'refs/heads/x'",
    '/foo.lock\n\nbar',
    "/foo.lock' missing\n\nAnother git process",
    "foo\nfatal: cannot lock ref 'x'\nbar",
    "foo\nfatal: Unable to create '/x.lock': File exists.\nbar",
    'other.txt',
  ]) {
    it(`runs one time for a path that does not exist: ${name}`, async () => {
      expect(await failureOf(['cat-file', 'blob', `HEAD:${name}`])).toEqual({
        code: 'GIT_PLUMBING_ERROR',
        exitCode: 128,
        runs: 1,
      });
    });
  }

  it('runs one time for a ref with a bad name that contains lock', async () => {
    expect(await failureOf(['update-ref', 'refs/heads/a.lock', first])).toMatchObject({
      code: 'GIT_PLUMBING_ERROR',
      runs: 1,
    });
  });

  // Exit code 1 for a deleted ref and 128 for the others.
  for (const [lock, args] of [
    ['index.lock', () => ['read-tree', 'HEAD']],
    ['index.lock', () => ['write-tree']],
    ['refs/heads/topic.lock', () => ['update-ref', 'refs/heads/topic', second]],
    ['refs/heads/topic.lock', () => ['update-ref', 'refs/heads/topic', second, first]],
    ['refs/heads/topic.lock', () => ['update-ref', '-d', 'refs/heads/topic']],
    ['packed-refs.lock', () => ['update-ref', '-d', 'refs/heads/topic']],
  ]) {
    it(`retries \`${args().slice(0, 2).join(' ')}\` while ${lock} exists`, async () => {
      const file = path.join(directory, '.git', lock);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, '');

      expect(await failureOf(args())).toMatchObject({ code: 'GIT_REPOSITORY_LOCKED', runs: 3 });
    });
  }

  // git says `cannot lock ref`, and consumers read this class as a lost race.
  it('keeps a failed compare-and-swap of update-ref a lock failure', async () => {
    for (const expected of [second, '0'.repeat(40)]) {
      expect(await failureOf(['update-ref', 'refs/heads/topic', second, expected])).toMatchObject({
        code: 'GIT_REPOSITORY_LOCKED',
        runs: 3,
      });
    }
  });
});

describe('the messages of git about a lock', () => {
  const codeOf = (stderr, code = 128) =>
    new GitErrorClassifier().classify({ code, stderr, args: [], traceId: 't', latency: 0, operation: 'op' }).code;
  const LOCKED = 'GIT_REPOSITORY_LOCKED';
  const OTHER = 'GIT_PLUMBING_ERROR';

  it('reads each message that names a lock', () => {
    for (const stderr of [
      "warning: something else\nfatal: Unable to create '/r/.git/shallow.lock': File exists.\n\nAnother git process",
      "fatal: prepare: cannot lock ref 'refs/heads/a': Unable to create '/r/.git/refs/heads/a.lock': File exists.\n",
      'error: could not lock config file .git/config: File exists\nfatal: could not set a',
      "fatal: cannot lock ref 'refs/heads/a'",
      "fatal: update_ref failed for ref 'refs/heads/z': cannot lock references\n",
      // Another language: the lock file, an empty line, and the advice of git.
      "Schwerwiegend: Konnte '/r/.git/index.lock' nicht erstellen: Datei existiert.\n\nEin anderer Git-Prozess",
      "fatal: Konnte 'C:/r/.git/index.lock' nicht erstellen: Datei existiert.\n\nEin anderer Git-Prozess",
    ]) {
      expect([stderr, codeOf(stderr)]).toEqual([stderr, LOCKED]);
    }
  });

  it('does not read a lock from another failure', () => {
    for (const stderr of [
      "fatal: Unable to create '/r/.git/index.lock': Permission denied",
      "fatal: update_ref failed for ref 'refs/heads/topic': cannot lock ref 'refs/heads/topic': Unable to create '/r/.git/refs/heads/topic.lock': Permission denied",
      "error: cannot lock ref 'refs/heads/topic': Unable to create '/r/.git/refs/heads/topic.lock': No space left on device",
      "fatal: could not open '/r/yarn.lock' for reading: No such file or directory",
      'fatal: cannot remove a locked working tree;\nuse remove -f -f',
      'fatal: remote blocked the push',
    ]) {
      expect([stderr, codeOf(stderr)]).toEqual([stderr, OTHER]);
    }
  });

  it('reads a lock that is held for each exit code, and a refused ref only for 128', () => {
    expect(codeOf("error: Unable to create '/r/.git/packed-refs.lock': File exists.", 1)).toBe(LOCKED);
    expect(codeOf('error: could not lock config file .git/config: File exists', 255)).toBe(LOCKED);
    expect(codeOf("error: cannot lock ref 'refs/heads/a': is at 1 but expected 2", 1)).toBe(OTHER);
  });
});
