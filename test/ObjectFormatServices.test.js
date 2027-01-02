import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import GitPlumbing, {
  GitRepositoryService,
  GitPersistenceService,
  GitSha,
  GitTree,
  ShellRunnerFactory,
  UnsupportedCapabilityError,
} from '../index.js';
import GitCommit from '../src/domain/entities/GitCommit.js';
import GitTreeEntry from '../src/domain/entities/GitTreeEntry.js';
import GitFileMode from '../src/domain/value-objects/GitFileMode.js';
import GitSignature from '../src/domain/value-objects/GitSignature.js';
import GitObjectMissingError from '../src/domain/errors/GitObjectMissingError.js';
import InvalidArgumentError from '../src/domain/errors/InvalidArgumentError.js';
import ValidationError from '../src/domain/errors/ValidationError.js';

// Medium: real git on a fresh bare repository per test (git-stunts/plumbing#34).
//
// Oracle: a repository has one object format, which
// `git rev-parse --show-object-format` reports and which never changes. An id
// of the other format names no object there; handed to git it is a bad object
// (SHA-256 id in a SHA-1 repository) or, worse, an abbreviation git expands
// (SHA-1 id in a SHA-256 repository). The typed services must refuse it before
// any git that would receive it runs, and must read the format at most once
// per GitPlumbing. Every git a test's plumbing runs is recorded; refs are read
// back with git itself, outside plumbing.
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Plumbing Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Plumbing Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const SHA1_ID = 'a'.repeat(40);
const SHA256_ID = 'b'.repeat(64);
const BOTH_FORMATS = /sha1.*sha256|sha256.*sha1/u;
const signature = new GitSignature({ name: 'Plumbing Test', email: 'test@example.com', timestamp: 1767225600 });

/** Runs real git outside plumbing; returns its exit code and trimmed stdout. */
function gitOutside(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return { code: result.status, stdout: String(result.stdout ?? '').trim() };
}

/**
 * GitPlumbing that records the arguments of every git it runs. `reportFormat`
 * makes each object-format read answer that format instead of git.
 */
function recordingPlumbing(repoPath, { reportFormat } = {}) {
  const ports = ShellRunnerFactory.createPorts();
  const calls = [];
  const runner = async (options) => {
    calls.push(options.args);
    if (reportFormat !== undefined && options.args.includes('--show-object-format')) {
      const lines = [
        ...(options.args.includes('--git-path') ? [path.join(repoPath, 'objects')] : []),
        reportFormat,
        ...(options.args.includes('--is-shallow-repository') ? ['false'] : []),
      ];
      return await ports.runner({ ...options, command: 'printf', args: ['%s\\n', ...lines] });
    }
    return await ports.runner(options);
  };
  const sessionRunner = Object.assign(
    async (options) => {
      calls.push(options.args);
      return await ports.sessionRunner(options);
    },
    { capabilities: ports.sessionRunner.capabilities }
  );
  const git = new GitPlumbing({ cwd: repoPath, runner, sessionRunner });
  return { git, calls };
}

const formatReads = (calls) => calls.filter((args) => args.includes('--show-object-format')).length;
const ran = (calls, command) => calls.some((args) => args.includes(command));

async function commitIn(git, content) {
  const blob = await git.execute({ args: ['hash-object', '-w', '--stdin'], input: content });
  const tree = await git.execute({ args: ['mktree'], input: `100644 blob ${blob}\tf.txt\n` });
  return await git.execute({ args: ['commit-tree', tree, '-m', content], env: IDENTITY });
}

