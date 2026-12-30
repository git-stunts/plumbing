import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import GitPlumbing, { GitChangedFile, GitSha, ShellRunnerFactory } from '../index.js';
import GitObjectMissingError from '../src/domain/errors/GitObjectMissingError.js';
import InvalidArgumentError from '../src/domain/errors/InvalidArgumentError.js';

// Medium: real git on a fresh repository per test, built from objects (no index,
// no working tree), so every path byte, mode and object is exactly what the
// test chose.
//
// Oracle: git itself (git-stunts/plumbing#28, and the review of
// git-stunts/plumbing#31). Every status, mode, object id and line count is
// compared with `git diff-tree` run separately, through node:child_process,
// with no user configuration: `--raw --no-abbrev` for statuses, modes and ids,
// `--numstat` for counts, both `-M -l0` and `--attr-source=<head>`. No count
// is written by hand. Where an isolation test needs a hostile setting, a plain
// `git diff-tree` in the same repository first shows that the setting is live.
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

const bytes = (text) => ENCODER.encode(text);
const hex = (value) => Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const lines = (count, edit = {}) =>
  Array.from({ length: count }, (_, i) => `${edit[i + 1] ?? `line ${i + 1}`}\n`).join('');

let home;

/** The environment of every oracle and witness git: the pins, and nothing of the host's. */
function cleanEnvironment(extra = {}) {
  return { PATH: process.env.PATH, HOME: home, ...PINNED, ...IDENTITY, ...extra };
}

/** Runs real git outside plumbing; returns its exit code, stdout bytes and stderr text. */
function gitOutside(cwd, args, { env = {}, input } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env: cleanEnvironment(env),
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: result.status,
    stdout: new Uint8Array(result.stdout ?? []),
    stderr: String(result.stderr ?? ''),
  };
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
function rawOracle(repoPath, base, head, flags = ['-M', '-l0']) {
  const { stdout } = gitOutside(repoPath, [
    `--attr-source=${head}`,
    'diff-tree',
    '-r',
    '-z',
    '--raw',
    '--no-abbrev',
    ...flags,
    `${base}`,
    `${head}`,
  ]);
  const fields = zFields(stdout);
  const records = [];
  for (let i = 0; i < fields.length; ) {
    const [previousMode, mode, previousOid, oid, statusField] = DECODER.decode(fields[i]).slice(1).split(' ');
    const status = statusField[0];
    const score = statusField.length > 1 ? Number(statusField.slice(1)) : null;
    if (status === 'R' || status === 'C') {
      records.push({ status, score, previousMode, mode, previousOid, oid, previous: hex(fields[i + 1]), path: hex(fields[i + 2]) });
      i += 3;
    } else {
      records.push({ status, score, previousMode, mode, previousOid, oid, previous: undefined, path: hex(fields[i + 1]) });
      i += 2;
    }
  }
  return records;
}

