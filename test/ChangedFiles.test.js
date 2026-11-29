import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import GitPlumbing, { GitChangedFile, GitSha } from '../index.js';
import ShellRunner from '../ShellRunner.js';
import GitPlumbingError from '../src/domain/errors/GitPlumbingError.js';
import InvalidArgumentError from '../src/domain/errors/InvalidArgumentError.js';

// Medium: real git on a fresh repository per test, built from objects (no index,
// no working tree), so every path byte is exactly what the test chose.
// Oracle: git-stunts/plumbing#28. `git diff-tree --name-only -z` and
// `--name-status -z` name the changed paths and the renames; the line counts
// are specified by the fixture contents below.
const ENCODER = new TextEncoder();
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Plumbing Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Plumbing Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

const bytes = (text) => ENCODER.encode(text);
const hex = (value) => Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const lines = (count, edit = {}) =>
  Array.from({ length: count }, (_, i) => `${edit[i + 1] ?? `line ${i + 1}`}\n`).join('');

function concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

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

/** Writes one flat tree; each name is a string or exact path bytes. */
async function writeTree(git, files) {
  const records = [];
  for (const [name, content] of files) {
    const oid = await writeBlob(git, content);
    const nameBytes = typeof name === 'string' ? bytes(name) : name;
    records.push(bytes(`100644 blob ${oid}\t`), nameBytes, new Uint8Array([0]));
  }
  return await git.execute({ args: ['mktree', '-z'], input: concat(records) });
}

async function writeCommit(git, files) {
  const tree = await writeTree(git, files);
  return GitSha.from(
    await git.execute({ args: ['commit-tree', tree, '-m', 'fixture'], env: IDENTITY })
  );
}

