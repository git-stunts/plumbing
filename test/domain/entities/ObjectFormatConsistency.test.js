import GitCommit from '../../../src/domain/entities/GitCommit.js';
import GitTree from '../../../src/domain/entities/GitTree.js';
import GitTreeEntry from '../../../src/domain/entities/GitTreeEntry.js';
import GitSha from '../../../src/domain/value-objects/GitSha.js';
import GitSignature from '../../../src/domain/value-objects/GitSignature.js';
import ValidationError from '../../../src/domain/errors/ValidationError.js';

// Small: pure values, no process or filesystem (git-stunts/plumbing#34).
// Oracle: a git repository has one object format, so every id one commit or
// tree names is of that format: 40 hex digits (SHA-1) or 64 (SHA-256). A
// value naming both kinds cannot be written to any repository.
const SHA1_ID = 'a'.repeat(40);
const SHA256_ID = 'b'.repeat(64);
const SHA1_EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SHA256_EMPTY_TREE = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
const signature = new GitSignature({ name: 'A', email: 'a@example.com', timestamp: 1234567890 });
const commitOf = (fields) =>
  new GitCommit({ sha: null, parents: [], author: signature, committer: signature, message: 'm', ...fields });
const entry = (sha, path = 'file.txt') => new GitTreeEntry({ mode: '100644', sha, path });

describe('one object format per commit', () => {
  it('refuses a commit whose tree and parent are of two formats', () => {
    expect(() => commitOf({ treeSha: SHA256_EMPTY_TREE, parents: [SHA1_ID] })).toThrow(ValidationError);
    expect(() => commitOf({ treeSha: SHA1_EMPTY_TREE, parents: [SHA256_ID] })).toThrow(ValidationError);
  });

  it('refuses a commit whose parents are of two formats', () => {
    expect(() => commitOf({ treeSha: SHA1_EMPTY_TREE, parents: [SHA1_ID, 'c'.repeat(64)] })).toThrow(
      ValidationError
    );
  });

  it('refuses a commit whose own id is of another format than its tree', () => {
    expect(() => commitOf({ sha: SHA256_ID, treeSha: SHA1_EMPTY_TREE })).toThrow(ValidationError);
  });

  it('refuses mixed formats in commit data too', () => {
    expect(() =>
      GitCommit.fromData({
        sha: null,
        treeSha: SHA256_EMPTY_TREE,
        parents: [SHA1_ID],
        author: signature.toJSON(),
        committer: signature.toJSON(),
        message: 'm',
      })
    ).toThrow(ValidationError);
  });

  it('accepts a commit of either format', () => {
    expect(commitOf({ treeSha: SHA1_EMPTY_TREE, parents: [SHA1_ID] }).parents).toHaveLength(1);
    expect(commitOf({ sha: SHA256_ID, treeSha: SHA256_EMPTY_TREE, parents: [SHA256_ID] }).parents).toHaveLength(1);
  });
});

describe('one object format per tree', () => {
  it('refuses a tree whose entries are of two formats', () => {
    expect(() => new GitTree(null, [entry(SHA1_ID, 'a'), entry(SHA256_ID, 'b')])).toThrow(ValidationError);
  });

  it('refuses a tree whose own id is of another format than its entries', () => {
    expect(() => new GitTree(SHA256_EMPTY_TREE, [entry(SHA1_ID)])).toThrow(ValidationError);
  });

  it('refuses an added entry of the other format', () => {
    expect(() => new GitTree(null, [entry(SHA1_ID, 'a')]).addEntry(entry(SHA256_ID, 'b'))).toThrow(ValidationError);
  });

  it('refuses mixed formats in tree data too', () => {
    expect(() =>
      GitTree.fromData({
        sha: null,
        entries: [
          { mode: '100644', sha: SHA1_ID, path: 'a' },
          { mode: '100644', sha: SHA256_ID, path: 'b' },
        ],
      })
    ).toThrow(ValidationError);
  });

  it('accepts a tree of either format', () => {
    expect(new GitTree(null, [entry(SHA1_ID, 'a'), entry('c'.repeat(40), 'b')]).entries).toHaveLength(2);
    expect(new GitTree(SHA256_EMPTY_TREE, [entry(SHA256_ID)]).entries).toHaveLength(1);
  });
});

describe('GitTree.empty', () => {
  it('is the SHA-1 empty tree by default, as before', () => {
    expect(GitTree.empty().sha.toString()).toBe(SHA1_EMPTY_TREE);
  });

  it('is the empty tree of the format it is given', () => {
    expect(GitTree.empty('sha1').sha.equals(GitSha.emptyTree('sha1'))).toBe(true);
    expect(GitTree.empty('sha256').sha.toString()).toBe(SHA256_EMPTY_TREE);
    expect(GitTree.empty('sha256').entries).toEqual([]);
    expect(() => GitTree.empty('md5')).toThrow(ValidationError);
  });
});
