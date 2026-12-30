import fs from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import GitPlumbing, { GitMergeResult, GitSha, ShellRunnerFactory } from '../index.js';
import ShellRunner from '../ShellRunner.js';
import InvalidArgumentError from '../src/domain/errors/InvalidArgumentError.js';
import UnsupportedCapabilityError from '../src/domain/errors/UnsupportedCapabilityError.js';

// Medium: real git (2.43 or later) on a fresh repository per test, built from
// objects, so no index, working tree or checkout is involved.
// Oracle: git-stunts/plumbing#27 and flyingrobots/footprint ADR 0001. Each
// isolation test first shows, with a plain `git merge-tree` in the same
// repository, that the user's setting is live and changes the answer; the
// session must give the answer the repository alone gives.
const ENCODER = new TextEncoder();
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Plumbing Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Plumbing Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const DEADLINE_MS = 1000;

async function freshRepository(args = ['init', '--bare']) {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-merge-'));
  const git = await GitPlumbing.createDefault({ cwd: repoPath });
  await git.execute({ args });
  return { git, repoPath };
}

async function blob(git, content) {
  return await git.execute({ args: ['hash-object', '-w', '--stdin'], input: ENCODER.encode(content) });
}

/** Writes a tree from `{ name: content | { tree } }`, nesting objects as subtrees. */
async function tree(git, entries) {
  let input = '';
  for (const [name, value] of Object.entries(entries)) {
    if (typeof value === 'string') {
      input += `100644 blob ${await blob(git, value)}\t${name}\n`;
    } else {
      input += `040000 tree ${await tree(git, value)}\t${name}\n`;
    }
  }
  return await git.execute({ args: ['mktree'], input });
}

async function commit(git, entries, parents = []) {
  const treeOid = await tree(git, entries);
  const parentArgs = parents.flatMap((parent) => ['-p', `${parent}`]);
  return GitSha.from(
    await git.execute({
      args: ['commit-tree', treeOid, ...parentArgs, '-m', 'fixture'],
      env: IDENTITY,
    })
  );
}

/** Base `a..e`; ours changes the first line, theirs the last, other the first differently. */
async function linePairs(git, extra = {}) {
  const base = await commit(git, { 'f.txt': 'a\nb\nc\nd\ne\n', ...extra });
  const ours = await commit(git, { 'f.txt': 'A\nb\nc\nd\ne\n', ...extra }, [base]);
  const theirs = await commit(git, { 'f.txt': 'a\nb\nc\nd\nE\n', ...extra }, [base]);
  const other = await commit(git, { 'f.txt': 'Z\nb\nc\nd\ne\n', ...extra }, [base]);
  return { base, ours, theirs, other };
}

/** A plain `git merge-tree` in the repository, with the user's configuration: exit 0 is clean, 1 conflicted. */
async function plainMergeExitCode(repoPath, ours, theirs, globalArgs = []) {
  const result = await ShellRunner.run({
    command: 'git',
    args: [...globalArgs, 'merge-tree', '--write-tree', '--name-only', `${ours}`, `${theirs}`],
    cwd: repoPath,
  });
  for await (const _ of result.stdoutStream) {
    // Only the exit code is the witness.
  }
  return (await result.exitPromise).code;
}

async function readBlobAt(git, treeSha, name) {
  const listing = await git.execute({ args: ['ls-tree', `${treeSha}`, name] });
  const oid = listing.split(/\s+/)[2];
  return await git.execute({ args: ['cat-file', 'blob', oid] });
}

/** An exited process that nobody reaped is a zombie (`Z`): it has exited. */
function hasExited(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return true;
  }
}

