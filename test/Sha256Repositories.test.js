import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import GitPlumbing, { GitSha, ShellRunnerFactory } from '../index.js';
import InvalidArgumentError from '../src/domain/errors/InvalidArgumentError.js';

// Medium: real git on a fresh bare repository per test, SHA-256 unless a test
// says otherwise, built from objects (no index, no working tree).
//
// Oracle: git itself (git-stunts/plumbing#34). changedFiles() is compared
// with `git diff-tree -r -z --raw --no-abbrev -M -l0` and
// `git diff-tree -r -z --numstat -M -l0`, and each merge with plain
// `git merge-tree --write-tree`, all run separately through
// node:child_process, outside plumbing. The empty trees are what
// `git mktree` writes from no input in a repository of each format.
//
// The whole file runs with GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1
// and HOME in a temporary directory, so the host's configuration reaches
// neither plumbing nor the oracle.
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Plumbing Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Plumbing Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const PINNED = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
const SHA1_ID = 'a'.repeat(40);
const SHA256_ID = 'b'.repeat(64);

const bytes = (text) => ENCODER.encode(text);
const hex = (value) => Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const lines = (count, edit = {}) =>
  Array.from({ length: count }, (_, i) => `${edit[i + 1] ?? `line ${i + 1}`}\n`).join('');

let home;

/** Runs real git outside plumbing, with nothing of the host's configuration. */
function gitOutside(cwd, args, input) {
  const result = spawnSync('git', args, {
    cwd,
    env: { PATH: process.env.PATH, HOME: home, ...PINNED, ...IDENTITY },
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: result.status, stdout: new Uint8Array(result.stdout ?? []), stderr: String(result.stderr ?? '') };
}

/** Splits -z output into NUL-terminated byte fields. */
function zFields(output) {
  const fields = [];
  let start = 0;
  for (let i = 0; i < output.length; i++) {
    if (output[i] === 0) {
      fields.push(output.slice(start, i));
      start = i + 1;
    }
  }
  return fields;
}

/** git's `--raw -z` records, each with its paths as hex. */
function rawOracle(repoPath, base, head) {
  const { stdout } = gitOutside(repoPath, [
    `--attr-source=${head}`, 'diff-tree', '-r', '-z', '--raw', '--no-abbrev', '-M', '-l0', `${base}`, `${head}`,
  ]);
  const fields = zFields(stdout);
  const records = [];
  for (let i = 0; i < fields.length; ) {
    const [previousMode, mode, previousOid, oid, statusField] = DECODER.decode(fields[i]).slice(1).split(' ');
    const status = statusField[0];
    const score = statusField.length > 1 ? Number(statusField.slice(1)) : null;
    const moved = status === 'R' || status === 'C';
    records.push({
      status, score, previousMode, mode, previousOid, oid,
      previous: moved ? hex(fields[i + 1]) : undefined,
      path: hex(fields[i + (moved ? 2 : 1)]),
    });
    i += moved ? 3 : 2;
  }
  return records;
}

/** git's `--numstat -z` records, each with its paths as hex. */
function numstatOracle(repoPath, base, head) {
  const { stdout } = gitOutside(repoPath, [
    `--attr-source=${head}`, 'diff-tree', '-r', '-z', '--numstat', '-M', '-l0', `${base}`, `${head}`,
  ]);
  const fields = zFields(stdout);
  const records = [];
  for (let i = 0; i < fields.length; ) {
    const text = fields[i];
    const firstTab = text.indexOf(0x09);
    const secondTab = text.indexOf(0x09, firstTab + 1);
    const added = DECODER.decode(text.slice(0, firstTab));
    const removed = DECODER.decode(text.slice(firstTab + 1, secondTab));
    const counts = {
      added: added === '-' ? null : Number(added),
      removed: removed === '-' ? null : Number(removed),
      binary: added === '-',
    };
    if (secondTab === text.length - 1) {
      records.push({ ...counts, previous: hex(fields[i + 1]), path: hex(fields[i + 2]) });
      i += 3;
    } else {
      records.push({ ...counts, previous: undefined, path: hex(text.slice(secondTab + 1)) });
      i += 1;
    }
  }
  return records;
}

/** Plain `git merge-tree --write-tree`: its tree, whether it was clean, and the conflicted paths. */
function mergeOracle(repoPath, ours, theirs) {
  const { code, stdout } = gitOutside(repoPath, [
    'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', `${ours}`, `${theirs}`,
  ]);
  const [tree, ...rest] = zFields(stdout).map((field) => DECODER.decode(field));
  return { kind: code === 0 ? 'clean' : 'conflicted', tree, paths: rest.filter((field) => field !== '') };
}

const byHexPath = (records) => [...records].sort((a, b) => a.path.localeCompare(b.path));

async function freshRepository(objectFormat = 'sha256') {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), `git-plumbing-${objectFormat}-`));
  const git = await GitPlumbing.createDefault({ cwd: repoPath });
  await git.execute({ args: ['init', '--bare', `--object-format=${objectFormat}`] });
  return { git, repoPath };
}

