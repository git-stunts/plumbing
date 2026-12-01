import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import GitPlumbing, { GitBlob, GitPersistenceService, GitTree } from '../index.js';
import GitTreeEntry from '../src/domain/entities/GitTreeEntry.js';

// Medium: real git on a fresh bare repository per test (git-stunts/plumbing#46).
//
// Oracle: git itself. `git mktree` refuses a line whose type does not match
// its mode, so writeTree() of a tree holding a gitlink (mode 160000) succeeds
// only if the gitlink is labelled `commit`. The written tree is read back with
// `git ls-tree`, run outside plumbing through node:child_process. The gitlink
// names a commit that is not in the object database: git does not require a
// submodule's commit to exist, and writeTree() does not pass `--missing`.
//
// The whole file runs with GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1
// and HOME in a temporary directory, so the host's configuration reaches
// neither plumbing nor the oracle.
const GITLINK = { sha1: '1'.repeat(40), sha256: '2'.repeat(64) };
const PINNED = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };

let home;

/** Runs real git outside plumbing, with none of the host's configuration. */
function gitOutside(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    env: { PATH: process.env.PATH, HOME: home, ...PINNED },
  });
  return { code: result.status, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

// One enclosing suite, so the environment hooks below are suite hooks: Deno's
// BDD runner refuses a global hook once a test is registered.
describe('writeTree with a gitlink entry', () => {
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

  for (const format of ['sha1', 'sha256']) {
    it(`writes a gitlink as a commit entry in a ${format} repository`, async () => {
      const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), `git-plumbing-gitlink-${format}-`));
      repositories.push(repoPath);
      expect(gitOutside(repoPath, ['init', '--bare', `--object-format=${format}`]).code).toBe(0);
      const git = await GitPlumbing.createDefault({ cwd: repoPath });
      const persistence = new GitPersistenceService({ plumbing: git });

      const blob = await persistence.writeBlob(GitBlob.fromContent('file content'));
      const tree = new GitTree(null, [
        new GitTreeEntry({ path: 'f.txt', sha: blob, mode: '100644' }),
        new GitTreeEntry({ path: 'sub', sha: GITLINK[format], mode: '160000' }),
      ]);

      const treeId = await persistence.writeTree(tree);

      expect(gitOutside(repoPath, ['cat-file', '-t', treeId.toString()]).stdout).toBe('tree\n');
      const listing = gitOutside(repoPath, ['ls-tree', treeId.toString()]);
      expect(listing.code).toBe(0);
      expect(listing.stdout).toBe(`100644 blob ${blob}\tf.txt\n160000 commit ${GITLINK[format]}\tsub\n`);
    });
  }
});