/** Waits on the condition, never a duration: a process that survives hangs the test. */
async function untilExited(pid) {
  while (!hasExited(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('merge-tree session', () => {
  let git;
  let repoPath;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it('answers a clean pair and a conflicted pair in one session', async () => {
    const { base, ours, theirs, other } = await linePairs(git);
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    let results;
    try {
      results = await merges.mergeMany([
        { ours, theirs },
        { ours, theirs: other },
      ]);
    } finally {
      await merges.close();
    }

    expect(results.map(({ kind }) => kind)).toEqual(['clean', 'conflicted']);
    expect(results[1].paths).toEqual(['f.txt']);
    // Oracle: a three-way merge of two disjoint line edits keeps both.
    expect(await readBlobAt(git, results[0].tree, 'f.txt')).toBe('A\nb\nc\nd\nE');
  });

  it('returns each answer as a validated GitMergeResult value', async () => {
    const { base, ours, theirs } = await linePairs(git);
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    const result = await merges.merge({ ours, theirs });
    await merges.close();

    expect(result).toBeInstanceOf(GitMergeResult);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.tree).toBeInstanceOf(GitSha);
  });

  it('reports a directory-rename split as conflicted with no paths', async () => {
    const base = await commit(git, { dir: { a: 'aaa\n', b: 'bbb\n' } });
    const ours = await commit(git, { x: { a: 'aaa\n' }, y: { b: 'bbb\n' } }, [base]);
    const theirs = await commit(git, { dir: { a: 'aaa\n', b: 'bbb\n', c: 'ccc\n' } }, [base]);
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    const result = await merges.merge({ ours, theirs });
    await merges.close();

    expect(result).toMatchObject({ kind: 'conflicted', paths: [] });
  });

  it('refuses unrelated histories by default as a typed error', async () => {
    const { base, ours } = await linePairs(git);
    const unrelated = await commit(git, { 'f.txt': 'unrelated\n' });
    const merges = await git.openMergeTreeSession({ attributesFrom: base });

    await expect(merges.merge({ ours, theirs: unrelated })).rejects.toMatchObject({
      details: { code: 'MERGE_UNRELATED_HISTORIES', index: 0 },
    });
    await merges.close();
  });

  it('answers the next call after a call git could not answer', async () => {
    const { base, ours, theirs } = await linePairs(git);
    const unrelated = await commit(git, { 'f.txt': 'unrelated\n' });
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    await expect(merges.merge({ ours, theirs: unrelated })).rejects.toBeDefined();
    const result = await merges.merge({ ours, theirs });
    await merges.close();

    expect(result.kind).toBe('clean');
  });

  it('merges unrelated histories when the session allows them', async () => {
    const { base, ours } = await linePairs(git);
    const unrelated = await commit(git, { 'f.txt': 'unrelated\n' });
    const merges = await git.openMergeTreeSession({
      attributesFrom: base,
      allowUnrelatedHistories: true,
    });
    const result = await merges.merge({ ours, theirs: unrelated });
    await merges.close();

    expect(result).toMatchObject({ kind: 'conflicted', paths: ['f.txt'] });
  });

  it('reports a missing commit as a failed merge', async () => {
    const { base, ours } = await linePairs(git);
    const missing = GitSha.from('0123456789abcdef0123456789abcdef01234567');
    const merges = await git.openMergeTreeSession({ attributesFrom: base });

    await expect(merges.merge({ ours, theirs: missing })).rejects.toMatchObject({
      details: { code: 'MERGE_TREE_FAILED' },
    });
    await merges.close();
  });

  it('rejects a pair that is not two commit ids before writing to git', async () => {
    const { base, ours } = await linePairs(git);
    const merges = await git.openMergeTreeSession({ attributesFrom: base });

    await expect(merges.mergeMany([{ ours, theirs: 'HEAD' }])).rejects.toBeInstanceOf(
      InvalidArgumentError
    );
    await expect(merges.mergeMany({ ours, theirs: ours })).rejects.toBeInstanceOf(
      InvalidArgumentError
    );
    await expect(merges.mergeMany([{ ours, theirs: ours }])).resolves.toHaveLength(1);
    await merges.close();
  });

  it('answers many merges past one pipe buffer through one session', async () => {
    const { base, ours, theirs, other } = await linePairs(git);
    const pairs = Array.from({ length: 2000 }, (_, i) => ({ ours, theirs: i % 2 === 0 ? theirs : other }));
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    const results = await merges.mergeMany(pairs);
    await merges.close();

    // About 47 bytes of answer per merge: 2000 answers are past a 64 KiB pipe buffer.
    expect(results).toHaveLength(2000);
    expect(results.filter(({ kind }) => kind === 'clean')).toHaveLength(1000);
    expect(results.filter(({ kind }) => kind === 'conflicted')).toHaveLength(1000);
  });

  it('answers N merges in one call with one git process', async () => {
    const { base, ours, theirs, other } = await linePairs(git);
    const ports = ShellRunnerFactory.createPorts();
    const spawned = { sessions: [], commands: [] };
    const counted = new GitPlumbing({
      cwd: repoPath,
      runner: async (options) => {
        spawned.commands.push(options.args);
        return await ports.runner(options);
      },
      sessionRunner: Object.assign(
        async (options) => {
          spawned.sessions.push(options.args);
          return await ports.sessionRunner(options);
        },
        { capabilities: ports.sessionRunner.capabilities }
      ),
    });
    const merges = await counted.openMergeTreeSession({ attributesFrom: base });
    const results = await merges.mergeMany([
      { ours, theirs },
      { ours, theirs: other },
      { ours: theirs, theirs: other },
      { ours: other, theirs },
    ]);
    await merges.close();

    expect(results).toHaveLength(4);

    const mergeProcesses = [...spawned.sessions, ...spawned.commands].filter((args) =>
      args.includes('merge-tree')
    );
    expect(mergeProcesses).toHaveLength(1);
    expect(spawned.sessions).toHaveLength(1);
  });

  it('stops git at the deadline of a call it never answers', async () => {
    // A stand-in git that never answers: a broken deadline hangs this test.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-silent-git-'));
    const pidFile = path.join(scratch, 'pid');
    const silentGit = path.join(scratch, 'git');
    fs.writeFileSync(silentGit, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 100000\n`, { mode: 0o755 });
    const { base, ours, theirs } = await linePairs(git);
    const ports = ShellRunnerFactory.createPorts();
    const withSilentGit = new GitPlumbing({
      cwd: repoPath,
      runner: ports.runner,
      sessionRunner: Object.assign(
        async (options) => await ports.sessionRunner({ ...options, command: silentGit }),
        { capabilities: ports.sessionRunner.capabilities }
      ),
    });
    const merges = await withSilentGit.openMergeTreeSession({
      attributesFrom: base,
      timeout: DEADLINE_MS,
    });
    try {
      await expect(merges.merge({ ours, theirs })).rejects.toMatchObject({
        details: { code: 'SESSION_TIMED_OUT' },
      });
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      await untilExited(pid);
      expect(hasExited(pid)).toBe(true);
    } finally {
      await merges.close();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('merge-tree session isolation', () => {
  let git;
  let repoPath;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it('keeps an info/attributes line from turning a clean merge into a conflict', async () => {
    const { base, ours, theirs } = await linePairs(git);
    fs.mkdirSync(path.join(repoPath, 'info'), { recursive: true });
    fs.writeFileSync(path.join(repoPath, 'info', 'attributes'), 'f.txt -merge\n');

    expect(await plainMergeExitCode(repoPath, ours, theirs)).toBe(1);
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    const result = await merges.merge({ ours, theirs });
    await merges.close();
    expect(result.kind).toBe('clean');
  });

  it("keeps the clone's core.attributesFile from changing a result", async () => {
    const { base, ours, theirs } = await linePairs(git);
    const attributes = path.join(repoPath, 'personal-attributes');
    fs.writeFileSync(attributes, 'f.txt -merge\n');
    await git.execute({ args: ['config', 'core.attributesFile', attributes] });

    expect(await plainMergeExitCode(repoPath, ours, theirs)).toBe(1);
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    const result = await merges.merge({ ours, theirs });
    await merges.close();
    expect(result.kind).toBe('clean');
  });

  it('keeps a configured merge driver from changing a result', async () => {
    const { base, ours, theirs } = await linePairs(git, { '.gitattributes': 'f.txt merge=mine\n' });
    // A driver that always fails turns every merge of f.txt into a conflict.
    await git.execute({ args: ['config', 'merge.mine.driver', 'false'] });

    expect(await plainMergeExitCode(repoPath, ours, theirs, [`--attr-source=${base}`])).toBe(1);
    const merges = await git.openMergeTreeSession({ attributesFrom: base });
    const result = await merges.merge({ ours, theirs });
    await merges.close();
    expect(result.kind).toBe('clean');
  });

  it("keeps a user's global merge.directoryRenames from changing a result", async () => {
    // git's default (`conflict`) conflicts when theirs adds a file to a directory ours renamed.
    const base = await commit(git, { dir: { a: 'aaa\n', b: 'bbb\n' } });
    const ours = await commit(git, { renamed: { a: 'aaa\n', b: 'bbb\n' } }, [base]);
    const theirs = await commit(git, { dir: { a: 'aaa\n', b: 'bbb\n', c: 'ccc\n' } }, [base]);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-merge-home-'));
    fs.writeFileSync(path.join(home, '.gitconfig'), '[merge]\n\tdirectoryRenames = true\n');
    const saved = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
    process.env.HOME = home;
    delete process.env.GIT_CONFIG_GLOBAL;
    let witness;
    let result;
    try {
      witness = await plainMergeExitCode(repoPath, ours, theirs);
      const merges = await git.openMergeTreeSession({ attributesFrom: base });
      result = await merges.merge({ ours, theirs });
      await merges.close();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      fs.rmSync(home, { recursive: true, force: true });
    }

    expect(witness).toBe(0);
    expect(result).toMatchObject({ kind: 'conflicted', paths: ['renamed/c'] });
  });

  it('honours the committed .gitattributes at attributesFrom', async () => {
    const plain = await linePairs(git);
    const marked = await linePairs(git, { '.gitattributes': 'f.txt -merge\n' });
    const unmarkedSession = await git.openMergeTreeSession({ attributesFrom: plain.base });
    const unmarked = await unmarkedSession.merge({ ours: marked.ours, theirs: marked.theirs });
    await unmarkedSession.close();
    const markedSession = await git.openMergeTreeSession({ attributesFrom: marked.base });
    const honoured = await markedSession.merge({ ours: marked.ours, theirs: marked.theirs });
    await markedSession.close();

    expect(unmarked.kind).toBe('clean');
    expect(honoured).toMatchObject({ kind: 'conflicted', paths: ['f.txt'] });
  });
});

describe('merge-tree session capability', () => {
  let git;
  let repoPath;
  let scratch;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-old-git-'));
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('refuses a git without --attr-source as UnsupportedCapabilityError', async () => {
    // A stand-in for a git before 2.41, which does not know --attr-source:
    // it refuses an unknown global option exactly as git.c does.
    const oldGit = path.join(scratch, 'git');
    fs.writeFileSync(
      oldGit,
      '#!/bin/sh\necho "unknown option: $1" >&2\necho "usage: git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]" >&2\nexit 129\n',
      { mode: 0o755 }
    );
    const { base } = await linePairs(git);
    const ports = ShellRunnerFactory.createPorts();
    const withOldGit = new GitPlumbing({
      cwd: repoPath,
      runner: ports.runner,
      sessionRunner: Object.assign(
        async (options) => await ports.sessionRunner({ ...options, command: oldGit }),
        { capabilities: ports.sessionRunner.capabilities }
      ),
    });

    const merges = await withOldGit.openMergeTreeSession({ attributesFrom: base });

    await expect(merges.merge({ ours: base, theirs: base })).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
    await merges.close();
  });

  it('refuses a session runner that cannot isolate its session', async () => {
    const { base } = await linePairs(git);
    const ports = ShellRunnerFactory.createPorts();
    const unisolated = new GitPlumbing({
      cwd: repoPath,
      runner: ports.runner,
      sessionRunner: async (options) => await ports.sessionRunner(options),
    });

    await expect(unisolated.openMergeTreeSession({ attributesFrom: base })).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
  });

  it('refuses a SHA-1 attributesFrom in a SHA-256 repository as InvalidArgumentError', async () => {
    const sha256 = await freshRepository(['init', '--bare', '--object-format=sha256']);
    try {
      await expect(
        sha256.git.openMergeTreeSession({ attributesFrom: 'a'.repeat(40) })
      ).rejects.toBeInstanceOf(InvalidArgumentError);
    } finally {
      fs.rmSync(sha256.repoPath, { recursive: true, force: true });
    }
  });

  it('rejects an attributesFrom that is not a commit id before running git', async () => {
    await expect(git.openMergeTreeSession({ attributesFrom: 'HEAD' })).rejects.toBeInstanceOf(
      InvalidArgumentError
    );
  });
});

/** A stand-in executable in `dir`, written from a shell script body. */
function standIn(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/**
 * GitPlumbing on `repoPath` whose one-shot commands and session processes may
 * each run a stand-in instead of git, and which records each session it opens.
 */
function plumbingWith(repoPath, { command, sessionCommand } = {}) {
  const ports = ShellRunnerFactory.createPorts();
  const sessions = [];
  const plumbing = new GitPlumbing({
    cwd: repoPath,
    runner: async (options) => await ports.runner(command ? { ...options, command } : options),
    sessionRunner: Object.assign(
      async (options) => {
        sessions.push(options.args);
        return await ports.sessionRunner(sessionCommand ? { ...options, command: sessionCommand } : options);
      },
      { capabilities: ports.sessionRunner.capabilities }
    ),
  });
  return { plumbing, sessions };
}

// Oracle: git-stunts/plumbing#32 review. The private GIT_DIR has no `shallow`
// file and no remotes, so in a shallow or partial clone git would read the
// repository's objects without the boundaries and promisors that make them
// complete. Such a repository is refused at open, as an unsupported capability.
describe('merge-tree session repository refusals', () => {
  let git;
  let repoPath;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it('refuses a shallow clone at open', async () => {
    const { base } = await linePairs(git);
    // A shallow clone records its boundary commits in `shallow`.
    fs.writeFileSync(path.join(repoPath, 'shallow'), `${base}\n`);

    await expect(git.openMergeTreeSession({ attributesFrom: base })).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
  });

  it('refuses a partial clone with a promisor remote at open', async () => {
    const { base } = await linePairs(git);
    await git.execute({ args: ['config', 'remote.origin.url', 'https://example.invalid/repo.git'] });
    await git.execute({ args: ['config', 'remote.origin.promisor', 'true'] });

    await expect(git.openMergeTreeSession({ attributesFrom: base })).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
  });

  // Oracle: git-stunts/plumbing#105. A check stopped at its deadline did not
  // answer, so it must not read as "not a partial clone". Each of the two
  // checks times out alone, so neither can hide behind the other.
  for (const check of ['extensions.partialClone', '^remote\\..*\\.promisor$']) {
    it(`does not open when the partial-clone check of ${check} times out`, async () => {
      const { base } = await linePairs(git);
      const ports = ShellRunnerFactory.createPorts();
      const stopped = [];
      const slow = new GitPlumbing({
        cwd: repoPath,
        runner: async (options) => {
          const result = await ports.runner(options);
          if (options.args[0] !== 'config' || !options.args.includes(check)) {
            return result;
          }
          stopped.push(check);
          await result.exitPromise;
          return {
            ...result,
            exitPromise: Promise.resolve({ code: 1, signal: 'SIGKILL', stderr: '', timedOut: true }),
          };
        },
        sessionRunner: ports.sessionRunner,
      });

      const error = await slow.openMergeTreeSession({ attributesFrom: base }).catch((caught) => caught);

      expect(error.message).toMatch(/^Git command timed out/u);
      expect(error.details.timedOut).toBe(true);
      expect(stopped).toEqual([check]);
    });
  }

  it('refuses a partial clone recorded in extensions.partialClone at open', async () => {
    const { base } = await linePairs(git);
    await git.execute({ args: ['config', 'core.repositoryformatversion', '1'] });
    await git.execute({ args: ['config', 'extensions.partialClone', 'origin'] });

    await expect(git.openMergeTreeSession({ attributesFrom: base })).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
  });
});

// Oracle: git-stunts/plumbing#32 review and git commit e95bafc52f (first in
// git 2.43.0). git 2.41 and 2.42 accept --attr-source with merge-tree but
// segfault on it, so the session needs git 2.43 or later, read from
// `git --version`.
describe('merge-tree session git version', () => {
  let git;
  let repoPath;
  let scratch;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-version-'));
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /** A git that reports `version` and otherwise is the real git. */
  function gitReporting(version) {
    return standIn(
      scratch,
      'git',
      `if [ "$1" = "--version" ]; then echo "git version ${version}"; exit 0; fi\nexec git "$@"`
    );
  }

  it('refuses git 2.42, whose merge-tree segfaults on --attr-source', async () => {
    const { base } = await linePairs(git);
    const { plumbing } = plumbingWith(repoPath, { command: gitReporting('2.42.4') });

    await expect(plumbing.openMergeTreeSession({ attributesFrom: base })).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
  });

  it('accepts git 2.43.0', async () => {
    const { base, ours, theirs } = await linePairs(git);
    const { plumbing } = plumbingWith(repoPath, { command: gitReporting('2.43.0') });

    const merges = await plumbing.openMergeTreeSession({ attributesFrom: base });
    const result = await merges.merge({ ours, theirs });
    await merges.close();

    expect(result.kind).toBe('clean');
  });
});

// Oracle: git-stunts/plumbing#32 review. terminate() abandons the session: the
// running call and every queued call reject with the typed termination error,
// and no queued call starts another git process.
describe('merge-tree session termination', () => {
  let git;
  let repoPath;
  let scratch;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-terminate-'));
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('rejects the running call and a queued call with the termination error, starting no second git', async () => {
    const pidFile = path.join(scratch, 'pid');
    const silentGit = standIn(scratch, 'git', `echo $$ > '${pidFile}'\nexec sleep 100000`);
    const { base, ours, theirs } = await linePairs(git);
    const { plumbing, sessions } = plumbingWith(repoPath, { sessionCommand: silentGit });
    const merges = await plumbing.openMergeTreeSession({ attributesFrom: base });
    const running = merges.merge({ ours, theirs }).then(
      () => null,
      (error) => error
    );
    const queued = merges.merge({ ours, theirs }).then(
      () => null,
      (error) => error
    );
    while (!fs.existsSync(pidFile)) {
      // Waits on the condition, never a duration: git never starting hangs the test.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await merges.terminate();

    expect((await running)?.details?.code).toBe('SESSION_TERMINATED');
    expect((await queued)?.details?.code).toBe('SESSION_TERMINATED');
    expect(sessions).toHaveLength(1);
  });
});

// Oracle: git-stunts/plumbing#32 review. A failure plumbing raised itself (an
// answer budget, a malformed answer) stays that failure even when git wrote a
// warning to stderr; only git's own failure is MERGE_TREE_FAILED.
describe('merge-tree session failure reasons', () => {
  let git;
  let repoPath;
  let scratch;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-failure-'));
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('reports an answer budget exceeded as OUTPUT_LIMIT_EXCEEDED though git warned', async () => {
    const warningGit = standIn(scratch, 'git', 'echo "warning: something harmless" >&2\nexec git "$@"');
    const { base, ours, theirs, other } = await linePairs(git);
    const { plumbing } = plumbingWith(repoPath, { sessionCommand: warningGit });
    const merges = await plumbing.openMergeTreeSession({ attributesFrom: base });

    const outcome = merges.mergeMany(
      [
        { ours, theirs },
        { ours, theirs: other },
      ],
      { maxBytes: 50 }
    );

    await expect(outcome).rejects.toMatchObject({ details: { code: 'OUTPUT_LIMIT_EXCEEDED' } });
    await merges.close();
  });

  it('reports a malformed answer as a protocol failure though git warned', async () => {
    const garbledGit = standIn(
      scratch,
      'git',
      "echo 'warning: something harmless' >&2\ncat >/dev/null\nprintf 'x\\000tree\\000\\000'"
    );
    const { base, ours, theirs } = await linePairs(git);
    const { plumbing } = plumbingWith(repoPath, { sessionCommand: garbledGit });
    const merges = await plumbing.openMergeTreeSession({ attributesFrom: base });

    await expect(merges.merge({ ours, theirs })).rejects.toMatchObject({
      details: { code: 'GIT_PROTOCOL_ERROR' },
    });
    await merges.close();
  });

  it('reports git dying of a signal as MERGE_TREE_FAILED', async () => {
    const crashingGit = standIn(scratch, 'git', 'cat >/dev/null\nkill -SEGV $$');
    const { base, ours, theirs } = await linePairs(git);
    const { plumbing } = plumbingWith(repoPath, { sessionCommand: crashingGit });
    const merges = await plumbing.openMergeTreeSession({ attributesFrom: base });

    await expect(merges.merge({ ours, theirs })).rejects.toMatchObject({
      message: 'git merge-tree failed: was killed by SIGSEGV',
      details: { code: 'MERGE_TREE_FAILED', exitCode: null, signal: 'SIGSEGV' },
    });
    await merges.close();
  });
});

/** The current runtime, running one script. */
function runtimeCommand(script, args) {
  if (typeof Deno !== 'undefined') {
    return [Deno.execPath(), ['run', '--allow-all', script, ...args]];
  }
  return [process.execPath, [script, ...args]];
}

// Oracle: git-stunts/plumbing#32 review. The private GIT_DIR is plumbing's to
// remove; a process that exits with a session still open must not leave it in
// the temporary directory.
describe('merge-tree session private directory', () => {
  let git;
  let repoPath;
  let tmp;

  beforeEach(async () => {
    ({ git, repoPath } = await freshRepository());
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-tmpdir-'));
  });

  afterEach(() => {
    fs.rmSync(repoPath, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('removes the private git directory when the process exits with the session open', async () => {
    const { base } = await linePairs(git);
    const script = fileURLToPath(new URL('./support/merge-tree-parent.js', import.meta.url));
    const [command, args] = runtimeCommand(script, [repoPath, `${base}`]);

    const report = await new Promise((resolve, reject) => {
      const parent = spawn(command, args, {
        env: { ...process.env, TMPDIR: tmp },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let stdout = '';
      parent.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      parent.once('error', reject);
      parent.once('exit', (code) => resolve({ code, stdout }));
    });
    const left = fs.readdirSync(tmp).filter((name) => name.startsWith('git-plumbing-isolated-'));

    expect(report.code).toBe(0);
    expect(JSON.parse(report.stdout).whileOpen).toHaveLength(1);
    expect(left).toEqual([]);
  });
});