/** GitPlumbing that records the arguments of every git it runs, buffered or in a session. */
function recordingPlumbing(repoPath) {
  const ports = ShellRunnerFactory.createPorts();
  const calls = [];
  const git = new GitPlumbing({
    cwd: repoPath,
    runner: async (options) => {
      calls.push(options.args);
      return await ports.runner(options);
    },
    sessionRunner: Object.assign(
      async (options) => {
        calls.push(options.args);
        return await ports.sessionRunner(options);
      },
      { capabilities: ports.sessionRunner.capabilities }
    ),
  });
  return { git, calls };
}

/** Only the version check and the format read ran: no git saw an id. */
const onlyProbes = (calls) => calls.every((args) => args[0] === '--version' || args[0] === 'rev-parse');

async function writeBlob(git, content) {
  return await git.execute({
    args: ['hash-object', '-w', '--stdin'],
    input: typeof content === 'string' ? bytes(content) : content,
  });
}

/** Writes a tree from `[name, spec]` entries, as test/ChangedFiles.test.js does. */
async function writeTree(git, entries) {
  let input = '';
  for (const [name, spec] of entries) {
    if (typeof spec === 'string' || spec instanceof Uint8Array) {
      input += `100644 blob ${await writeBlob(git, spec)}\t${name}\n`;
    } else if (spec.gitlink !== undefined) {
      input += `160000 commit ${spec.gitlink}\t${name}\n`;
    } else if (spec.tree !== undefined) {
      input += `040000 tree ${await writeTree(git, spec.tree)}\t${name}\n`;
    } else {
      input += `${spec.mode} blob ${await writeBlob(git, spec.content)}\t${name}\n`;
    }
  }
  return await git.execute({ args: ['mktree'], input });
}

async function writeCommit(git, entries, parents = []) {
  const tree = await writeTree(git, entries);
  const parentArgs = parents.flatMap((parent) => ['-p', `${parent}`]);
  return GitSha.from(
    await git.execute({ args: ['commit-tree', tree, ...parentArgs, '-m', 'fixture'], env: IDENTITY })
  );
}

