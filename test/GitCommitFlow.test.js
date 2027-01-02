import GitPlumbing from '../index.js';
import { ValidationError } from '../errors.js';
import ShellRunner from '../ShellRunner.js';
import GitSignature from '../src/domain/value-objects/GitSignature.js';
import GitSha from '../src/domain/value-objects/GitSha.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

describe('Git Commit Flow', () => {
  let git;
  let repoPath;

  beforeAll(async () => {
    repoPath = path.join(os.tmpdir(), `git-plumbing-test-${Math.random().toString(36).substring(7)}`);
    fs.mkdirSync(repoPath, { recursive: true });
    
    git = await GitPlumbing.createDefault({ cwd: repoPath });
    
    // Initialize repository
    await git.execute({ args: ['init'] });
  });

  afterAll(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  const signature = new GitSignature({
    name: 'Commit Flow',
    email: 'commit-flow@example.com',
    timestamp: 1234567890,
  });

  for (const [name, files] of [
    ['an empty object', {}],
    ['an empty array', []],
    ['null', null],
    ['undefined', undefined],
  ]) {
    it(`refuses ${name} for files before running git`, async () => {
      const commands = [];
      const repo = await GitPlumbing.createRepository({
        cwd: repoPath,
        runner: (options) => {
          commands.push(options.args[0]);
          return ShellRunner.run(options);
        },
      });

      const failure = await repo.createCommitFromFiles({
        message: 'No files',
        author: signature,
        committer: signature,
        parents: [],
        files,
      }).catch((error) => error);

      expect({ errorType: failure.constructor.name, commands }).toEqual({
        errorType: 'ValidationError',
        commands: [],
      });
      expect(failure).toBeInstanceOf(ValidationError);
      expect(failure.message).toContain('files');
    });
  }

  it('commits files from a non-empty iterable', async () => {
    const repo = await GitPlumbing.createRepository({ cwd: repoPath });
    const commit = await repo.createCommitFromFiles({
      message: 'Files from an iterable',
      author: signature,
      committer: signature,
      parents: [],
      files: new Set([{ path: 'iterable.txt', content: 'From the iterable.' }]),
    });

    const content = await git.execute({ args: ['cat-file', '-p', `${commit}:iterable.txt`] });
    expect(content).toBe('From the iterable.');
  });

  it('orchestrates a full commit sequence', async () => {
    const signature = new GitSignature({
      name: 'James Ross',
      email: 'james@flyingrobots.dev',
      timestamp: Math.floor(Date.now() / 1000)
    });

    const commitSha = await git.commit({
      branch: 'refs/heads/main',
      message: 'Orchestrated commit',
      author: signature,
      committer: signature,
      parents: [],
      files: [
        { path: 'hello.txt', content: 'Hello from flow!' },
        { path: 'test.bin', content: new Uint8Array([1, 2, 3, 4, 5]) }
      ]
    });

    expect(commitSha).toBeInstanceOf(GitSha);
    
    // Verify the commit exists
    const verifiedMessage = await git.execute({
      args: ['cat-file', '-p', commitSha.toString()]
    });
    expect(verifiedMessage).toContain('Orchestrated commit');
    
    // Verify reference was updated
    const headSha = await git.execute({
      args: ['rev-parse', 'refs/heads/main']
    });
    expect(headSha.trim()).toBe(commitSha.toString());
  });
});