describe('object formats in the typed services', () => {
  let repositories;

  beforeEach(() => {
    repositories = [];
  });

  afterEach(() => {
    for (const repoPath of repositories) {
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });

  /** A fresh bare repository of `format`, a plumbing that writes fixtures, and one that records. */
  async function repository(format) {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), `git-plumbing-format-${format}-`));
    repositories.push(repoPath);
    const writer = await GitPlumbing.createDefault({ cwd: repoPath });
    await writer.execute({ args: ['init', '--bare', `--object-format=${format}`] });
    return { repoPath, writer, ...recordingPlumbing(repoPath) };
  }

  describe('updateRef', () => {
    it('refuses a SHA-256 id in a SHA-1 repository before update-ref runs', async () => {
      const { git, calls, repoPath } = await repository('sha1');
      const repo = new GitRepositoryService({ plumbing: git });

      const failure = repo.updateRef({ ref: 'refs/heads/main', newSha: SHA256_ID });
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(BOTH_FORMATS);
      expect(ran(calls, 'update-ref')).toBe(false);
      expect(gitOutside(repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).code).not.toBe(0);
    });

    it('refuses a 40-digit id in a SHA-256 repository instead of expanding it as an abbreviation', async () => {
      const { git, calls, writer, repoPath } = await repository('sha256');
      const commit = await commitIn(writer, 'one');
      const repo = new GitRepositoryService({ plumbing: git });

      const failure = repo.updateRef({ ref: 'refs/heads/main', newSha: commit.slice(0, 40) });
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(BOTH_FORMATS);
      expect(ran(calls, 'update-ref')).toBe(false);
      expect(gitOutside(repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).code).not.toBe(0);
    });

    it('refuses an oldSha of the other format', async () => {
      const { git, calls, writer } = await repository('sha256');
      const commit = await commitIn(writer, 'one');
      const repo = new GitRepositoryService({ plumbing: git });

      await expect(repo.updateRef({ ref: 'refs/heads/main', newSha: commit, oldSha: SHA1_ID })).rejects.toBeInstanceOf(
        InvalidArgumentError
      );
      expect(ran(calls, 'update-ref')).toBe(false);
    });

    it('moves a ref in a SHA-256 repository', async () => {
      const { git, writer, repoPath } = await repository('sha256');
      const first = await commitIn(writer, 'one');
      const second = await commitIn(writer, 'two');
      const repo = new GitRepositoryService({ plumbing: git });

      await repo.updateRef({ ref: 'refs/heads/main', newSha: first });
      await repo.updateRef({ ref: 'refs/heads/main', newSha: GitSha.from(second), oldSha: first });

      expect(gitOutside(repoPath, ['rev-parse', 'refs/heads/main']).stdout).toBe(second);
    });
  });

  describe('writeTree and writeCommit', () => {
    it('refuses a tree entry of the other format before mktree runs', async () => {
      const { git, calls } = await repository('sha1');
      const persistence = new GitPersistenceService({ plumbing: git });
      const tree = new GitTree(null, [new GitTreeEntry({ mode: '100644', sha: SHA256_ID, path: 'f.txt' })]);

      const failure = persistence.writeTree(tree);
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(BOTH_FORMATS);
      expect(ran(calls, 'mktree')).toBe(false);
    });

    it('refuses a commit of the other format before commit-tree runs', async () => {
      const { git, calls } = await repository('sha256');
      const persistence = new GitPersistenceService({ plumbing: git });
      const commit = new GitCommit({
        sha: null,
        treeSha: GitSha.EMPTY_TREE,
        parents: [SHA1_ID],
        author: signature,
        committer: signature,
        message: 'm',
      });

      const failure = persistence.writeCommit(commit);
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(BOTH_FORMATS);
      expect(ran(calls, 'commit-tree')).toBe(false);
    });

    it('writes blobs, a tree, a commit and a ref in a SHA-256 repository', async () => {
      const { git, repoPath } = await repository('sha256');
      const commit = await git.commit({
        branch: 'refs/heads/main',
        message: 'sha256',
        author: signature,
        committer: signature,
        parents: [],
        files: [{ path: 'f.txt', content: 'content' }],
      });

      expect(commit.format).toBe('sha256');
      expect(gitOutside(repoPath, ['rev-parse', 'refs/heads/main']).stdout).toBe(commit.toString());
      expect(gitOutside(repoPath, ['cat-file', '-p', `${commit}:f.txt`]).stdout).toBe('content');
    });
  });

  for (const format of ['sha1', 'sha256']) describe(`writeTree entry snapshots in ${format}`, () => {
    for (const [field, value] of [['mode', '100600'], ['sha', null]]) {
      it(`refuses an invalid ${field} set after construction before starting git`, async () => {
        const { git, calls } = await repository(format);
        const persistence = new GitPersistenceService({ plumbing: git });
        const id = format === 'sha1' ? SHA1_ID : SHA256_ID;
        const entry = new GitTreeEntry({ mode: '160000', sha: id, path: 'sub' });
        const tree = new GitTree(null, [entry]);
        entry[field] = value;

        await expect(persistence.writeTree(tree)).rejects.toBeInstanceOf(ValidationError);
        expect(calls).toEqual([]);
      });
    }

    it('refuses a mutated id of the other format before mktree runs', async () => {
      const { git, calls } = await repository(format);
      const persistence = new GitPersistenceService({ plumbing: git });
      const id = format === 'sha1' ? SHA1_ID : SHA256_ID;
      const otherId = format === 'sha1' ? SHA256_ID : SHA1_ID;
      const entry = new GitTreeEntry({ mode: '160000', sha: id, path: 'sub' });
      const tree = new GitTree(null, [entry]);
      entry.sha = GitSha.from(otherId);

      const failure = persistence.writeTree(tree);
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(BOTH_FORMATS);
      expect(formatReads(calls)).toBe(1);
      expect(ran(calls, 'mktree')).toBe(false);
    });

    it('reads the mode once and uses it for both the mode and the type', async () => {
      const { git, repoPath } = await repository(format);
      const persistence = new GitPersistenceService({ plumbing: git });
      const id = format === 'sha1' ? SHA1_ID : SHA256_ID;
      const entry = new GitTreeEntry({ mode: '160000', sha: id, path: 'sub' });
      const tree = new GitTree(null, [entry]);
      const mode = entry.mode;
      const nextMode = new GitFileMode(GitFileMode.REGULAR);
      let reads = 0;
      Object.defineProperty(entry, 'mode', { get: () => (reads++ === 0 ? mode : nextMode) });

      const sha = await persistence.writeTree(tree);

      expect(reads).toBe(1);
      expect(gitOutside(repoPath, ['ls-tree', sha.toString()]).stdout).toBe(`160000 commit ${id}\tsub`);
    });

    it('reads the id once and writes the id it checked', async () => {
      const { git, repoPath } = await repository(format);
      const persistence = new GitPersistenceService({ plumbing: git });
      const id = format === 'sha1' ? SHA1_ID : SHA256_ID;
      const nextId = GitSha.from('c'.repeat(id.length));
      const entry = new GitTreeEntry({ mode: '160000', sha: id, path: 'sub' });
      const tree = new GitTree(null, [entry]);
      const objectId = entry.sha;
      let reads = 0;
      Object.defineProperty(entry, 'sha', { get: () => (reads++ === 0 ? objectId : nextId) });

      const sha = await persistence.writeTree(tree);

      expect(reads).toBe(1);
      expect(gitOutside(repoPath, ['ls-tree', sha.toString()]).stdout).toBe(`160000 commit ${id}\tsub`);
    });
  });

  describe('reading the format once', () => {
    it('reads the object format at most once for consecutive updateRef calls', async () => {
      const { git, calls, writer } = await repository('sha1');
      const first = await commitIn(writer, 'one');
      const second = await commitIn(writer, 'two');

      await new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/a', newSha: first });
      await new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/b', newSha: second });

      expect(formatReads(calls)).toBeLessThanOrEqual(1);
      expect(calls.filter((args) => args.includes('update-ref'))).toHaveLength(2);
    });

    it('reads the object format at most once across commits, trees and refs', async () => {
      const { git, calls } = await repository('sha1');
      const files = [{ path: 'f.txt', content: 'content' }];
      const options = { branch: 'refs/heads/main', message: 'm', author: signature, committer: signature, files };

      const first = await git.commit({ ...options, parents: [] });
      await git.commit({ ...options, parents: [first] });

      expect(formatReads(calls)).toBeLessThanOrEqual(1);
    });

    it('reuses the format changedFiles read', async () => {
      const { git, calls, writer } = await repository('sha1');
      const base = await commitIn(writer, 'one');
      const head = await commitIn(writer, 'two');

      await git.changedFiles({ base, head });
      await new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/main', newSha: head });

      expect(formatReads(calls)).toBe(1);
    });
  });

  describe('a plumbing on a relative working directory', () => {
    // Review of #37, C1: a plumbing on `.` (the default) runs git wherever the
    // process is, so a format read in one repository says nothing about the
    // next. The format a call checks against is the repository git runs in.
    let original;

    beforeEach(() => {
      original = process.cwd();
    });

    afterEach(() => {
      process.chdir(original);
    });

    it('checks ids against the repository the process is in now, not the one it read first', async () => {
      const sha1 = await repository('sha1');
      const sha256 = await repository('sha256');
      const first = await commitIn(sha1.writer, 'one');
      const second = await commitIn(sha256.writer, 'two');
      const { git, calls } = recordingPlumbing('.');
      const repo = new GitRepositoryService({ plumbing: git });

      process.chdir(sha1.repoPath);
      await repo.updateRef({ ref: 'refs/heads/main', newSha: first });
      process.chdir(sha256.repoPath);
      const failure = repo.updateRef({ ref: 'refs/heads/main', newSha: second.slice(0, 40) });

      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(BOTH_FORMATS);
      expect(calls.filter((args) => args.includes('update-ref'))).toHaveLength(1);
      expect(gitOutside(sha256.repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).code).not.toBe(0);

      await repo.updateRef({ ref: 'refs/heads/main', newSha: second });
      expect(gitOutside(sha256.repoPath, ['rev-parse', 'refs/heads/main']).stdout).toBe(second);
    });

    it('runs the write in the repository whose format it checked, if the process moves meanwhile', async () => {
      // Review of #37, C4: the format read and the write are one operation;
      // a chdir while the read is pending must not move the write.
      const sha1 = await repository('sha1');
      const sha256 = await repository('sha256');
      const target = await commitIn(sha256.writer, 'two');
      const ports = ShellRunnerFactory.createPorts();
      const cwds = [];
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let reading;
      const started = new Promise((resolve) => {
        reading = resolve;
      });
      const runner = async (options) => {
        cwds.push([options.args.includes('update-ref') ? 'update-ref' : 'read', options.cwd]);
        const result = await ports.runner(options);
        if (options.args.includes('--show-object-format')) {
          // git has started in the directory of the read; hold its answer.
          reading();
          await gate;
        }
        return result;
      };
      const repo = new GitRepositoryService({ plumbing: new GitPlumbing({ cwd: '.', runner }) });

      process.chdir(sha1.repoPath);
      const update = repo.updateRef({ ref: 'refs/heads/main', newSha: target.slice(0, 40) });
      await started;
      process.chdir(sha256.repoPath);
      release();
      await update.catch(() => {});

      expect(gitOutside(sha256.repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).code).not.toBe(0);
      expect(gitOutside(sha1.repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).code).not.toBe(0);
      const [[, readIn], ...rest] = cwds;
      for (const [, cwd] of rest) {
        expect(cwd).toBe(readIn);
      }
    });

    it('writes a tree in the repository whose format it checked, if the process moves meanwhile', async () => {
      const sha1 = await repository('sha1');
      const sha256 = await repository('sha256');
      const blob = await sha1.writer.execute({ args: ['hash-object', '-w', '--stdin'], input: 'content' });
      const ports = ShellRunnerFactory.createPorts();
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let reading;
      const started = new Promise((resolve) => {
        reading = resolve;
      });
      const runner = async (options) => {
        const result = await ports.runner(options);
        if (options.args.includes('--show-object-format')) {
          reading();
          await gate;
        }
        return result;
      };
      const persistence = new GitPersistenceService({ plumbing: new GitPlumbing({ cwd: '.', runner }) });
      const tree = new GitTree(null, [new GitTreeEntry({ mode: '100644', sha: blob, path: 'f.txt' })]);

      process.chdir(sha1.repoPath);
      const written = persistence.writeTree(tree);
      await started;
      process.chdir(sha256.repoPath);
      release();
      const sha = await written;

      expect(sha.format).toBe('sha1');
      expect(gitOutside(sha1.repoPath, ['ls-tree', sha.toString()]).stdout).toBe(`100644 blob ${blob}\tf.txt`);
    });
  });

  describe('ids changed while the format is read', () => {
    // Review of #37, C2: GitCommit and GitTreeEntry fields are plain
    // properties. What git receives must be exactly what was checked, however
    // the value changes while the format read is pending.

    /** A recording plumbing whose object-format read waits for `release()`. */
    function gatedPlumbing(repoPath) {
      const ports = ShellRunnerFactory.createPorts();
      const calls = [];
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let reading;
      const started = new Promise((resolve) => {
        reading = resolve;
      });
      const runner = async (options) => {
        calls.push(options.args);
        if (options.args.includes('--show-object-format')) {
          reading();
          await gate;
        }
        return await ports.runner(options);
      };
      return { git: new GitPlumbing({ cwd: repoPath, runner }), calls, started, release };
    }

    it('writeCommit sends the tree and parents it checked', async () => {
      const { repoPath, writer } = await repository('sha256');
      const parent = await commitIn(writer, 'one');
      const tree = await writer.execute({ args: ['mktree'], input: '' });
      const { git, calls, started, release } = gatedPlumbing(repoPath);
      const commit = new GitCommit({
        sha: null,
        treeSha: tree,
        parents: [parent],
        author: signature,
        committer: signature,
        message: 'm',
      });

      const written = new GitPersistenceService({ plumbing: git }).writeCommit(commit);
      await started;
      commit.treeSha = GitSha.from(tree.slice(0, 40));
      commit.parents = [GitSha.from(parent.slice(0, 40))];
      release();
      const sha = await written;

      const commitTree = calls.filter((args) => args.includes('commit-tree'));
      expect(commitTree).toHaveLength(1);
      expect(commitTree[0].filter((arg) => /^[0-9a-f]{40}$/u.test(arg))).toEqual([]);
      expect(commitTree[0]).toEqual(expect.arrayContaining([tree, parent]));
      const body = gitOutside(repoPath, ['cat-file', 'commit', sha.toString()]).stdout;
      expect(body).toContain(`tree ${tree}\nparent ${parent}\n`);
    });

    it('writeTree sends the entries it checked', async () => {
      const { repoPath, writer } = await repository('sha256');
      const blob = await writer.execute({ args: ['hash-object', '-w', '--stdin'], input: 'content' });
      const { git, started, release } = gatedPlumbing(repoPath);
      const entry = new GitTreeEntry({ mode: '100644', sha: blob, path: 'f.txt' });
      const tree = new GitTree(null, [entry]);

      const written = new GitPersistenceService({ plumbing: git }).writeTree(tree);
      await started;
      entry.sha = GitSha.from(blob.slice(0, 40));
      release();
      const sha = await written;

      expect(gitOutside(repoPath, ['ls-tree', sha.toString()]).stdout).toBe(`100644 blob ${blob}\tf.txt`);
    });
  });

  describe('failures named by their id', () => {
    it('reports a missing SHA-256 base by its full 64-digit id', async () => {
      const { writer, git } = await repository('sha256');
      const head = await commitIn(writer, 'one');
      const missing = 'c'.repeat(64);

      const error = await git.changedFiles({ base: missing, head }).then(
        () => null,
        (failure) => failure
      );

      expect(error).toBeInstanceOf(GitObjectMissingError);
      expect(error.details.objectName).toBe(missing);
    });
  });

  describe('an object format plumbing does not know', () => {
    it('is an UnsupportedCapabilityError in every typed API that reads it', async () => {
      const { repoPath, writer } = await repository('sha1');
      const commit = await commitIn(writer, 'one');
      const { git, calls } = recordingPlumbing(repoPath, { reportFormat: 'sha512' });

      await expect(git.changedFiles({ base: commit, head: commit })).rejects.toBeInstanceOf(
        UnsupportedCapabilityError
      );
      await expect(git.openMergeTreeSession({ attributesFrom: commit })).rejects.toMatchObject({
        details: { code: 'UNSUPPORTED_CAPABILITY', objectFormat: 'sha512' },
      });
      await expect(
        new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/main', newSha: commit })
      ).rejects.toMatchObject({ details: { code: 'UNSUPPORTED_CAPABILITY', objectFormat: 'sha512' } });
      expect(ran(calls, 'update-ref') || ran(calls, 'diff-tree') || ran(calls, 'merge-tree')).toBe(false);
    });
  });
});