/** An edit, an addition, a deletion, a rename, a binary file, a gitlink bump, a symlink and a mode change. */
async function richPair(git) {
  const emptyTree = GitSha.emptyTree('sha256').toString();
  const subBefore = await git.execute({ args: ['commit-tree', emptyTree, '-m', 'before'], env: IDENTITY });
  const subAfter = await git.execute({ args: ['commit-tree', emptyTree, '-m', 'after'], env: IDENTITY });
  const base = await writeCommit(git, [
    ['edit.txt', 'one\ntwo\nthree\n'],
    ['delete.txt', 'gone\n'],
    ['moved.txt', lines(50)],
    ['image.bin', new Uint8Array([0, 1, 2, 3])],
    ['src', { tree: [['deep.js', lines(12)]] }],
    ['vendor', { gitlink: subBefore }],
    ['link', { mode: '120000', content: 'edit.txt' }],
    ['run.sh', 'echo run\n'],
  ]);
  const head = await writeCommit(git, [
    ['edit.txt', 'one\nTWO\nthree\nfour\n'],
    ['add.txt', 'new\n'],
    ['moved again.txt', lines(50)],
    ['image.bin', new Uint8Array([0, 1, 2, 4, 5])],
    ['src', { tree: [['deep.js', lines(12, { 3: 'line three' })]] }],
    ['vendor', { gitlink: subAfter }],
    ['link', { mode: '120000', content: 'add.txt' }],
    ['run.sh', { mode: '100755', content: 'echo run\n' }],
  ]);
  return { base, head };
}

/** Base `a..e`; ours changes the first line, theirs the last, other the first differently. */
async function linePairs(git) {
  const base = await writeCommit(git, [['f.txt', 'a\nb\nc\nd\ne\n']]);
  const ours = await writeCommit(git, [['f.txt', 'A\nb\nc\nd\ne\n']], [base]);
  const theirs = await writeCommit(git, [['f.txt', 'a\nb\nc\nd\nE\n']], [base]);
  const other = await writeCommit(git, [['f.txt', 'Z\nb\nc\nd\ne\n']], [base]);
  return { base, ours, theirs, other };
}

