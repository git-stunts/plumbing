import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import GitPlumbing, * as plumbing from '@git-stunts/plumbing';

describe('public commit entities (git-stunts/plumbing#113)', () => {
  it('writes and reads a commit using only the package exports', async () => {
    const { GitBlob, GitCommit, GitSha, GitSignature, GitTree } = plumbing;
    expect(typeof GitCommit).toBe('function');

    const cwd = mkdtempSync(join(tmpdir(), 'plumbing-public-commit-'));
    try {
      const git = await GitPlumbing.createDefault({ cwd });
      await git.execute({ args: ['init', '--bare', '--object-format=sha1'] });
      const repo = await GitPlumbing.createRepository({ cwd });
      const blob = await repo.writeBlob(GitBlob.fromContent('From the public API'));
      const treeSha = await repo.writeTree(new GitTree(null, [
        { path: 'hello.txt', mode: '100644', sha: blob.toString() },
      ]));
      const signature = new GitSignature({
        name: 'Public API Test',
        email: 'public-api@example.com',
        timestamp: 1234567890,
      });
      const commit = new GitCommit({
        sha: null,
        treeSha,
        author: signature,
        committer: signature,
        message: 'Commit from the package',
      });

      const commitSha = await repo.writeCommit(commit);

      expect(commitSha).toBeInstanceOf(GitSha);
      const output = await git.execute({ args: ['cat-file', 'commit', commitSha.toString()] });
      expect(output).toContain(`tree ${treeSha}\n`);
      expect(output).toContain('\n\nCommit from the package');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('adds a public GitTreeEntry to a GitTree', () => {
    const { GitSha, GitTree, GitTreeEntry } = plumbing;
    expect(typeof GitTreeEntry).toBe('function');

    const entry = new GitTreeEntry({
      path: 'hello.txt',
      mode: '100644',
      sha: GitSha.from('1'.repeat(40)),
    });

    const tree = new GitTree().addEntry(entry);
    expect(tree.entries).toEqual([entry]);
  });
});
