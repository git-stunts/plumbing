import GitSha from '../../../src/domain/value-objects/GitSha.js';
import GitChangedFile from '../../../src/domain/value-objects/GitChangedFile.js';
import GitMergeResult from '../../../src/domain/value-objects/GitMergeResult.js';
import GitCommit from '../../../src/domain/entities/GitCommit.js';
import GitTree from '../../../src/domain/entities/GitTree.js';
import GitTreeEntry from '../../../src/domain/entities/GitTreeEntry.js';
import GitBlob from '../../../src/domain/entities/GitBlob.js';
import GitSignature from '../../../src/domain/value-objects/GitSignature.js';
import GitDiffTreeDecoder from '../../../src/domain/services/GitDiffTreeDecoder.js';
import GitProtocolError from '../../../src/domain/errors/GitProtocolError.js';
import ValidationError from '../../../src/domain/errors/ValidationError.js';
import { GitShaSchema } from '../../../src/domain/schemas/GitShaSchema.js';

// Small: pure values, no process or filesystem (git-stunts/plumbing#34).
// Oracle: git's object formats (gitformat-index(5), hash-function-transition):
// a SHA-1 object id is 40 hex digits, a SHA-256 one 64, and the null id of a
// format is that many zeros. The empty trees are what `git mktree </dev/null`
// writes in a repository of each format; test/Sha256Repositories.test.js
// checks them against git itself.
const ENCODER = new TextEncoder();
const SHA1_EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SHA256_EMPTY_TREE = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
const SHA1_ID = 'a1b2c3d4e5f67890123456789012345678901234';
const SHA256_ID = 'a1b2c3d4e5f67890123456789012345678901234a1b2c3d4e5f6789012345678';
const NULL_SHA1 = '0'.repeat(40);
const NULL_SHA256 = '0'.repeat(64);

