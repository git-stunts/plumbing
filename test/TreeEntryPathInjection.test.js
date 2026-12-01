import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import GitPlumbing, {
  GitRepositoryService,
  GitPersistenceService,
  GitTree,
  ShellRunnerFactory,
} from '../index.js';
import GitTreeEntry from '../src/domain/entities/GitTreeEntry.js';
import ValidationError from '../src/domain/errors/ValidationError.js';
import GitSignature from '../src/domain/value-objects/GitSignature.js';

// Medium: real git on a fresh bare repository per test, SHA-1 and SHA-256
// (git-stunts/plumbing#84).
//
// Oracle: `git mktree` reads one entry per line, so a path holding a newline
// ends its line early and git reads the rest as another entry, and a NUL ends
// the name git keeps. Such a path must be refused with ValidationError before
// any git runs. Every git a test's plumbing runs is recorded; trees are read
// back with `git ls-tree -z`, run outside plumbing.
const PINNED = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const signature = new GitSignature({ name: 'Plumbing Test', email: 'test@example.com', timestamp: 1767225600 });

/** Runs real git outside plumbing; returns its exit code and raw stdout. */
function gitOutside(cwd, args, input) {
  const result = spawnSync('git', args, { cwd, input, env: { PATH: process.env.PATH, HOME: cwd, ...PINNED } });
  return { code: result.status, stdout: String(result.stdout ?? '') };
}

/** The entries of a tree as git lists them: `<mode> <type> <id>\t<name>`. */
function listTree(repoPath, treeId) {
  const listed = gitOutside(repoPath, ['ls-tree', '-z', treeId]);
  expect(listed.code).toBe(0);
  return listed.stdout.split('\0').filter((record) => record !== '');
}

/** GitPlumbing that records the arguments of every git it runs. */
function recordingPlumbing(repoPath) {
  const ports = ShellRunnerFactory.createPorts();
  const calls = [];
  const runner = async (options) => {
    calls.push(options.args);
    return await ports.runner(options);
  };
  const sessionRunner = Object.assign(
    async (options) => {
      calls.push(options.args);
      return await ports.sessionRunner(options);
    },
    { capabilities: ports.sessionRunner.capabilities }
  );
  return { git: new GitPlumbing({ cwd: repoPath, runner, sessionRunner }), calls };
}

