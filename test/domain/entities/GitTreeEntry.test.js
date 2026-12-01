import GitTreeEntry from '../../../src/domain/entities/GitTreeEntry.js';
import GitSha from '../../../src/domain/value-objects/GitSha.js';
import GitFileMode from '../../../src/domain/value-objects/GitFileMode.js';
import ValidationError from '../../../src/domain/errors/ValidationError.js';

describe('GitTreeEntry', () => {
  const sha = GitSha.EMPTY_TREE;
  const regularMode = new GitFileMode(GitFileMode.REGULAR);
  const treeMode = new GitFileMode(GitFileMode.TREE);

  it('creates a valid entry', () => {
    const entry = new GitTreeEntry({ mode: regularMode, sha, path: 'file.txt' });
    expect(entry.mode).toBe(regularMode);
    expect(entry.sha).toBe(sha);
    expect(entry.path).toBe('file.txt');
  });

  it('throws for invalid SHA', () => {
    expect(() => new GitTreeEntry({ mode: regularMode, sha: 'not-a-sha', path: 'file.txt' })).toThrow(ValidationError);
  });

  // git mktree reads one entry per line, so these would end the line early
  // (git-stunts/plumbing#84).
  for (const [name, path] of [
    ['a newline', `a\n160000 commit ${'a'.repeat(40)}\tsmuggled`],
    ['a trailing newline', 'a\n'],
    ['a NUL byte', 'a\0b'],
  ]) {
    it(`throws ValidationError for a path with ${name}`, () => {
      expect(() => new GitTreeEntry({ mode: regularMode, sha, path })).toThrow(ValidationError);
    });
  }

  it('keeps a path with spaces, a tab and non-ASCII characters', () => {
    const entry = new GitTreeEntry({ mode: regularMode, sha, path: 'with space and\ttab ünïcode' });
    expect(entry.path).toBe('with space and\ttab ünïcode');
  });

  it('identifies tree correctly', () => {
    const entry = new GitTreeEntry({ mode: treeMode, sha, path: 'dir' });
    expect(entry.isTree()).toBe(true);
    expect(entry.isBlob()).toBe(false);
  });
});