/** A small seeded generator (mulberry32), so a failing fuzz case can be replayed. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = '0123456789abcdefABCDEF';
const randomId = (random, length) =>
  Array.from({ length }, () => HEX[Math.floor(random() * HEX.length)]).join('');

const modified = (previousOid, oid) => ({
  status: 'M',
  score: null,
  previousMode: '100644',
  mode: '100644',
  previousOid,
  oid,
  pathBytes: ENCODER.encode('file.txt'),
  added: 1,
  removed: 1,
  binary: false,
});

describe('GitSha in both object formats', () => {
  it('accepts a 64-digit id and reports sha256', () => {
    const sha = GitSha.from(SHA256_ID);

    expect(sha.toString()).toBe(SHA256_ID);
    expect(sha.format).toBe('sha256');
  });

  it('reports sha1 for a 40-digit id', () => {
    expect(GitSha.from(SHA1_ID).format).toBe('sha1');
  });

  it('rejects an id of 39, 41, 63 or 65 digits', () => {
    for (const length of [39, 41, 63, 65]) {
      expect(() => GitSha.from('a'.repeat(length)), `${length} digits`).toThrow(ValidationError);
      expect(GitShaSchema.safeParse('a'.repeat(length)).success, `${length} digits`).toBe(false);
    }
  });

  it('lowercases an uppercase id of either length', () => {
    expect(GitSha.from(SHA1_ID.toUpperCase()).toString()).toBe(SHA1_ID);
    expect(GitSha.from(SHA256_ID.toUpperCase()).toString()).toBe(SHA256_ID);
    expect(GitShaSchema.parse(SHA256_ID.toUpperCase())).toBe(SHA256_ID);
  });

  it('accepts the null id of each length', () => {
    expect(GitSha.from(NULL_SHA1).format).toBe('sha1');
    expect(GitSha.from(NULL_SHA256).format).toBe('sha256');
  });

  it('names the empty tree of each format', () => {
    expect(GitSha.emptyTree('sha1').toString()).toBe(SHA1_EMPTY_TREE);
    expect(GitSha.emptyTree('sha256').toString()).toBe(SHA256_EMPTY_TREE);
    expect(GitSha.emptyTree('sha256').format).toBe('sha256');
    expect(GitSha.emptyTree('sha256').isEmptyTree()).toBe(true);
    expect(GitSha.emptyTree('sha1').isEmptyTree()).toBe(true);
    expect(() => GitSha.emptyTree('md5')).toThrow(ValidationError);
  });

  it('keeps EMPTY_TREE, EMPTY_TREE_VALUE and LENGTH as SHA-1 for compatibility', () => {
    expect(GitSha.EMPTY_TREE_VALUE).toBe(SHA1_EMPTY_TREE);
    expect(GitSha.EMPTY_TREE.toString()).toBe(SHA1_EMPTY_TREE);
    expect(GitSha.LENGTH).toBe(40);
  });

  it('round-trips seeded random 40- and 64-digit ids through GitSha and GitChangedFile', () => {
    const seed = Number(globalThis.process?.env?.GIT_SHA_FUZZ_SEED ?? Date.now() % 2 ** 32);
    console.log(`GitSha fuzz seed: ${seed} (replay with GIT_SHA_FUZZ_SEED=${seed})`);
    const random = seeded(seed);
    for (let i = 0; i < 500; i += 1) {
      const length = random() < 0.5 ? 40 : 64;
      const format = length === 40 ? 'sha1' : 'sha256';
      const previous = randomId(random, length);
      const next = randomId(random, length);

      const sha = GitSha.from(next);
      expect(sha.toString(), `seed ${seed}`).toBe(next.toLowerCase());
      expect(sha.format, `seed ${seed}`).toBe(format);
      expect(GitSha.from(sha.toString()).equals(sha), `seed ${seed}`).toBe(true);

      const file = new GitChangedFile(modified(previous.toLowerCase(), next.toLowerCase()));
      expect(file.previousOid.toString(), `seed ${seed}`).toBe(previous.toLowerCase());
      expect(file.oid.toString(), `seed ${seed}`).toBe(next.toLowerCase());
      expect(file.oid.format, `seed ${seed}`).toBe(format);
      expect(file.toJSON().oid, `seed ${seed}`).toBe(next.toLowerCase());
    }
  });
});

describe('values built on GitSha with SHA-256 ids', () => {
  it('holds SHA-256 ids in a changed file, with the null id of that length', () => {
    const added = new GitChangedFile({
      ...modified(NULL_SHA256, SHA256_ID),
      status: 'A',
      previousMode: '000000',
    });
    const deleted = new GitChangedFile({ ...modified(SHA256_ID, NULL_SHA256), status: 'D', mode: '000000' });

    expect(added.previousOid.toString()).toBe(NULL_SHA256);
    expect(added.oid.format).toBe('sha256');
    expect(deleted.oid.toString()).toBe(NULL_SHA256);
  });

  it('refuses a changed file whose two ids are of different formats', () => {
    expect(() => new GitChangedFile(modified(SHA1_ID, SHA256_ID))).toThrow(ValidationError);
    expect(
      () => new GitChangedFile({ ...modified(NULL_SHA1, SHA256_ID), status: 'A', previousMode: '000000' })
    ).toThrow(ValidationError);
    expect(
      () => new GitChangedFile({ ...modified(SHA1_ID, NULL_SHA256), status: 'D', mode: '000000' })
    ).toThrow(ValidationError);
  });

  it('decodes a raw diff record with SHA-256 ids', () => {
    const output = ENCODER.encode(`:100644 100644 ${SHA256_EMPTY_TREE} ${SHA256_ID} M\0file.txt\x001\t1\tfile.txt\0`);
    const [file] = GitDiffTreeDecoder.decode(output);

    expect(file.previousOid.toString()).toBe(SHA256_EMPTY_TREE);
    expect(file.oid.toString()).toBe(SHA256_ID);
  });

  it('refuses a raw diff record whose ids are of different formats', () => {
    const output = ENCODER.encode(`:100644 100644 ${SHA1_ID} ${SHA256_ID} M\0file.txt\x001\t1\tfile.txt\0`);

    expect(() => GitDiffTreeDecoder.decode(output)).toThrow(GitProtocolError);
  });

  it('holds a SHA-256 tree in a merge result', () => {
    expect(GitMergeResult.clean(SHA256_ID).tree.format).toBe('sha256');
    expect(GitMergeResult.conflicted(SHA256_ID, [ENCODER.encode('f.txt')]).tree.toString()).toBe(SHA256_ID);
  });

  it('holds SHA-256 ids in commits, trees, tree entries and blobs', () => {
    const signature = new GitSignature({ name: 'A', email: 'a@example.com', timestamp: 1234567890 });
    const commit = new GitCommit({
      sha: SHA256_ID,
      treeSha: SHA256_EMPTY_TREE,
      parents: [SHA256_ID],
      author: signature,
      committer: signature,
      message: 'm',
    });
    const entry = new GitTreeEntry({ mode: '100644', sha: SHA256_ID, path: 'file.txt' });
    const tree = new GitTree(SHA256_EMPTY_TREE, [entry]);
    const blob = new GitBlob(SHA256_ID, 'content');

    expect(commit.treeSha.format).toBe('sha256');
    expect(commit.parents[0].toString()).toBe(SHA256_ID);
    expect(tree.toMktreeFormat()).toBe(`100644 blob ${SHA256_ID}\tfile.txt\n`);
    expect(tree.sha.toString()).toBe(SHA256_EMPTY_TREE);
    expect(blob.sha.toString()).toBe(SHA256_ID);
  });
});