/** git's `--numstat -z` records, each with its paths as hex. */
function numstatOracle(repoPath, base, head, { flags = ['-M', '-l0'], attributesFrom = head } = {}) {
  const { stdout } = gitOutside(repoPath, [
    `--attr-source=${attributesFrom}`,
    'diff-tree',
    '-r',
    '-z',
    '--numstat',
    ...flags,
    `${base}`,
    `${head}`,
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

const byHexPath = (records) => [...records].sort((a, b) => a.path.localeCompare(b.path));

const rawProjection = (file) => ({
  status: file.status,
  score: file.score,
  previousMode: file.previousMode,
  mode: file.mode,
  previousOid: `${file.previousOid}`,
  oid: `${file.oid}`,
  previous: file.previousPathBytes && hex(file.previousPathBytes),
  path: hex(file.pathBytes),
});

const countProjection = (file) => ({
  added: file.added,
  removed: file.removed,
  binary: file.binary,
  previous: file.previousPathBytes && hex(file.previousPathBytes),
  path: hex(file.pathBytes),
});

async function freshRepository({ bare = true } = {}) {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-changed-'));
  const git = await GitPlumbing.createDefault({ cwd: repoPath });
  await git.execute({ args: bare ? ['init', '--bare'] : ['init'] });
  return { git, repoPath };
}

async function writeBlob(git, content) {
  return await git.execute({
    args: ['hash-object', '-w', '--stdin'],
    input: typeof content === 'string' ? bytes(content) : content,
  });
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Writes a tree. Each entry is `[name, spec]`: a name is a string or exact
 * bytes; a spec is blob content (mode 100644), `{ mode, content }` for an
 * executable (100755) or a symlink (120000), `{ gitlink: oid }`, or
 * `{ tree: entries }` for a subdirectory.
 */
async function writeTree(git, entries) {
  const records = [];
  for (const [name, spec] of entries) {
    let header;
    if (typeof spec === 'string' || spec instanceof Uint8Array) {
      header = `100644 blob ${await writeBlob(git, spec)}`;
    } else if (spec.gitlink !== undefined) {
      header = `160000 commit ${spec.gitlink}`;
    } else if (spec.tree !== undefined) {
      header = `040000 tree ${await writeTree(git, spec.tree)}`;
    } else {
      header = `${spec.mode} blob ${await writeBlob(git, spec.content)}`;
    }
    records.push(bytes(`${header}\t`), typeof name === 'string' ? bytes(name) : name, new Uint8Array([0]));
  }
  return await git.execute({ args: ['mktree', '-z'], input: concat(records) });
}

async function writeCommit(git, entries) {
  const tree = await writeTree(git, entries);
  return GitSha.from(await git.execute({ args: ['commit-tree', tree, '-m', 'fixture'], env: IDENTITY }));
}

/** A commit a gitlink can point at; it need not be reachable. */
async function submoduleCommit(git, message) {
  return await git.execute({
    args: ['commit-tree', GitSha.EMPTY_TREE_VALUE, '-m', message],
    env: IDENTITY,
  });
}

const BINARY_BEFORE = new Uint8Array([0, 1, 2, 3]);
const BINARY_AFTER = new Uint8Array([0, 1, 2, 4, 5]);

/**
 * An edit, an addition, a deletion, a pure rename, a rename with edits, a
 * binary file, an edit in a subdirectory, a gitlink bump, a symlink retarget, a
 * mode change and a change of type (file to symlink).
 */
async function richPair(git) {
  const subBefore = await submoduleCommit(git, 'submodule before');
  const subAfter = await submoduleCommit(git, 'submodule after');
  const base = await writeCommit(git, [
    ['edit.txt', 'one\ntwo\nthree\nfour\nfive\nsix\n'],
    ['delete.txt', 'gone\n'],
    ['moved.txt', lines(50)],
    ['renamed before.txt', lines(30).replaceAll('line', 'row')],
    ['image.bin', BINARY_BEFORE],
    ['src', { tree: [['lib', { tree: [['deep.js', lines(12)]] }]] }],
    ['vendor', { gitlink: subBefore }],
    ['link', { mode: '120000', content: 'edit.txt' }],
    ['run.sh', 'echo run\n'],
    ['kind', 'a file\n'],
  ]);
  const head = await writeCommit(git, [
    ['edit.txt', 'one\nTWO\nthree\nfour\nfive\nsix\nseven\n'],
    ['add.txt', 'new\n'],
    ['moved again.txt', lines(50)],
    ['renamed after.txt', lines(30, { 15: 'row fifteen, edited' }).replaceAll('line', 'row')],
    ['image.bin', BINARY_AFTER],
    ['src', { tree: [['lib', { tree: [['deep.js', lines(12, { 3: 'line three' })]] }]] }],
    ['vendor', { gitlink: subAfter }],
    ['link', { mode: '120000', content: 'add.txt' }],
    ['run.sh', { mode: '100755', content: 'echo run\n' }],
    ['kind', { mode: '120000', content: 'edit.txt' }],
  ]);
  return { base, head };
}

const byPath = (files) => Object.fromEntries(files.map((file) => [file.path, file]));

/** GitPlumbing whose session processes run `command` instead of git. */
function plumbingRunning(repoPath, command) {
  const ports = ShellRunnerFactory.createPorts();
  return new GitPlumbing({
    cwd: repoPath,
    runner: ports.runner,
    sessionRunner: Object.assign(async (options) => await ports.sessionRunner({ ...options, command }), {
      capabilities: ports.sessionRunner.capabilities,
    }),
  });
}

// One enclosing suite, so the environment hooks below are suite hooks: Deno's
// BDD runner refuses a global hook once a test is registered.
describe('changed files with no host configuration', () => {
  let savedEnvironment;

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

  describe('changedFiles', () => {
    let repoPath;
    let git;

    beforeEach(async () => {
      ({ git, repoPath } = await freshRepository());
    });

    afterEach(() => {
      fs.rmSync(repoPath, { recursive: true, force: true });
    });

    it('names exactly the paths git diff-tree names', async () => {
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base, head });
      const oracle = rawOracle(repoPath, base, head);

      expect(files.map((file) => hex(file.pathBytes)).sort()).toEqual(oracle.map(({ path: p }) => p).sort());
      expect(oracle).toHaveLength(11);
    });

    it('returns each file as a validated, frozen GitChangedFile value', async () => {
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base, head });

      expect(files).toHaveLength(11);
      expect(files.every((file) => file instanceof GitChangedFile && Object.isFrozen(file))).toBe(true);
    });

    it('reports each status, mode and object id as git diff-tree --raw does', async () => {
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base, head });

      expect(byHexPath(files.map(rawProjection))).toEqual(byHexPath(rawOracle(repoPath, base, head)));
    });

    it('counts every file as git diff-tree --numstat counts it', async () => {
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base, head });

      expect(byHexPath(files.map(countProjection))).toEqual(byHexPath(numstatOracle(repoPath, base, head)));
    });

    it('tells a gitlink bump, a symlink change, a mode change and a type change apart', async () => {
      const { base, head } = await richPair(git);
      const files = byPath(await git.changedFiles({ base, head }));

      // Oracle: the fixture's modes (git's tree modes, gitformat-index(5)).
      expect(files.vendor).toMatchObject({ status: 'M', previousMode: '160000', mode: '160000' });
      expect(files.link).toMatchObject({ status: 'M', previousMode: '120000', mode: '120000' });
      expect(files['run.sh']).toMatchObject({ status: 'M', previousMode: '100644', mode: '100755' });
      expect(`${files['run.sh'].oid}`).toBe(`${files['run.sh'].previousOid}`);
      expect(files.kind).toMatchObject({ status: 'T', previousMode: '100644', mode: '120000' });
    });

    it('reports each rename as one entry with its previous path and similarity', async () => {
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base, head });
      const renames = rawOracle(repoPath, base, head).filter(({ status }) => status === 'R');

      expect(renames).toHaveLength(2);
      expect(byHexPath(files.filter((file) => file.status === 'R').map(rawProjection))).toEqual(byHexPath(renames));
      expect(files.map((file) => file.path)).not.toContain('moved.txt');
    });

    it('reports a removal and an addition for a rename when renames are off', async () => {
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base, head, renames: false });

      expect(files.filter((file) => file.previousPath !== undefined)).toEqual([]);
      expect(byHexPath(files.map(countProjection))).toEqual(
        byHexPath(numstatOracle(repoPath, base, head, { flags: ['--no-renames'] }))
      );
    });

    it('decodes paths with spaces, tabs, newlines and non-UTF-8 bytes', async () => {
      const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]); // "café.txt" in Latin-1
      const base = await writeCommit(git, [['old\tname.txt', lines(40)]]);
      const head = await writeCommit(git, [
        ['with space.txt', 'a\n'],
        ['with\nnewline.txt', 'b\n'],
        [latin1, 'c\n'],
        ['new\nname.txt', lines(40)],
      ]);
      const files = await git.changedFiles({ base, head });

      expect(byHexPath(files.map(rawProjection))).toEqual(byHexPath(rawOracle(repoPath, base, head)));
      expect(byPath(files)['new\nname.txt']).toMatchObject({ previousPath: 'old\tname.txt' });
    });

    it('returns path bytes that a caller cannot change', async () => {
      const { base, head } = await richPair(git);
      const renamed = (await git.changedFiles({ base, head })).find((file) => file.status === 'R');
      const pathBefore = hex(renamed.pathBytes);
      const previousBefore = hex(renamed.previousPathBytes);

      renamed.pathBytes[0] = 0x5a;
      renamed.previousPathBytes[0] = 0x5a;

      expect(hex(renamed.pathBytes)).toBe(pathBefore);
      expect(hex(renamed.previousPathBytes)).toBe(previousBefore);
    });

    it('returns no entries for an empty diff', async () => {
      const commit = await writeCommit(git, [['same.txt', 'same\n']]);

      await expect(git.changedFiles({ base: commit, head: commit })).resolves.toEqual([]);
    });

    it('accepts commit ids as strings', async () => {
      const { base, head } = await richPair(git);
      const files = await git.changedFiles({ base: base.toString(), head: head.toString() });

      expect(files).toHaveLength(11);
    });

    it('rejects an argument that is not a commit id before running git', async () => {
      let invoked = false;
      const plumbing = new GitPlumbing({
        cwd: repoPath,
        runner: async () => {
          invoked = true;
          throw new Error('must not run');
        },
      });

      await expect(plumbing.changedFiles({ base: 'HEAD', head: 'a'.repeat(40) })).rejects.toBeInstanceOf(
        InvalidArgumentError
      );
      await expect(
        plumbing.changedFiles({ base: 'a'.repeat(40), head: 'b'.repeat(40), renames: 'yes' })
      ).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(
        plumbing.changedFiles({ base: 'a'.repeat(40), head: 'b'.repeat(40), attributesFrom: 'HEAD' })
      ).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(invoked).toBe(false);
    });

    // Oracle: git-stunts/plumbing#103. One rule for every one-shot deadline:
    // the longest delay a JavaScript timer can wait is accepted, the next is not.
    it('accepts the longest deadline a timer can wait and refuses the next integer before running git', async () => {
      const { base, head } = await richPair(git);
      const longest = 2147483647;
      const ports = ShellRunnerFactory.createPorts();
      let runs = 0;
      const timeouts = [];
      const recording = new GitPlumbing({
        cwd: repoPath,
        runner: async (options) => {
          runs += 1;
          return await ports.runner(options);
        },
        sessionRunner: Object.assign(
          async (options) => {
            timeouts.push(options.timeout);
            return await ports.sessionRunner(options);
          },
          { capabilities: ports.sessionRunner.capabilities }
        ),
      });

      const error = await recording.changedFiles({ base, head, timeout: longest + 1 }).catch((caught) => caught);

      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error.message).toBe('timeout must be at most 2147483647');
      expect(error.details).toEqual({ timeout: longest + 1 });
      expect(runs).toBe(0);

      await recording.changedFiles({ base, head, timeout: longest });
      expect(timeouts).toEqual([longest]);
    });

    it('refuses output beyond its byte limit', async () => {
      const { base, head } = await richPair(git);

      await expect(git.changedFiles({ base, head, maxBytes: 16 })).rejects.toMatchObject({
        name: 'GitPlumbingError',
        details: { code: 'OUTPUT_LIMIT_EXCEEDED', maxBytes: 16 },
      });
    });

    it('reports a missing commit as a missing object', async () => {
      const { head } = await richPair(git);
      const missing = GitSha.from('0123456789abcdef0123456789abcdef01234567');

      const error = await git.changedFiles({ base: missing, head }).then(
        () => null,
        (failure) => failure
      );

      expect(error).toBeInstanceOf(GitObjectMissingError);
      expect(error.details.code).toBe('GIT_OBJECT_MISSING');
    });

    it('reports a missing attributesFrom commit as a missing object', async () => {
      const { base, head } = await richPair(git);
      const missing = GitSha.from('0123456789abcdef0123456789abcdef01234567');

      // Witness: git itself ignores an --attr-source that names no object.
      expect(gitOutside(repoPath, [`--attr-source=${missing}`, 'diff-tree', '-r', `${base}`, `${head}`]).code).toBe(0);
      await expect(git.changedFiles({ base, head, attributesFrom: missing })).rejects.toMatchObject({
        details: { code: 'GIT_OBJECT_MISSING' },
      });
    });

    // Oracle: git-stunts/plumbing#105. A `cat-file -e` stopped at its deadline
    // did not answer, so it says nothing about whether the object exists.
    it('reports a timeout while it looks for an object as a timeout, not as a missing object', async () => {
      const { base, head } = await richPair(git);
      const missing = GitSha.from('0123456789abcdef0123456789abcdef01234567');
      const ports = ShellRunnerFactory.createPorts();
      const probes = [];
      const slow = new GitPlumbing({
        cwd: repoPath,
        runner: async (options) => {
          const result = await ports.runner(options);
          if (options.args[0] !== 'cat-file' || options.args[2] === `${head}`) {
            return result;
          }
          probes.push(options.args[2]);
          await result.exitPromise;
          return {
            ...result,
            exitPromise: Promise.resolve({ code: 1, signal: 'SIGKILL', stderr: '', timedOut: true }),
          };
        },
        sessionRunner: ports.sessionRunner,
      });

      // The commit whose attributes apply is looked for before diff-tree runs;
      // a missing base is looked for after diff-tree fails.
      for (const call of [{ base, head, attributesFrom: base }, { base: missing, head }]) {
        const error = await slow.changedFiles(call).catch((caught) => caught);

        expect(error.name).toBe('GitPlumbingError');
        expect(error.message).toMatch(/^Git command timed out/u);
        expect(error.details.timedOut).toBe(true);
      }
      expect(probes).toEqual([`${base}`, `${missing}`]);
    });

    // Oracle: git-stunts/plumbing#115. A killed or unstarted `cat-file -e` gave
    // no answer either.
    it('does not report a missing object when the look for it was killed or did not start', async () => {
      const { base, head } = await richPair(git);
      const ports = ShellRunnerFactory.createPorts();
      for (const probe of [{ command: 'sh', args: ['-c', 'kill -KILL $$'] }, { command: 'no-such-program-115', args: [] }]) {
        const broken = new GitPlumbing({
          cwd: repoPath,
          runner: (options) => ports.runner(options.args[0] === 'cat-file' ? { ...options, ...probe } : options),
          sessionRunner: ports.sessionRunner,
        });

        const error = await broken.changedFiles({ base, head, attributesFrom: base }).catch((caught) => caught);

        expect(error.name).toBe('GitPlumbingError');
      }
    });

    it('names the signal when git diff-tree was killed', async () => {
      const { base, head } = await richPair(git);
      const ports = ShellRunnerFactory.createPorts();
      const killed = new GitPlumbing({
        cwd: repoPath,
        runner: ports.runner,
        sessionRunner: Object.assign(
          (options) => ports.sessionRunner({ ...options, command: 'sh', args: ['-c', 'kill -KILL $$'] }),
          { capabilities: ports.sessionRunner.capabilities }
        ),
      });

      const error = await killed.changedFiles({ base, head }).catch((caught) => caught);

      expect(error.message).toBe('git diff-tree failed: was killed by SIGKILL');
      expect(error.details).toMatchObject({ code: 'GIT_DIFF_TREE_FAILED', exitCode: null, signal: 'SIGKILL' });
    });

    it('reports another git failure with its own code, not as a missing object', async () => {
      const { head } = await richPair(git);
      const blob = GitSha.from(await writeBlob(git, 'not a tree\n'));

      const error = await git.changedFiles({ base: blob, head }).then(
        () => null,
        (failure) => failure
      );

      expect(error?.details?.code).toBe('GIT_DIFF_TREE_FAILED');
      expect(error).not.toBeInstanceOf(GitObjectMissingError);
    });
  });

  describe('changedFiles renames', () => {
    let repoPath;
    let git;

    beforeEach(async () => {
      ({ git, repoPath } = await freshRepository());
    });

    afterEach(() => {
      fs.rmSync(repoPath, { recursive: true, force: true });
    });

    it('detects every rename whatever diff.renameLimit says', async () => {
      // Inexact renames: git finds exact ones before any limit applies.
      const files = (prefix, edit) =>
        Array.from({ length: 4 }, (_, i) => [`${prefix}${i}.txt`, lines(40, { 1: `file ${i}`, ...edit })]);
      const base = await writeCommit(git, files('old', {}));
      const head = await writeCommit(git, files('new', { 20: 'changed' }));
      await git.execute({ args: ['config', 'diff.renameLimit', '1'] });

      // Witness: with the limit, plain git skips rename detection and says so.
      const plain = gitOutside(repoPath, ['diff-tree', '-r', '-M', '--name-status', `${base}`, `${head}`]);
      expect(plain.stderr).toMatch(/rename detection was skipped/u);
      const result = await git.changedFiles({ base, head });

      expect(result.filter((file) => file.status === 'R')).toHaveLength(4);
      expect(byHexPath(result.map(countProjection))).toEqual(byHexPath(numstatOracle(repoPath, base, head)));
    });

    it('fails with a typed error when git says rename detection was skipped', async () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-warn-'));
      const warningGit = path.join(scratch, 'git');
      fs.writeFileSync(
        warningGit,
        '#!/bin/sh\necho "warning: exhaustive rename detection was skipped due to too many files." >&2\nexec git "$@"\n',
        { mode: 0o755 }
      );
      const { base, head } = await richPair(git);
      try {
        await expect(plumbingRunning(repoPath, warningGit).changedFiles({ base, head })).rejects.toMatchObject({
          details: { code: 'RENAME_DETECTION_SKIPPED' },
        });
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });

    it('does not drop any other warning git writes', async () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-warn-'));
      const warningGit = path.join(scratch, 'git');
      fs.writeFileSync(warningGit, '#!/bin/sh\necho "warning: something unexpected" >&2\nexec git "$@"\n', {
        mode: 0o755,
      });
      const { base, head } = await richPair(git);
      try {
        await expect(plumbingRunning(repoPath, warningGit).changedFiles({ base, head })).rejects.toMatchObject({
          details: { code: 'GIT_STDERR_WARNING', stderr: 'warning: something unexpected\n' },
        });
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });
  });

  // The binary mark and the counts depend only on the two commits and the
  // attributes of `attributesFrom` (head by default), never on the clone.
  describe('changedFiles binary marking', () => {
    let repoPath;
    let git;

    afterEach(() => {
      fs.rmSync(repoPath, { recursive: true, force: true });
    });

    async function textPair() {
      const base = await writeCommit(git, [['notes.txt', lines(20)]]);
      const head = await writeCommit(git, [['notes.txt', lines(20, { 4: 'line four' })]]);
      return { base, head };
    }

    it('ignores the repository info/attributes', async () => {
      ({ git, repoPath } = await freshRepository());
      const { base, head } = await textPair();
      const oracle = numstatOracle(repoPath, base, head);
      fs.mkdirSync(path.join(repoPath, 'info'), { recursive: true });
      fs.writeFileSync(path.join(repoPath, 'info', 'attributes'), '*.txt binary\n');

      expect(DECODER.decode(gitOutside(repoPath, ['diff-tree', '-r', '--numstat', `${base}`, `${head}`]).stdout)).toMatch(/^-\t-\t/u);
      expect((await git.changedFiles({ base, head })).map(countProjection)).toEqual(oracle);
    });

    it('ignores a core.attributesFile from the global configuration', async () => {
      ({ git, repoPath } = await freshRepository());
      const { base, head } = await textPair();
      const oracle = numstatOracle(repoPath, base, head);
      const attributes = path.join(home, 'attributes');
      const globalConfig = path.join(home, 'gitconfig');
      fs.writeFileSync(attributes, '*.txt binary\n');
      fs.writeFileSync(globalConfig, `[core]\n\tattributesFile = ${attributes}\n`);

      const witness = gitOutside(repoPath, ['diff-tree', '-r', '--numstat', `${base}`, `${head}`], {
        env: { GIT_CONFIG_GLOBAL: globalConfig },
      });
      expect(DECODER.decode(witness.stdout)).toMatch(/^-\t-\t/u);
      process.env.GIT_CONFIG_GLOBAL = globalConfig;
      try {
        expect((await git.changedFiles({ base, head })).map(countProjection)).toEqual(oracle);
      } finally {
        process.env.GIT_CONFIG_GLOBAL = PINNED.GIT_CONFIG_GLOBAL;
      }
    });

    it("ignores the working tree's uncommitted .gitattributes", async () => {
      ({ git, repoPath } = await freshRepository({ bare: false }));
      const { base, head } = await textPair();
      const oracle = numstatOracle(repoPath, base, head);
      fs.writeFileSync(path.join(repoPath, '.gitattributes'), '*.txt binary\n');

      expect(DECODER.decode(gitOutside(repoPath, ['diff-tree', '-r', '--numstat', `${base}`, `${head}`]).stdout)).toMatch(/^-\t-\t/u);
      expect((await git.changedFiles({ base, head })).map(countProjection)).toEqual(oracle);
    });

    it('ignores the repository core.bigFileThreshold', async () => {
      ({ git, repoPath } = await freshRepository());
      const { base, head } = await textPair();
      const oracle = numstatOracle(repoPath, base, head);
      await git.execute({ args: ['config', 'core.bigFileThreshold', '50'] });

      expect(DECODER.decode(gitOutside(repoPath, ['diff-tree', '-r', '--numstat', `${base}`, `${head}`]).stdout)).toMatch(/^-\t-\t/u);
      expect((await git.changedFiles({ base, head })).map(countProjection)).toEqual(oracle);
    });

    it('reads attributes from head by default and from attributesFrom when given', async () => {
      ({ git, repoPath } = await freshRepository());
      const base = await writeCommit(git, [['data.csv', 'a\nb\n']]);
      const head = await writeCommit(git, [
        ['data.csv', 'a\nb\nc\n'],
        ['.gitattributes', '*.csv binary\n'],
      ]);

      const fromHead = byPath(await git.changedFiles({ base, head }));
      const fromBase = byPath(await git.changedFiles({ base, head, attributesFrom: base }));

      expect(countProjection(fromHead['data.csv'])).toEqual(
        numstatOracle(repoPath, base, head).find(({ path: p }) => p === hex(bytes('data.csv')))
      );
      expect(fromHead['data.csv'].binary).toBe(true);
      expect(countProjection(fromBase['data.csv'])).toEqual(
        numstatOracle(repoPath, base, head, { attributesFrom: base }).find(({ path: p }) => p === hex(bytes('data.csv')))
      );
      expect(fromBase['data.csv'].binary).toBe(false);
    });
  });

  describe('changedFiles ignores porcelain diff settings', () => {
    let repoPath;
    let git;

    afterEach(() => {
      fs.rmSync(repoPath, { recursive: true, force: true });
    });

    it('detects renames when diff.renames is false', async () => {
      ({ git, repoPath } = await freshRepository());
      const base = await writeCommit(git, [['moved.txt', lines(50)]]);
      const head = await writeCommit(git, [['moved again.txt', lines(50)]]);
      await git.execute({ args: ['config', 'diff.renames', 'false'] });

      // Witness: the setting is live for porcelain diff, which reports two files.
      expect(DECODER.decode(gitOutside(repoPath, ['diff', '--numstat', `${base}`, `${head}`]).stdout).trim().split('\n')).toHaveLength(2);
      expect(await git.changedFiles({ base, head })).toMatchObject([
        { path: 'moved again.txt', previousPath: 'moved.txt', status: 'R' },
      ]);
    });

    it('counts lines with the default algorithm when diff.algorithm is patience', async () => {
      ({ git, repoPath } = await freshRepository());
      const base = await writeCommit(git, [['style.css', '.foo1 {\n    margin: 0;\n}\n\n.bar {\n    margin: 0;\n}\n']]);
      const head = await writeCommit(git, [
        ['style.css', '.bar {\n    margin: 0;\n}\n\n.foo1 {\n    margin: 0;\n    color: green;\n}\n'],
      ]);
      const oracle = numstatOracle(repoPath, base, head);
      await git.execute({ args: ['config', 'diff.algorithm', 'patience'] });

      // Witness: porcelain diff with the setting counts differently.
      const porcelain = DECODER.decode(gitOutside(repoPath, ['diff', '--numstat', `${base}`, `${head}`]).stdout).trim();
      expect(porcelain).not.toBe(`${oracle[0].added}\t${oracle[0].removed}\tstyle.css`);
      expect((await git.changedFiles({ base, head })).map(countProjection)).toEqual(oracle);
    });

    it('names every path from the repository root when diff.relative is true in a subdirectory', async () => {
      ({ repoPath } = await freshRepository({ bare: false }));
      const subdirectory = path.join(repoPath, 'sub');
      fs.mkdirSync(subdirectory);
      git = await GitPlumbing.createDefault({ cwd: subdirectory });
      const base = await writeCommit(git, [['top.txt', 'x\n']]);
      const head = await writeCommit(git, [['top.txt', 'y\n']]);
      const oracle = numstatOracle(repoPath, base, head);
      await git.execute({ args: ['config', 'diff.relative', 'true'] });

      expect(DECODER.decode(gitOutside(subdirectory, ['diff', '--numstat', `${base}`, `${head}`]).stdout).trim()).toBe('');
      expect((await git.changedFiles({ base, head })).map(countProjection)).toEqual(oracle);
    });
  });
});