for (const format of ['sha1', 'sha256']) describe(`tree entry paths in a ${format} repository`, () => {
  let repoPath;
  let blobId;
  let otherId;

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), `git-plumbing-tree-path-${format}-`));
    expect(gitOutside(repoPath, ['init', '-q', '--bare', `--object-format=${format}`]).code).toBe(0);
    blobId = gitOutside(repoPath, ['hash-object', '-w', '--stdin'], 'content\n').stdout.trim();
    otherId = gitOutside(repoPath, ['hash-object', '-w', '--stdin'], 'other\n').stdout.trim();
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  // A gitlink names a commit git need not have, so mktree takes any id for it.
  const injected = () => `a\n160000 commit ${'c'.repeat(blobId.length)}\tsmuggled`;
  const UNSAFE = [
    ['a newline', () => injected()],
    ['a NUL byte', () => 'a\0b'],
  ];

  it('refuses a path with a newline before git runs, so no entry is smuggled in', async () => {
    const { git, calls } = recordingPlumbing(repoPath);
    const persistence = new GitPersistenceService({ plumbing: git });

    const failure = (async () =>
      await persistence.writeTree(new GitTree(null, [{ mode: '100644', sha: blobId, path: injected() }])))();

    await expect(failure).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  it('refuses a path with a NUL byte before git runs', async () => {
    const { git, calls } = recordingPlumbing(repoPath);
    const persistence = new GitPersistenceService({ plumbing: git });

    const failure = (async () =>
      await persistence.writeTree(new GitTree(null, [{ mode: '100644', sha: blobId, path: 'a\0b' }])))();

    await expect(failure).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  for (const [name, unsafePath] of UNSAFE) it(`refuses ${name} written into an entry after it was built, before git runs`, async () => {
    const { git, calls } = recordingPlumbing(repoPath);
    const persistence = new GitPersistenceService({ plumbing: git });
    const entry = new GitTreeEntry({ mode: '100644', sha: blobId, path: 'a' });
    const tree = new GitTree(null, [entry]);
    entry.path = unsafePath();

    await expect(persistence.writeTree(tree)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  for (const [name, unsafePath] of UNSAFE) it(`createCommitFromFiles refuses a file path with ${name} before git runs`, async () => {
    const { git, calls } = recordingPlumbing(repoPath);
    const repo = new GitRepositoryService({ plumbing: git });

    const failure = repo.createCommitFromFiles({
      branch: 'refs/heads/main',
      message: 'smuggle',
      author: signature,
      committer: signature,
      parents: [],
      files: [
        { path: 'safe.txt', content: 'safe\n' },
        { path: unsafePath(), content: 'content\n' },
      ],
    });

    await expect(failure).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
    expect(gitOutside(repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).code).not.toBe(0);
  });

  /** Makes `target.path` read `first` once and an injected path on every later read. */
  const pathThatChanges = (target, first) => {
    let reads = 0;
    Object.defineProperty(target, 'path', {
      get: () => (reads++ === 0 ? first : injected()),
      configurable: true,
    });
  };

  it('writes the path it checked, even when the entry path reads differently the next time', async () => {
    const { git } = recordingPlumbing(repoPath);
    const persistence = new GitPersistenceService({ plumbing: git });
    const entry = new GitTreeEntry({ mode: '100644', sha: blobId, path: 'safe' });
    const tree = new GitTree(null, [entry]);
    pathThatChanges(entry, 'safe');

    const treeId = await persistence.writeTree(tree);

    expect(listTree(repoPath, treeId.toString())).toEqual([`100644 blob ${blobId}\tsafe`]);
  });

  it('createCommitFromFiles writes the file path it checked, even when it reads differently the next time', async () => {
    const { git } = recordingPlumbing(repoPath);
    const repo = new GitRepositoryService({ plumbing: git });
    const file = { content: 'content\n' };
    pathThatChanges(file, 'safe.txt');

    const commitId = await repo.createCommitFromFiles({
      branch: null,
      message: 'checked once',
      author: signature,
      committer: signature,
      parents: [],
      files: [file],
    });

    expect(listTree(repoPath, `${commitId}^{tree}`)).toEqual([`100644 blob ${blobId}\tsafe.txt`]);
  });

  // Without -z, git mktree C-unquotes a name that starts with `"` and ignores
  // anything after the closing quote, so these would be stored renamed.
  for (const [name, paths] of [
    ['git would unquote or rename', ['"x"', '"x"tail', '"a\\nb"', '"x\\000y"', '"\\056git"', '"same"', 'same']],
    ['git would refuse as invalid quoting', ['"', '"\\"', '"\\q"']],
  ]) it(`writes paths that start with a double quote byte for byte: ${name}`, async () => {
    const { git } = recordingPlumbing(repoPath);
    const persistence = new GitPersistenceService({ plumbing: git });

    const treeId = await persistence.writeTree(
      new GitTree(null, paths.map((entryPath) => ({ mode: '100644', sha: blobId, path: entryPath })))
    );

    expect(listTree(repoPath, treeId.toString()).sort()).toEqual(
      paths.map((entryPath) => `100644 blob ${blobId}\t${entryPath}`).sort()
    );
  });

  it('writes a tree that holds exactly the valid entries it was given', async () => {
    const { git } = recordingPlumbing(repoPath);
    const persistence = new GitPersistenceService({ plumbing: git });
    const entries = [
      { mode: '100644', sha: blobId, path: 'a' },
      { mode: '100755', sha: otherId, path: 'with space and\ttab' },
      { mode: '100644', sha: otherId, path: 'ünïcode' },
    ];

    const treeId = await persistence.writeTree(new GitTree(null, entries));

    expect(treeId.format).toBe(format);
    expect(listTree(repoPath, treeId.toString())).toEqual(
      entries.map(({ mode, sha, path: name }) => `${mode} blob ${sha}\t${name}`)
    );
  });
});