/** Splits git's -z output into NUL-terminated byte fields. */
async function zFields(git, args) {
  const stream = await git.executeStream({ args });
  const output = await stream.collect();
  await stream.finished;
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

/** `--name-status -z`: a status, then one path, or two for a rename or copy. */
async function nameStatus(git, base, head) {
  const fields = await zFields(git, ['diff-tree', '-r', '--name-status', '-z', '-M', `${base}`, `${head}`]);
  const records = [];
  for (let i = 0; i < fields.length; ) {
    const status = new TextDecoder().decode(fields[i]);
    if (/^[RC]/.test(status)) {
      records.push({ status, previous: hex(fields[i + 1]), path: hex(fields[i + 2]) });
      i += 3;
    } else {
      records.push({ status, path: hex(fields[i + 1]) });
      i += 2;
    }
  }
  return records;
}

/** Porcelain `git diff --numstat`, which reads the diff.* settings diff-tree must ignore. */
async function porcelainNumstat(cwd, base, head) {
  const result = await ShellRunner.run({
    command: 'git',
    args: ['diff', '--numstat', `${base}`, `${head}`],
    cwd,
  });
  let text = '';
  for await (const chunk of result.stdoutStream) {
    text += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
  }
  await result.exitPromise;
  return text.trim().split('\n').filter(Boolean);
}

const BINARY_BEFORE = new Uint8Array([0, 1, 2, 3]);
const BINARY_AFTER = new Uint8Array([0, 1, 2, 4, 5]);

/** Golden: an edit, an addition, a deletion, a pure rename, a rename with edits, a binary file. */
async function goldenPair(git) {
  const base = await writeCommit(git, [
    ['edit.txt', 'one\ntwo\nthree\nfour\nfive\nsix\n'],
    ['delete.txt', 'gone\n'],
    ['moved.txt', lines(50)],
    ['renamed before.txt', lines(30).replaceAll('line', 'row')],
    ['image.bin', BINARY_BEFORE],
  ]);
  const head = await writeCommit(git, [
    ['edit.txt', 'one\nTWO\nthree\nfour\nfive\nsix\nseven\n'],
    ['add.txt', 'new\n'],
    ['moved again.txt', lines(50)],
    ['renamed after.txt', lines(30, { 15: 'row fifteen, edited' }).replaceAll('line', 'row')],
    ['image.bin', BINARY_AFTER],
  ]);
  return { base, head };
}

const byPath = (files) => Object.fromEntries(files.map((file) => [file.path, file]));

describe('changedFiles', () => {
  let repoPath;
  let git;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it('names exactly the paths diff-tree --name-only names', async () => {
    const { base, head } = await goldenPair(git);
    const files = await git.changedFiles({ base, head });
    const oracle = await zFields(git, ['diff-tree', '-r', '--name-only', '-z', '-M', `${base}`, `${head}`]);

    expect(files.map((file) => hex(file.pathBytes)).sort()).toEqual(oracle.map(hex).sort());
    expect(oracle).toHaveLength(6);
  });

  it('returns each file as a validated GitChangedFile value', async () => {
    const { base, head } = await goldenPair(git);
    const files = await git.changedFiles({ base, head });

    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => file instanceof GitChangedFile && Object.isFrozen(file))).toBe(true);
  });

  it('reports each rename as one entry with its previous path', async () => {
    const { base, head } = await goldenPair(git);
    const files = await git.changedFiles({ base, head });
    const renames = (await nameStatus(git, base, head)).filter(({ status }) => status.startsWith('R'));

    expect(renames).toHaveLength(2);
    expect(
      files
        .filter((file) => file.previousPath !== undefined)
        .map((file) => ({ previous: hex(file.previousPathBytes), path: hex(file.pathBytes) }))
        .sort((a, b) => a.path.localeCompare(b.path))
    ).toEqual(
      renames.map(({ previous, path: newPath }) => ({ previous, path: newPath })).sort((a, b) => a.path.localeCompare(b.path))
    );
    expect(files.map((file) => file.path)).not.toContain('moved.txt');
    expect(files.map((file) => file.path)).not.toContain('renamed before.txt');
  });

  it('counts the lines of an edit, an addition and a deletion', async () => {
    const { base, head } = await goldenPair(git);
    const files = byPath(await git.changedFiles({ base, head }));

    expect(files['edit.txt']).toMatchObject({ added: 2, removed: 1, binary: false });
    expect(files['add.txt']).toMatchObject({ added: 1, removed: 0, binary: false });
    expect(files['delete.txt']).toMatchObject({ added: 0, removed: 1, binary: false });
  });

  it('counts a pure rename as no lines and a rename with edits by its edits', async () => {
    const { base, head } = await goldenPair(git);
    const files = byPath(await git.changedFiles({ base, head }));

    expect(files['moved again.txt']).toMatchObject({ previousPath: 'moved.txt', added: 0, removed: 0 });
    expect(files['renamed after.txt']).toMatchObject({
      previousPath: 'renamed before.txt',
      added: 1,
      removed: 1,
    });
  });

  it('reports a binary file as binary with null counts', async () => {
    const { base, head } = await goldenPair(git);
    const files = byPath(await git.changedFiles({ base, head }));

    expect(files['image.bin']).toMatchObject({ binary: true, added: null, removed: null });
  });

  it('reports a removal and an addition for a rename when renames are off', async () => {
    const { base, head } = await goldenPair(git);
    const files = byPath(await git.changedFiles({ base, head, renames: false }));

    expect(Object.values(files).filter((file) => file.previousPath !== undefined)).toEqual([]);
    expect(files['moved.txt']).toMatchObject({ added: 0, removed: 50 });
    expect(files['moved again.txt']).toMatchObject({ added: 50, removed: 0 });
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
    const oracle = await nameStatus(git, base, head);

    expect(
      files.map((file) => ({ previous: file.previousPathBytes && hex(file.previousPathBytes), path: hex(file.pathBytes) })).sort((a, b) => a.path.localeCompare(b.path))
    ).toEqual(
      oracle.map(({ previous, path: p }) => ({ previous, path: p })).sort((a, b) => a.path.localeCompare(b.path))
    );
    expect(byPath(files)['new\nname.txt']).toMatchObject({ previousPath: 'old\tname.txt' });
  });

  it('returns no entries for an empty diff', async () => {
    const commit = await writeCommit(git, [['same.txt', 'same\n']]);

    await expect(git.changedFiles({ base: commit, head: commit })).resolves.toEqual([]);
  });

  it('accepts commit ids as strings', async () => {
    const { base, head } = await goldenPair(git);
    const files = await git.changedFiles({ base: base.toString(), head: head.toString() });

    expect(files).toHaveLength(6);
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
    expect(invoked).toBe(false);
  });

  it('refuses output beyond its byte limit', async () => {
    const { base, head } = await goldenPair(git);

    await expect(git.changedFiles({ base, head, maxBytes: 16 })).rejects.toMatchObject({
      name: 'GitPlumbingError',
      details: { code: 'OUTPUT_LIMIT_EXCEEDED', maxBytes: 16 },
    });
  });

  it('reports a git failure as a GitPlumbingError', async () => {
    const missing = GitSha.from('0123456789abcdef0123456789abcdef01234567');

    await expect(git.changedFiles({ base: missing, head: missing })).rejects.toBeInstanceOf(
      GitPlumbingError
    );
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
    expect(await porcelainNumstat(repoPath, base, head)).toHaveLength(2);
    expect(await git.changedFiles({ base, head })).toMatchObject([
      { path: 'moved again.txt', previousPath: 'moved.txt' },
    ]);
  });

  it('reports no rename with renames off when diff.renames is copies', async () => {
    ({ git, repoPath } = await freshRepository());
    const base = await writeCommit(git, [['moved.txt', lines(50)]]);
    const head = await writeCommit(git, [['moved again.txt', lines(50)]]);
    await git.execute({ args: ['config', 'diff.renames', 'copies'] });

    expect(await porcelainNumstat(repoPath, base, head)).toHaveLength(1);
    const files = await git.changedFiles({ base, head, renames: false });
    expect(files.map((file) => file.previousPath)).toEqual([undefined, undefined]);
  });

  it('counts lines with the default algorithm when diff.algorithm is patience', async () => {
    ({ git, repoPath } = await freshRepository());
    // Oracle: on this pair myers counts 3 added and 2 removed; patience counts 5 and 4.
    const base = await writeCommit(git, [
      ['style.css', '.foo1 {\n    margin: 0;\n}\n\n.bar {\n    margin: 0;\n}\n'],
    ]);
    const head = await writeCommit(git, [
      ['style.css', '.bar {\n    margin: 0;\n}\n\n.foo1 {\n    margin: 0;\n    color: green;\n}\n'],
    ]);
    await git.execute({ args: ['config', 'diff.algorithm', 'patience'] });

    expect(await porcelainNumstat(repoPath, base, head)).toEqual(['5\t4\tstyle.css']);
    expect(await git.changedFiles({ base, head })).toMatchObject([
      { path: 'style.css', added: 3, removed: 2 },
    ]);
  });

  it('names every path from the repository root when diff.relative is true in a subdirectory', async () => {
    ({ repoPath } = await freshRepository({ bare: false }));
    const subdirectory = path.join(repoPath, 'sub');
    fs.mkdirSync(subdirectory);
    git = await GitPlumbing.createDefault({ cwd: subdirectory });
    const base = await writeCommit(git, [['top.txt', 'x\n']]);
    const head = await writeCommit(git, [['top.txt', 'y\n']]);
    await git.execute({ args: ['config', 'diff.relative', 'true'] });

    expect(await porcelainNumstat(subdirectory, base, head)).toEqual([]);
    expect(await git.changedFiles({ base, head })).toMatchObject([
      { path: 'top.txt', added: 1, removed: 1 },
    ]);
  });
});
