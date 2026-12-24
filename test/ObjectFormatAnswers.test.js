import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import GitPlumbing, { GitRepositoryService, ShellRunnerFactory } from '../index.js';
import InvalidArgumentError from '../src/domain/errors/InvalidArgumentError.js';
import UnsupportedCapabilityError from '../src/domain/errors/UnsupportedCapabilityError.js';
import GitObjectFormat from '../src/domain/services/GitObjectFormat.js';

// Medium: real git on a fresh bare repository per test; where a test says so,
// one kind of object-format read is answered by a stand-in instead of git
// (git-stunts/plumbing#34, second re-review of #37).
//
// Oracle: git-rev-parse(1). git 2.29 and later print the format as one
// lowercase word, `sha1` or `sha256`. Only git before 2.29, which does not
// know `--show-object-format`, prints the option back, and only that may be
// read as a SHA-1 repository. No git prints nothing: an empty answer comes
// from a custom runner, so it is refused like any other answer that is not a
// format (git-stunts/plumbing#47). changedFiles() and merge-tree
// sessions need git 2.41 and 2.43, so there no answer but `sha1` or `sha256`
// is a format. Any other answer (another spelling, extra lines, an error on
// stdout, a line shifted by a path holding a newline) is refused and never
// remembered: a remembered `sha1` would let a 40-digit id through to git in a
// SHA-256 repository, where git expands it as an abbreviation.
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Plumbing Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Plumbing Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const GARBLED = ['SHA256', 'Sha1', 'sha256\nwarning', 'fatal: x'];
/** Answers with no format in them, which no git prints (git-stunts/plumbing#47). */
const EMPTY = ['', '\n', '  '];

/**
 * GitPlumbing over real git that records every git it runs. A read with
 * `--git-path` (changedFiles, merge-tree sessions) is answered with
 * `combined(n)` as its format line when that is defined; a plain
 * `rev-parse --show-object-format` with `plain(n)`. `undefined` lets git
 * answer.
 */
function plumbingAnswering(repoPath, { combined = () => undefined, plain = () => undefined } = {}) {
  const ports = ShellRunnerFactory.createPorts();
  const calls = [];
  const reads = { combined: 0, plain: 0 };
  const runner = async (options) => {
    calls.push(options.args);
    if (!options.args.includes('--show-object-format')) {
      return await ports.runner(options);
    }
    const kind = options.args.includes('--git-path') ? 'combined' : 'plain';
    reads[kind] += 1;
    const format = (kind === 'combined' ? combined : plain)(reads[kind]);
    if (format === undefined) {
      return await ports.runner(options);
    }
    const lines = [
      ...(kind === 'combined' ? [path.join(repoPath, 'objects')] : []),
      format,
      ...(options.args.includes('--is-shallow-repository') ? ['false'] : []),
    ];
    return await ports.runner({ ...options, command: 'printf', args: ['%s\\n', ...lines] });
  };
  const sessionRunner = Object.assign(
    async (options) => {
      calls.push(options.args);
      return await ports.sessionRunner(options);
    },
    { capabilities: ports.sessionRunner.capabilities }
  );
  return { git: new GitPlumbing({ cwd: repoPath, runner, sessionRunner }), calls, reads };
}

const ran = (calls, command) => calls.filter((args) => args.includes(command)).length;
const failureOf = async (promise) => await promise.then(() => null, (thrown) => thrown);

async function commitIn(git, content) {
  const blob = await git.execute({ args: ['hash-object', '-w', '--stdin'], input: content });
  const tree = await git.execute({ args: ['mktree'], input: `100644 blob ${blob}\tf.txt\n` });
  return await git.execute({ args: ['commit-tree', tree, '-m', content], env: IDENTITY });
}

