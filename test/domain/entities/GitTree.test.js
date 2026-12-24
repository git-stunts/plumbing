import GitTree from '../../../src/domain/entities/GitTree.js';
import GitTreeEntry from '../../../src/domain/entities/GitTreeEntry.js';
import GitSha from '../../../src/domain/value-objects/GitSha.js';

describe('GitTree', () => {
  const VALID_SHA = 'a1b2c3d4e5f67890123456789012345678901234';
  const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

  it('serializes to mktree format', () => {
    const entry1 = new GitTreeEntry({
      path: 'file.txt',
      sha: GitSha.from(VALID_SHA),
      mode: '100644'
    });
    const entry2 = new GitTreeEntry({
      path: 'subdir',
      sha: GitSha.from(EMPTY_TREE_SHA),
      mode: '040000'
    });
    const tree = new GitTree(null, [entry1, entry2]);

    const format = tree.toMktreeFormat();
    expect(format).toBe(`100644 blob ${VALID_SHA}\tfile.txt\n040000 tree ${EMPTY_TREE_SHA}\tsubdir\n`);
  });

  // git-stunts/plumbing#46: git mktree refuses a line whose type does not match
  // its mode, so a gitlink (mode 160000) must be labelled commit.
  it('labels a gitlink entry commit in mktree format', () => {
    const gitlink = new GitTreeEntry({ path: 'sub', sha: GitSha.from(VALID_SHA), mode: '160000' });
    const tree = new GitTree(null, [gitlink]);

    expect(tree.toMktreeFormat()).toBe(`160000 commit ${VALID_SHA}\tsub\n`);
  });

  it('labels every tree mode with the type that mode names', () => {
    const modes = ['040000', '100644', '100755', '120000', '160000'];
    const entries = modes.map((mode, i) => new GitTreeEntry({ path: `p${i}`, sha: GitSha.from(VALID_SHA), mode }));
    const tree = new GitTree(null, entries);

    expect(tree.toMktreeFormat()).toBe(
      `040000 tree ${VALID_SHA}\tp0\n` +
        `100644 blob ${VALID_SHA}\tp1\n` +
        `100755 blob ${VALID_SHA}\tp2\n` +
        `120000 blob ${VALID_SHA}\tp3\n` +
        `160000 commit ${VALID_SHA}\tp4\n`
    );
  });

  it('returns single newline for empty tree mktree format', () => {
    const tree = new GitTree(null, []);
    expect(tree.toMktreeFormat()).toBe('\n');
  });

  it('can be created from data', () => {
    const data = {
      sha: VALID_SHA,
      entries: [
        { path: 'f.txt', sha: VALID_SHA, mode: '100644' }
      ]
    };
    const tree = GitTree.fromData(data);
    expect(tree.sha.toString()).toBe(VALID_SHA);
    expect(tree.entries[0].path).toBe('f.txt');
  });
});
