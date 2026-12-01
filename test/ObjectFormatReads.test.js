import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import GitPlumbing, { GitRepositoryService, GitPlumbingError, ShellRunnerFactory } from '../index.js';
import GitSignature from '../src/domain/value-objects/GitSignature.js';
import InvalidArgumentError from '../src/domain/errors/InvalidArgumentError.js';
import UnsupportedCapabilityError from '../src/domain/errors/UnsupportedCapabilityError.js';

// Medium: real git on a fresh bare SHA-1 repository per test; only the
// object-format read is answered by a stand-in (git-stunts/plumbing#34, review
// of #37).
//
// Oracle: git-rev-parse(1). `--show-object-format` arrived in git 2.29; an
// older git does not know the option and prints it back as an argument,
// exiting 0 (seen with git 2.22.5). SHA-256 repositories need git 2.29 or
// later, so such a git can only be reading a SHA-1 repository. A format word
// git does report but plumbing does not know (`sha512`) is refused. A failed
// read is not an answer, so it must not be remembered; concurrent first calls
// share one read.
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Plumbing Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Plumbing Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const SHA256_ID = 'b'.repeat(64);
const signature = new GitSignature({ name: 'Plumbing Test', email: 'test@example.com', timestamp: 1767225600 });
/** What an old git prints for `git rev-parse --show-object-format`. */
const ECHOED = '--show-object-format';
const FAIL = Symbol('fail');

/**
 * GitPlumbing over real git that records every git it runs. The `n`th
 * object-format read is answered by `answer(n)`: a string (each line of the
 * read printed as git would, with that string as the format line), or `FAIL`
 * for a read that exits 128.
 */
function plumbingAnswering(repoPath, answer) {
  const ports = ShellRunnerFactory.createPorts();
  const calls = [];
  let reads = 0;
  const runner = async (options) => {
    calls.push(options.args);
    if (!options.args.includes('--show-object-format')) {
      return await ports.runner(options);
    }
    reads += 1;
    const format = answer(reads);
    if (format === FAIL) {
      return await ports.runner({ ...options, command: 'sh', args: ['-c', 'echo "fatal: transient" >&2; exit 128'] });
    }
    const lines = [
      ...(options.args.includes('--git-path') ? [path.join(repoPath, 'objects')] : []),
      format,
      ...(options.args.includes('--is-shallow-repository') ? ['false'] : []),
    ];
    return await ports.runner({ ...options, command: 'printf', args: ['%s\\n', ...lines] });
  };
  const sessionRunner = Object.assign(
    async (options) => {
      calls.push(options.args);
      return await ports.sessionRunner(options);
    },
    { capabilities: ports.sessionRunner.capabilities }
  );
  return { git: new GitPlumbing({ cwd: repoPath, runner, sessionRunner }), calls, reads: () => reads };
}

const ran = (calls, command) => calls.filter((args) => args.includes(command)).length;

async function commitIn(git, content, parents = []) {
  const blob = await git.execute({ args: ['hash-object', '-w', '--stdin'], input: content });
  const tree = await git.execute({ args: ['mktree'], input: `100644 blob ${blob}\tf.txt\n` });
  const parentArgs = parents.flatMap((parent) => ['-p', parent]);
  return await git.execute({ args: ['commit-tree', tree, ...parentArgs, '-m', content], env: IDENTITY });
}