describe('object-format answers that are not a format', () => {
  let repositories;

  beforeEach(() => {
    repositories = [];
  });

  afterEach(() => {
    for (const repoPath of repositories) {
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });

  async function repository(initArgs, prefix = 'git-plumbing-answers-') {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    repositories.push(repoPath);
    const writer = await GitPlumbing.createDefault({ cwd: repoPath });
    await writer.execute({ args: ['init', '--bare', ...initArgs] });
    return { repoPath, writer };
  }

  /** After a refused read, a 40-digit id in this SHA-256 repository must still be refused. */
  async function expectShortIdRefused(git, calls, commit) {
    const failure = await failureOf(
      new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/main', newSha: commit.slice(0, 40) })
    );
    expect(failure).toBeInstanceOf(InvalidArgumentError);
    expect(failure.message).toMatch(/sha1 object id, but the repository uses sha256/u);
    expect(ran(calls, 'update-ref')).toBe(0);
  }

  for (const answer of [...GARBLED, '--show-object-format', '']) {
    it(`refuses ${JSON.stringify(answer)} in changedFiles, and remembers nothing`, async () => {
      const { repoPath, writer } = await repository(['--object-format=sha256']);
      const commit = await commitIn(writer, 'one');
      const { git, calls } = plumbingAnswering(repoPath, { combined: () => answer });

      const failure = await failureOf(git.changedFiles({ base: commit, head: commit }));

      expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
      expect(ran(calls, 'diff-tree')).toBe(0);
      await expectShortIdRefused(git, calls, commit);
    });

    it(`refuses ${JSON.stringify(answer)} in a merge-tree session, and remembers nothing`, async () => {
      const { repoPath, writer } = await repository(['--object-format=sha256']);
      const commit = await commitIn(writer, 'one');
      const { git, calls } = plumbingAnswering(repoPath, { combined: () => answer });

      const failure = await failureOf(git.openMergeTreeSession({ attributesFrom: commit }));

      expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
      expect(ran(calls, 'merge-tree')).toBe(0);
      await expectShortIdRefused(git, calls, commit);
    });
  }

  it('refuses a format line shifted by a repository path holding a newline, and remembers nothing', async () => {
    const { repoPath, writer } = await repository(['--object-format=sha256'], 'git-plumbing-new\nline-');
    const commit = await commitIn(writer, 'one');
    const { git, calls } = plumbingAnswering(repoPath);

    const failure = await failureOf(git.changedFiles({ base: commit, head: commit }));

    expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
    await expectShortIdRefused(git, calls, commit);
  });

  for (const answer of [...GARBLED, ...EMPTY]) {
    it(`refuses ${JSON.stringify(answer)} from the cached read, and reads again next time`, async () => {
      const { repoPath, writer } = await repository(['--object-format=sha256']);
      const commit = await commitIn(writer, 'one');
      const { git, calls, reads } = plumbingAnswering(repoPath, { plain: (n) => (n === 1 ? answer : undefined) });
      const repo = new GitRepositoryService({ plumbing: git });

      const failure = await failureOf(repo.updateRef({ ref: 'refs/heads/main', newSha: commit }));
      expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
      expect(ran(calls, 'update-ref')).toBe(0);

      await repo.updateRef({ ref: 'refs/heads/main', newSha: commit });
      expect(reads.plain).toBe(2);
      expect(await writer.execute({ args: ['rev-parse', 'refs/heads/main'] })).toBe(commit);
    });
  }

  for (const answer of EMPTY) {
    it(`refuses a 40-digit id after refusing ${JSON.stringify(answer)} from the cached read`, async () => {
      const { repoPath, writer } = await repository(['--object-format=sha256']);
      const commit = await commitIn(writer, 'one');
      const { git, calls, reads } = plumbingAnswering(repoPath, { plain: (n) => (n === 1 ? answer : undefined) });

      const failure = await failureOf(
        new GitRepositoryService({ plumbing: git }).updateRef({ ref: 'refs/heads/main', newSha: commit })
      );
      expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
      expect(failure.message).toMatch(/object format answer was empty; updateRef supports sha1 and sha256 repositories/u);

      await expectShortIdRefused(git, calls, commit);
      expect(reads.plain).toBe(2);
    });
  }

  for (const answer of ['--show-object-format', '--show-object-format\n']) {
    it(`reads ${JSON.stringify(answer)} from the cached read as a SHA-1 repository, as git before 2.29 answers`, async () => {
      const { repoPath, writer } = await repository([]);
      const commit = await commitIn(writer, 'one');
      const { git, reads } = plumbingAnswering(repoPath, { plain: () => answer });
      const repo = new GitRepositoryService({ plumbing: git });

      await repo.updateRef({ ref: 'refs/heads/a', newSha: commit });
      await repo.updateRef({ ref: 'refs/heads/b', newSha: commit });

      expect(reads.plain).toBe(1);
      expect(await writer.execute({ args: ['rev-parse', 'refs/heads/b'] })).toBe(commit);
    });
  }
});

describe('GitObjectFormat.parse', () => {
  for (const answer of ['', '  \n', '\n']) {
    it(`returns no known format for ${JSON.stringify(answer)}`, () => {
      expect(GitObjectFormat.isKnown(GitObjectFormat.parse(answer))).toBe(false);
    });
  }

  for (const answer of ['--show-object-format', '--show-object-format\n']) {
    it(`reads ${JSON.stringify(answer)}, git before 2.29 echoing the option, as sha1`, () => {
      expect(GitObjectFormat.parse(answer)).toBe('sha1');
    });
  }
});

// Oracle: git-stunts/plumbing#88. The refusal names what git answered, quoted,
// so an operator can see it; an empty answer is said to be empty instead of
// leaving a gap ("object format is ;").
describe('GitObjectFormat.requireKnown', () => {
  const refusalOf = (format) => {
    try {
      GitObjectFormat.requireKnown(format, 'updateRef', 'GitRepositoryService.updateRef');
    } catch (thrown) {
      return thrown;
    }
    return null;
  };

  it('says an empty answer was empty', () => {
    const error = refusalOf('');

    expect(error).toBeInstanceOf(UnsupportedCapabilityError);
    expect(error.message).toBe(
      "The repository's object format answer was empty; updateRef supports sha1 and sha256 repositories"
    );
    expect(error.details.objectFormat).toBe('');
  });

  for (const [answer, quoted] of [
    ['sha3', '"sha3"'],
    ['sha256\nwarning', '"sha256\\nwarning"'],
    ['  ', '"  "'],
  ]) {
    it(`quotes the unknown answer ${JSON.stringify(answer)}`, () => {
      const error = refusalOf(answer);

      expect(error).toBeInstanceOf(UnsupportedCapabilityError);
      expect(error.message).toBe(
        `The repository's object format is ${quoted}; updateRef supports sha1 and sha256 repositories`
      );
      expect(error.details.objectFormat).toBe(answer);
    });
  }

  for (const format of ['sha1', 'sha256']) {
    it(`accepts ${format}`, () => {
      expect(refusalOf(format)).toBe(null);
    });
  }
});