// One enclosing suite, so the environment hooks below are suite hooks: Deno's
// BDD runner refuses a global hook once a test is registered.
describe('SHA-256 repositories', () => {
  let savedEnvironment;
  let repositories;

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-home-'));
    savedEnvironment = Object.fromEntries(
      ['HOME', 'XDG_CONFIG_HOME', ...Object.keys(PINNED)].map((key) => [key, process.env[key]])
    );
    Object.assign(process.env, PINNED, { HOME: home });
    delete process.env.XDG_CONFIG_HOME;
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    repositories = [];
  });

  afterEach(() => {
    for (const repoPath of repositories) {
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });

  async function repository(objectFormat) {
    const created = await freshRepository(objectFormat);
    repositories.push(created.repoPath);
    return created;
  }

  it('names the empty tree of each format as git does', async () => {
    for (const format of ['sha1', 'sha256']) {
      const { repoPath } = await repository(format);
      const written = DECODER.decode(gitOutside(repoPath, ['mktree'], '').stdout).trim();

      expect(GitSha.emptyTree(format).toString()).toBe(written);
    }
  });

  describe('changedFiles', () => {
    it('reports each status, mode and object id as git diff-tree --raw does', async () => {
      const { git, repoPath } = await repository();
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base, head });
      const oracle = rawOracle(repoPath, base, head);

      expect(oracle).toHaveLength(9);
      expect(oracle.every(({ oid }) => oid.length === 64)).toBe(true);
      expect(
        byHexPath(
          files.map((file) => ({
            status: file.status,
            score: file.score,
            previousMode: file.previousMode,
            mode: file.mode,
            previousOid: `${file.previousOid}`,
            oid: `${file.oid}`,
            previous: file.previousPathBytes && hex(file.previousPathBytes),
            path: hex(file.pathBytes),
          }))
        )
      ).toEqual(byHexPath(oracle));
    });

    it('counts every file as git diff-tree --numstat counts it', async () => {
      const { git, repoPath } = await repository();
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base: `${base}`, head: `${head}` });

      expect(
        byHexPath(
          files.map((file) => ({
            added: file.added,
            removed: file.removed,
            binary: file.binary,
            previous: file.previousPathBytes && hex(file.previousPathBytes),
            path: hex(file.pathBytes),
          }))
        )
      ).toEqual(byHexPath(numstatOracle(repoPath, base, head)));
    });

    it('rejects a SHA-1 id in a SHA-256 repository before any git sees it', async () => {
      const { repoPath } = await repository('sha256');
      const { git, calls } = recordingPlumbing(repoPath);

      const failure = git.changedFiles({ base: SHA1_ID, head: 'c'.repeat(40) });
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(/sha1.*sha256|sha256.*sha1/u);
      expect(onlyProbes(calls)).toBe(true);
    });

    it('rejects a SHA-256 id in a SHA-1 repository before any git sees it', async () => {
      const { repoPath } = await repository('sha1');
      const { git, calls } = recordingPlumbing(repoPath);

      const failure = git.changedFiles({ base: SHA256_ID, head: 'c'.repeat(64) });
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(/sha1.*sha256|sha256.*sha1/u);
      expect(onlyProbes(calls)).toBe(true);
    });

    it('rejects an attributesFrom of the other format', async () => {
      const { git: writer, repoPath } = await repository('sha256');
      const { base, head } = await richPair(writer);
      const { git, calls } = recordingPlumbing(repoPath);

      await expect(git.changedFiles({ base, head, attributesFrom: SHA1_ID })).rejects.toBeInstanceOf(
        InvalidArgumentError
      );
      expect(onlyProbes(calls)).toBe(true);
    });

    it('rejects ids of two formats without running git', async () => {
      const { repoPath } = await repository('sha256');
      const { git, calls } = recordingPlumbing(repoPath);

      await expect(git.changedFiles({ base: SHA1_ID, head: SHA256_ID })).rejects.toBeInstanceOf(
        InvalidArgumentError
      );
      expect(calls).toEqual([]);
    });
  });

  describe('merge-tree sessions', () => {
    it('answers a clean and a conflicted merge as plain git merge-tree does', async () => {
      const { git, repoPath } = await repository();
      const { base, ours, theirs, other } = await linePairs(git);
      const merges = await git.openMergeTreeSession({ attributesFrom: base });
      let results;
      try {
        results = await merges.mergeMany([
          { ours, theirs },
          { ours: `${ours}`, theirs: `${other}` },
        ]);
      } finally {
        await merges.close();
      }
      const clean = mergeOracle(repoPath, ours, theirs);
      const conflicted = mergeOracle(repoPath, ours, other);

      expect(clean.tree).toHaveLength(64);
      expect(clean.kind).toBe('clean');
      expect(conflicted.kind).toBe('conflicted');
      expect(results.map((result) => result.toJSON())).toEqual([
        { kind: 'clean', tree: clean.tree },
        { kind: 'conflicted', tree: conflicted.tree, paths: conflicted.paths },
      ]);
    });

    it('rejects a SHA-256 attributesFrom in a SHA-1 repository before any git sees it', async () => {
      const { repoPath } = await repository('sha1');
      const { git, calls } = recordingPlumbing(repoPath);

      const failure = git.openMergeTreeSession({ attributesFrom: SHA256_ID });
      await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(failure).rejects.toThrow(/sha1.*sha256|sha256.*sha1/u);
      expect(onlyProbes(calls)).toBe(true);
    });

    it('rejects a pair of the other format before merge-tree runs', async () => {
      for (const [format, foreign] of [
        ['sha256', SHA1_ID],
        ['sha1', SHA256_ID],
      ]) {
        const { git: writer, repoPath } = await repository(format);
        const { base, ours } = await linePairs(writer);
        const { git, calls } = recordingPlumbing(repoPath);
        const merges = await git.openMergeTreeSession({ attributesFrom: base });
        const opened = calls.length;
        try {
          const failure = merges.mergeMany([{ ours, theirs: foreign }]);
          await expect(failure).rejects.toBeInstanceOf(InvalidArgumentError);
          await expect(failure).rejects.toThrow(/sha1.*sha256|sha256.*sha1/u);
          await expect(merges.merge({ ours: foreign, theirs: foreign })).rejects.toBeInstanceOf(
            InvalidArgumentError
          );
        } finally {
          await merges.close();
        }
        expect(calls).toHaveLength(opened);
      }
    });
  });
});