describe('reading the object format', () => {
  let repoPath;
  let writer;

  beforeEach(async () => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-format-read-'));
    writer = await GitPlumbing.createDefault({ cwd: repoPath });
    await writer.execute({ args: ['init', '--bare', '--object-format=sha1'] });
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  describe('from a git older than 2.29', () => {
    it('writes blobs, a tree, a commit and a ref as in a SHA-1 repository', async () => {
      const { git } = plumbingAnswering(repoPath, () => ECHOED);
      const options = { branch: 'refs/heads/main', author: signature, committer: signature };
      const files = [{ path: 'f.txt', content: 'content' }];

      const first = await git.commit({ ...options, message: 'one', parents: [], files });
      const second = await git.commit({ ...options, message: 'two', parents: [first], files });

      expect(second.format).toBe('sha1');
      expect(await writer.execute({ args: ['rev-parse', 'refs/heads/main'] })).toBe(second.toString());
    });

    it('moves a ref and refuses a 64-digit id as the other format', async () => {
      const commit = await commitIn(writer, 'one');
      const { git, calls } = plumbingAnswering(repoPath, () => ECHOED);
      const repo = new GitRepositoryService({ plumbing: git });

      await repo.updateRef({ ref: 'refs/heads/main', newSha: commit });
      const failure = repo.updateRef({ ref: 'refs/heads/other', newSha: SHA256_ID });

      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(/sha256 object id, but the repository uses sha1/u);
      expect(ran(calls, 'update-ref')).toBe(1);
    });

    it('reads an empty answer as a SHA-1 repository too', async () => {
      const commit = await commitIn(writer, 'one');
      const { git } = plumbingAnswering(repoPath, () => '');

      await new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/main', newSha: commit });

      expect(await writer.execute({ args: ['rev-parse', 'refs/heads/main'] })).toBe(commit);
    });

    it('reads the answer changedFiles and merge-tree sessions get the same way', async () => {
      const base = await commitIn(writer, 'a\nb\nc\nd\ne\n');
      const ours = await commitIn(writer, 'A\nb\nc\nd\ne\n', [base]);
      const theirs = await commitIn(writer, 'a\nb\nc\nd\nE\n', [base]);
      const { git } = plumbingAnswering(repoPath, () => ECHOED);

      const files = await git.changedFiles({ base, head: ours });
      const merges = await git.openMergeTreeSession({ attributesFrom: base });
      let result;
      try {
        result = await merges.merge({ ours, theirs });
      } finally {
        await merges.close();
      }

      expect(files.map((file) => file.path)).toEqual(['f.txt']);
      expect(result.kind).toBe('clean');
      expect(result.tree.format).toBe('sha1');
    });
  });

  it('refuses a format word it does not know, naming the repository format', async () => {
    const commit = await commitIn(writer, 'one');
    const { git, calls } = plumbingAnswering(repoPath, () => 'sha512');

    const failure = new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/main', newSha: commit });

    const error = await failure.then(() => null, (thrown) => thrown);
    expect(error).toBeInstanceOf(UnsupportedCapabilityError);
    expect(error.message).toMatch(/repository's object format is sha512/u);
    expect(error.message).not.toMatch(/Runner/u);
    expect(ran(calls, 'update-ref')).toBe(0);
  });

  describe('a failed read', () => {
    it('is not remembered: the next call reads again', async () => {
      const commit = await commitIn(writer, 'one');
      const { git, calls, reads } = plumbingAnswering(repoPath, (n) => (n === 1 ? FAIL : 'sha1'));
      const repo = new GitRepositoryService({ plumbing: git });

      const failure = repo.updateRef({ ref: 'refs/heads/main', newSha: commit });
      const error = await failure.then(() => null, (thrown) => thrown);
      expect(error).toBeInstanceOf(GitPlumbingError);
      expect(error instanceof InvalidArgumentError).toBe(false);
      expect(ran(calls, 'update-ref')).toBe(0);

      await repo.updateRef({ ref: 'refs/heads/main', newSha: commit });

      expect(reads()).toBe(2);
      expect(await writer.execute({ args: ['rev-parse', 'refs/heads/main'] })).toBe(commit);
    });

    it('rejects every call sharing it, and the next call reads again', async () => {
      const commit = await commitIn(writer, 'one');
      const { git, calls, reads } = plumbingAnswering(repoPath, (n) => (n === 1 ? FAIL : 'sha1'));
      const repo = new GitRepositoryService({ plumbing: git });

      const outcomes = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) => repo.updateRef({ ref: `refs/heads/b${i}`, newSha: commit }))
      );

      expect(outcomes.map(({ status }) => status)).toEqual(Array(5).fill('rejected'));
      expect(reads()).toBe(1);
      expect(ran(calls, 'update-ref')).toBe(0);

      await repo.updateRef({ ref: 'refs/heads/main', newSha: commit });
      expect(reads()).toBe(2);
    });
  });

  it('shares one read between concurrent first calls', async () => {
    const commit = await commitIn(writer, 'one');
    const { git, calls, reads } = plumbingAnswering(repoPath, () => 'sha1');
    const repo = new GitRepositoryService({ plumbing: git });

    await Promise.all(Array.from({ length: 5 }, (_, i) => repo.updateRef({ ref: `refs/heads/b${i}`, newSha: commit })));

    expect(reads()).toBe(1);
    expect(ran(calls, 'update-ref')).toBe(5);
  });
});
