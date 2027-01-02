/**
 * @fileoverview GitPlumbing - The primary domain service for Git plumbing operations
 */

import {
  RunnerOptionsSchema,
  DEFAULT_COMMAND_TIMEOUT,
  DEFAULT_MAX_BUFFER_SIZE,
  MAX_COMMAND_TIMEOUT,
} from './src/ports/RunnerOptionsSchema.js';
import { SessionRunnerOptionsSchema } from './src/ports/SessionRunnerOptionsSchema.js';
import { SESSION_ISOLATION } from './src/ports/CommandSessionRunnerPort.js';

// Value Objects
import GitSha from './src/domain/value-objects/GitSha.js';
import GitRef from './src/domain/value-objects/GitRef.js';
import GitSignature from './src/domain/value-objects/GitSignature.js';
import CommandRetryPolicy from './src/domain/value-objects/CommandRetryPolicy.js';
import GitChangedFile from './src/domain/value-objects/GitChangedFile.js';
import GitMergeResult from './src/domain/value-objects/GitMergeResult.js';

// Entities
import GitBlob from './src/domain/entities/GitBlob.js';
import GitCommit from './src/domain/entities/GitCommit.js';
import GitTree from './src/domain/entities/GitTree.js';
import GitTreeEntry from './src/domain/entities/GitTreeEntry.js';

// Services
import GitPlumbingError from './src/domain/errors/GitPlumbingError.js';
import GitObjectMissingError from './src/domain/errors/GitObjectMissingError.js';
import GitProtocolError from './src/domain/errors/GitProtocolError.js';
import InvalidArgumentError from './src/domain/errors/InvalidArgumentError.js';
import UnsupportedCapabilityError from './src/domain/errors/UnsupportedCapabilityError.js';
import SessionTerminatedError from './src/domain/errors/SessionTerminatedError.js';
import PlumbingErrorCode from './src/domain/errors/PlumbingErrorCode.js';
import isPlumbingError from './src/domain/errors/isPlumbingError.js';
import CommandSanitizer from './src/domain/services/CommandSanitizer.js';
import ShellRunnerFactory from './src/infrastructure/factories/ShellRunnerFactory.js';
import GitRepositoryService from './src/domain/services/GitRepositoryService.js';
import ExecutionOrchestrator from './src/domain/services/ExecutionOrchestrator.js';
import CommandEnding from './src/domain/value-objects/CommandEnding.js';
import GitErrorClassifier from './src/domain/services/GitErrorClassifier.js';
import GitBinaryChecker from './src/domain/services/GitBinaryChecker.js';
import GitCommandBuilder from './src/domain/services/GitCommandBuilder.js';
import GitPersistenceService from './src/domain/services/GitPersistenceService.js';
import GitDiffTreeDecoder from './src/domain/services/GitDiffTreeDecoder.js';

// Infrastructure
import GitStream from './src/infrastructure/GitStream.js';
import CommandSession from './src/infrastructure/CommandSession.js';
import GitCatFileSession from './src/infrastructure/protocols/GitCatFileSession.js';
import GitFastImportSession from './src/infrastructure/protocols/GitFastImportSession.js';
import GitMktreeSession from './src/infrastructure/protocols/GitMktreeSession.js';
import GitUpdateRefSession from './src/infrastructure/protocols/GitUpdateRefSession.js';
import GitMergeTreeSession, { commitId } from './src/infrastructure/protocols/GitMergeTreeSession.js';
import IsolatedGitDirectory from './src/infrastructure/IsolatedGitDirectory.js';
import GitObjectFormat, { isAbsolutePath } from './src/domain/services/GitObjectFormat.js';
import { declareSignalHandler } from './src/infrastructure/SignalOwnership.js';

/**
 * git 2.41 and 2.42 accept `--attr-source` with `merge-tree` but segfault on it;
 * git 2.43.0 carries the fix (git commit e95bafc52f).
 */
const MERGE_TREE_MIN_GIT = Object.freeze([2, 43]);

const CHANGED_FILES = 'GitPlumbing.changedFiles';

/** The global `--attr-source` option arrived in git 2.41. */
const CHANGED_FILES_MIN_GIT = Object.freeze([2, 41]);

/**
 * Accepts a GitSha or a string that is one.
 * @param {string} name
 * @param {unknown} value
 * @returns {GitSha}
 */
function commitArgument(name, value) {
  if (value instanceof GitSha) {
    return value;
  }
  if (typeof value === 'string') {
    try {
      return GitSha.from(value);
    } catch {
      // Reported below with the argument's name.
    }
  }
  throw new InvalidArgumentError(`${name} must be a commit id (GitSha)`, CHANGED_FILES, {
    [name]: value,
  });
}

/**
 * Refuses a limit that is not a positive safe integer.
 * @param {string} name
 * @param {unknown} value
 * @param {string} operation
 */
function requirePositiveInteger(name, value, operation) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new InvalidArgumentError(`${name} must be a positive integer`, operation, { [name]: value });
  }
}

/**
 * Refuses a deadline that is not a positive safe integer, or is longer than a
 * timer can wait.
 * @param {unknown} timeout
 * @param {string} operation
 */
function requireTimeout(timeout, operation) {
  requirePositiveInteger('timeout', timeout, operation);
  if (timeout > MAX_COMMAND_TIMEOUT) {
    throw new InvalidArgumentError(`timeout must be at most ${MAX_COMMAND_TIMEOUT}`, operation, { timeout });
  }
}

/**
 * Splits the combined `rev-parse --git-path objects --show-object-format …`
 * answer of changedFiles() and merge-tree sessions into its `count` lines:
 * the objects path, the object format, and any lines after it. These need git
 * 2.41 (changedFiles) or 2.43 (merge-tree sessions) or later, which prints
 * `sha1` or `sha256`, so no git-before-2.29
 * fallback applies here (git-stunts/plumbing#34). An answer of another shape
 * (a repository path holding a newline adds a line) keeps every line between
 * the path and the trailing lines as the format, for `requireKnown()` to
 * refuse rather than misread.
 * @param {string} output
 * @param {number} count
 * @returns {string[]}
 */
function combinedAnswer(output, count) {
  const lines = output.split('\n');
  if (lines.length === count) {
    return lines;
  }
  const trailing = count - 2;
  const end = Math.max(1, lines.length - trailing);
  return [lines[0], lines.slice(1, end).join('\n'), ...lines.slice(end)];
}

const CANONICAL_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function normalizePruneExpiry(expiresBefore) {
  if (typeof expiresBefore !== 'string' || !CANONICAL_UTC_TIMESTAMP.test(expiresBefore)) {
    throw new InvalidArgumentError(
      'expiresBefore must be a canonical UTC timestamp',
      'GitPlumbing.inspectPrunableObjects',
      { expiresBefore }
    );
  }
  const parsed = Date.parse(expiresBefore);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== expiresBefore) {
    throw new InvalidArgumentError(
      'expiresBefore must be a valid canonical UTC timestamp',
      'GitPlumbing.inspectPrunableObjects',
      { expiresBefore }
    );
  }
  return expiresBefore;
}

/**
 * Named exports for public API
 */
export {
  GitSha,
  GitRef,
  GitSignature,
  GitChangedFile,
  GitBlob,
  GitCommit,
  GitTree,
  GitTreeEntry,
  GitPersistenceService,
  GitCommandBuilder,
  ShellRunnerFactory,
  GitPlumbingError,
  GitObjectMissingError,
  GitProtocolError,
  InvalidArgumentError,
  UnsupportedCapabilityError,
  SessionTerminatedError,
  PlumbingErrorCode,
  isPlumbingError,
  CommandSession,
  GitCatFileSession,
  GitFastImportSession,
  GitMktreeSession,
  GitUpdateRefSession,
  GitMergeTreeSession,
  GitMergeResult,
  SESSION_ISOLATION,
  CommandRetryPolicy,
  GitRepositoryService,
  declareSignalHandler,
};

/**
 * GitPlumbing provides a low-level, robust interface for executing Git plumbing commands.
 * Adheres to Hexagonal Architecture by defining its dependencies via ports (CommandRunner).
 */
export default class GitPlumbing {
  /**
   * @param {Object} options
   * @param {import('./src/ports/CommandRunnerPort.js').CommandRunner} options.runner - The functional port for shell execution.
   * @param {import('./src/ports/CommandSessionRunnerPort.js').CommandSessionRunner} [options.sessionRunner] - Optional duplex process port.
   * @param {string} [options.cwd='.'] - The working directory for git operations.
   * @param {CommandSanitizer} [options.sanitizer] - Injected sanitizer.
   * @param {ExecutionOrchestrator} [options.orchestrator] - Injected orchestrator.
   */
  constructor({
    runner,
    sessionRunner,
    cwd = '.',
    sanitizer = new CommandSanitizer(),
    orchestrator = new ExecutionOrchestrator(),
  }) {
    if (typeof runner !== 'function') {
      throw new InvalidArgumentError(
        'A functional runner port is required for GitPlumbing',
        'GitPlumbing.constructor'
      );
    }

    /** @private */
    this.runner = runner;
    /** @private */
    this.sessionRunner = sessionRunner;
    /** @private */
    this.cwd = cwd;
    /** @private */
    this.sanitizer = sanitizer;
    /** @private */
    this.orchestrator = orchestrator;
    /** @private */
    this.checker = new GitBinaryChecker({ plumbing: this });
  }

  /**
   * This plumbing, or, when its `cwd` is relative, a copy on the absolute
   * directory that `cwd` names now. An operation that runs several gits that
   * must reach one repository (an object-format read and the write it guards)
   * runs them all on the copy, so a `process.chdir()` meanwhile cannot move
   * the later ones (review of git-stunts/plumbing#37). Where the process's
   * directory cannot be read, this plumbing is returned unchanged.
   * @private
   * @returns {GitPlumbing}
   */
  _pinnedWorkingDirectory() {
    if (isAbsolutePath(this.cwd)) {
      return this;
    }
    let base;
    try {
      base = globalThis.process?.cwd?.() ?? globalThis.Deno?.cwd?.();
    } catch {
      return this;
    }
    if (!isAbsolutePath(base)) {
      return this;
    }
    return new GitPlumbing({
      runner: this.runner,
      sessionRunner: this.sessionRunner,
      cwd: this.cwd === '.' ? base : `${base}/${this.cwd}`,
      sanitizer: this.sanitizer,
      orchestrator: this.orchestrator,
    });
  }

  /**
   * Orchestrates a full commit sequence from content to reference update.
   * Delegates to GitRepositoryService.
   * @param {Object} options
   * @returns {Promise<GitSha>} The resulting commit SHA.
   */
  async commit(options) {
    const repo = new GitRepositoryService({ plumbing: this });
    return repo.createCommitFromFiles(options);
  }

  /**
   * Factory method to create an instance with the default shell runner for the current environment.
   * @param {Object} [options]
   * @param {string} [options.cwd]
   * @param {string} [options.env] - Override environment detection.
   * @param {import('./src/ports/CommandRunnerPort.js').CommandRunner} [options.runner]
   * @param {import('./src/ports/CommandSessionRunnerPort.js').CommandSessionRunner} [options.sessionRunner]
   * @param {CommandSanitizer} [options.sanitizer]
   * @param {ExecutionOrchestrator} [options.orchestrator]
   * @returns {Promise<GitPlumbing>}
   */
  static async createDefault(options = {}) {
    const {
      cwd: requestedCwd,
      env: requestedEnv,
      runner: customRunner,
      sessionRunner: customSessionRunner,
      ...dependencies
    } = options;
    const env = requestedEnv || globalThis.process?.env?.GIT_PLUMBING_ENV;
    const cwd = requestedCwd ? await ShellRunnerFactory.validateCwd(requestedCwd) : '.';
    const ports = ShellRunnerFactory.createPorts({ env });
    return new GitPlumbing({
      ...dependencies,
      runner: customRunner ?? ports.runner,
      sessionRunner:
        customSessionRunner ?? (customRunner === undefined ? ports.sessionRunner : undefined),
      cwd,
    });
  }

  /**
   * Factory method to create a high-level GitRepositoryService.
   * @param {Object} [options]
   * @returns {Promise<GitRepositoryService>}
   */
  static async createRepository(options = {}) {
    const plumbing = await GitPlumbing.createDefault(options);
    return new GitRepositoryService({ plumbing });
  }

  /**
   * Verifies that the git binary is available and the CWD is a valid repository.
   * @throws {GitPlumbingError}
   */
  async verifyInstallation() {
    await this.checker.check();
    const isInside = await this.checker.isInsideWorkTree();
    if (!isInside) {
      throw new GitPlumbingError('Not inside a git work tree', 'GitPlumbing.verifyInstallation', {
        code: 'GIT_NOT_IN_WORK_TREE',
      });
    }
  }

  /**
   * Executes a git command asynchronously and buffers the result.
   * Includes retry logic for lock contention and telemetry (Trace ID, Latency).
   * @param {Object} options
   * @param {string[]} options.args - Array of git arguments.
   * @param {string|Uint8Array} [options.input] - Optional stdin input.
   * @param {number} [options.maxBytes=DEFAULT_MAX_BUFFER_SIZE] - Maximum buffer size.
   * @param {string} [options.traceId] - Correlation ID for the command.
   * @param {CommandRetryPolicy} [options.retryPolicy] - Strategy for retrying failed commands.
   * @param {number} [options.timeout=DEFAULT_COMMAND_TIMEOUT] - Deadline of each attempt's process in
   *   milliseconds. It is separate from `retryPolicy.totalTimeout`, which decides only whether
   *   another attempt may start.
   * @returns {Promise<string>} - The trimmed stdout.
   * @throws {InvalidArgumentError} - If `timeout` is not an integer from 1 to 2,147,483,647; no process starts.
   * @throws {GitPlumbingError} - If the command fails, times out or buffer is exceeded.
   */
  async execute({
    args,
    input,
    env,
    maxBytes = DEFAULT_MAX_BUFFER_SIZE,
    traceId = Math.random().toString(36).substring(7),
    retryPolicy = CommandRetryPolicy.default(),
    timeout = DEFAULT_COMMAND_TIMEOUT,
  }) {
    requireTimeout(timeout, 'GitPlumbing.execute');
    return this.orchestrator.orchestrate({
      execute: async () => {
        const stream = await this.executeStream({ args, input, env, timeout });
        return GitStream.collectCommand(stream, { maxBytes, asString: true });
      },
      retryPolicy,
      args,
      traceId,
    });
  }

  /**
   * Executes a git command asynchronously and returns a universal stream.
   * @param {Object} options
   * @param {string[]} options.args - Array of git arguments.
   * @param {string|Uint8Array} [options.input] - Optional stdin input.
   * @param {Object} [options.env] - Optional environment overrides.
   * @param {number} [options.timeout=DEFAULT_COMMAND_TIMEOUT] - Deadline of the process in milliseconds.
   * @returns {Promise<GitStream>} - The unified stdout stream wrapper.
   * @throws {InvalidArgumentError} - If `timeout` is not an integer from 1 to 2,147,483,647; no process starts.
   * @throws {GitPlumbingError} - If command setup fails.
   */
  async executeStream({ args, input, env, timeout = DEFAULT_COMMAND_TIMEOUT }) {
    requireTimeout(timeout, 'GitPlumbing.executeStream');
    this.sanitizer.sanitize(args);

    const options = RunnerOptionsSchema.parse({
      command: 'git',
      args,
      cwd: this.cwd,
      input,
      env,
      timeout,
    });

    try {
      const result = await this.runner(options);
      return new GitStream(result.stdoutStream, result.exitPromise);
    } catch (err) {
      if (isPlumbingError(err)) {
        throw err;
      }
      throw new GitPlumbingError(err.message, 'GitPlumbing.executeStream', {
        args,
        code: null,
        originalError: err,
      });
    }
  }

  /**
   * Opens a long-lived Git process with writable stdin and streaming stdout.
   * Sessions have no implicit timeout; their owner must close or terminate them.
   * @param {Object} options
   * @param {string[]} options.args - Array of Git arguments.
   * @param {Object} [options.env] - Optional environment overrides.
   * @param {number} [options.maxStderrBytes] - Maximum retained stderr bytes.
   * @param {number} [options.timeout] - Optional session lifetime in milliseconds.
   * @returns {Promise<CommandSession>}
   */
  async openSession({ args, env, maxStderrBytes, timeout }) {
    return await this._openSession({ args, env, maxStderrBytes, timeout });
  }

  /**
   * Opens a session, optionally isolated. Only plumbing's own typed sessions
   * pass `isolation`; `openSession()` cannot.
   * @private
   */
  async _openSession({ args, env, maxStderrBytes, timeout, isolation }) {
    this.sanitizer.sanitize(args);
    if (typeof this.sessionRunner !== 'function') {
      throw new UnsupportedCapabilityError('duplex command sessions', 'GitPlumbing.openSession');
    }
    try {
      const options = SessionRunnerOptionsSchema.parse({
        command: 'git',
        args,
        cwd: this.cwd,
        env,
        maxStderrBytes,
        timeout,
        isolation,
      });
      return new CommandSession(await this.sessionRunner(options));
    } catch (error) {
      if (isPlumbingError(error)) {
        throw error;
      }
      throw new GitPlumbingError(error.message, 'GitPlumbing.openSession', {
        args,
        originalError: error,
      });
    }
  }

  /**
   * Opens a typed `git cat-file --batch-command` reader.
   * @param {Object} [options]
   * @param {boolean} [options.buffered=true]
   * @param {Object} [options.env]
   * @param {number} [options.maxStderrBytes]
   * @param {number} [options.timeout]
   * @returns {Promise<GitCatFileSession>}
   */
  async openCatFileSession({ buffered = true, env, maxStderrBytes, timeout } = {}) {
    const session = await this.openSession({
      args: ['cat-file', '--batch-command', ...(buffered ? ['--buffer'] : [])],
      env,
      maxStderrBytes,
      timeout,
    });
    return new GitCatFileSession(session, { buffered });
  }

  /**
   * Opens a typed `git mktree --batch -z` writer.
   * @param {Object} [options]
   * @param {Object} [options.env]
   * @param {number} [options.maxStderrBytes]
   * @param {number} [options.timeout]
   * @returns {Promise<GitMktreeSession>}
   */
  async openMktreeSession({ env, maxStderrBytes, timeout } = {}) {
    const session = await this.openSession({
      args: ['mktree', '--batch', '-z'],
      env,
      maxStderrBytes,
      timeout,
    });
    return new GitMktreeSession(session);
  }

  /**
   * Opens a typed `git fast-import` blob writer.
   * @param {Object} [options]
   * @param {Object} [options.env]
   * @param {number} [options.maxStderrBytes]
   * @param {number} [options.timeout]
   * @returns {Promise<GitFastImportSession>}
   */
  async openFastImportSession({ env, maxStderrBytes, timeout } = {}) {
    const session = await this.openSession({
      args: ['fast-import', '--quiet', '--done'],
      env,
      maxStderrBytes,
      timeout,
    });
    return new GitFastImportSession(session);
  }

  /**
   * Opens a typed `git update-ref --stdin` transaction writer.
   * @param {Object} [options]
   * @param {Object} [options.env]
   * @param {number} [options.maxStderrBytes]
   * @param {number} [options.timeout]
   * @returns {Promise<GitUpdateRefSession>}
   */
  async openUpdateRefSession({ env, maxStderrBytes, timeout } = {}) {
    const session = await this.openSession({
      args: ['update-ref', '--stdin'],
      env,
      maxStderrBytes,
      timeout,
    });
    return new GitUpdateRefSession(session);
  }

  /**
   * Opens a typed, batched `git merge-tree --write-tree --stdin` session.
   * @param {Object} options
   * @param {GitSha|string} options.attributesFrom - Commit whose committed .gitattributes apply.
   * @param {boolean} [options.allowUnrelatedHistories=false]
   * @param {number} [options.maxStderrBytes]
   * @param {number} [options.timeout] - Deadline of each mergeMany() call's git process.
   * @returns {Promise<GitMergeTreeSession>}
   */
  async openMergeTreeSession({
    attributesFrom,
    allowUnrelatedHistories = false,
    maxStderrBytes,
    timeout,
  } = {}) {
    const operation = 'GitPlumbing.openMergeTreeSession';
    const source = commitId(attributesFrom, 'attributesFrom', operation);
    if (typeof allowUnrelatedHistories !== 'boolean') {
      throw new InvalidArgumentError('allowUnrelatedHistories must be a boolean', operation, {
        allowUnrelatedHistories,
      });
    }
    this._requireIsolatedSessions(operation);

    await this._requireGitVersion(MERGE_TREE_MIN_GIT, 'merge-tree sessions', operation);
    const [objectDirectory, objectFormat, shallow] = combinedAnswer(
      await this.execute({
        args: [
          'rev-parse',
          '--path-format=absolute',
          '--git-path',
          'objects',
          '--show-object-format',
          '--is-shallow-repository',
        ],
      }),
      3
    );
    GitObjectFormat.requireKnown(objectFormat, 'merge-tree sessions', operation);
    GitObjectFormat.remember(this, objectFormat);
    GitObjectFormat.require([['attributesFrom', source]], objectFormat, operation);
    // The private git directory has no `shallow` file and no remotes: git
    // would read a shallow or partial clone's objects as if they were complete.
    if (shallow === 'true') {
      throw new UnsupportedCapabilityError('merge-tree sessions in shallow clones', operation, {
        shallow: true,
      });
    }
    if (await this._isPartialClone()) {
      throw new UnsupportedCapabilityError('merge-tree sessions in partial clones', operation, {
        partialClone: true,
      });
    }

    const args = [
      `--attr-source=${source}`,
      'merge-tree',
      '--write-tree',
      '--stdin',
      '-z',
      '--name-only',
      '--no-messages',
      ...(allowUnrelatedHistories ? ['--allow-unrelated-histories'] : []),
    ];
    this.sanitizer.sanitize(args);
    const directory = await IsolatedGitDirectory.create({ objectFormat });
    return new GitMergeTreeSession({
      open: async () =>
        await this._openSession({
          args,
          maxStderrBytes,
          timeout,
          isolation: { gitDir: directory.path, objectDirectory },
        }),
      release: async () => await directory.dispose(),
      objectFormat,
    });
  }

  /**
   * Refuses a git older than `minimum`, read from `git --version`.
   * @param {[number, number]} minimum - Major and minor version.
   * @param {string} capability
   * @param {string} operation
   * @private
   */
  async _requireGitVersion([major, minor], capability, operation) {
    const reported = await this.execute({ args: ['--version'] });
    const match = /^git version (\d+)\.(\d+)/u.exec(reported);
    const version = match ? [Number(match[1]), Number(match[2])] : null;
    if (version === null || version[0] < major || (version[0] === major && version[1] < minor)) {
      throw new UnsupportedCapabilityError(`${capability} (git ${major}.${minor} or later)`, operation, {
        gitVersion: reported,
      });
    }
  }

  /**
   * Whether the repository is a partial clone: `extensions.partialClone` is set
   * or a remote is a promisor, as git's own `repo_has_promisor_remote()` reads it.
   * @returns {Promise<boolean>}
   * @private
   */
  async _isPartialClone() {
    const extension = await this.executeWithStatus({ args: ['config', '--get', 'extensions.partialClone'] });
    if (extension.status === 0 && extension.stdout !== '') {
      return true;
    }
    const promisors = await this.executeWithStatus({
      args: ['config', '--type=bool', '--get-regexp', '^remote\\..*\\.promisor$'],
    });
    return (
      promisors.status === 0 &&
      promisors.stdout.split('\n').some((line) => line.trim().endsWith(' true'))
    );
  }

  /**
   * Streams the loose unreachable objects Git would prune before a cutoff.
   * The command is unconditionally dry-run and never mutates repository state.
   *
   * @param {Object} options
   * @param {string} options.expiresBefore - Canonical UTC timestamp.
   * @returns {Promise<GitStream>}
   */
  async inspectPrunableObjects({ expiresBefore } = {}) {
    const expiry = normalizePruneExpiry(expiresBefore);
    return await this.executeStream({
      args: ['prune', '--dry-run', '--verbose', '--no-progress', `--expire=${expiry}`],
    });
  }

  /**
   * Lists the files changed between two commits: each file's status, modes,
   * object ids and line counts, from one isolated
   * `git --attr-source=<attributesFrom> diff-tree -r -z --raw --numstat`.
   *
   * The answer depends only on the two commits and the committed attributes
   * of `attributesFrom`: git runs with no global or system configuration, no
   * system attributes, a plumbing-owned git directory in place of the
   * repository's (so its configuration, `info/attributes` and working tree are
   * not read), `core.attributesFile` and `core.bigFileThreshold` pinned, and
   * `-l0`, so no rename limit applies.
   *
   * @param {Object} options
   * @param {GitSha|string} options.base
   * @param {GitSha|string} options.head
   * @param {boolean} [options.renames=true] - `-M -l0`, or `--no-renames`.
   * @param {GitSha|string} [options.attributesFrom=head] - Commit whose committed .gitattributes apply.
   * @param {number} [options.maxBytes=DEFAULT_MAX_BUFFER_SIZE] - Bytes of git output retained.
   * @param {number} [options.timeout=DEFAULT_COMMAND_TIMEOUT] - Deadline of git's process in
   *   milliseconds, an integer from 1 to 2,147,483,647.
   * @returns {Promise<GitChangedFile[]>}
   */
  async changedFiles({
    base,
    head,
    renames = true,
    attributesFrom,
    maxBytes = DEFAULT_MAX_BUFFER_SIZE,
    timeout = DEFAULT_COMMAND_TIMEOUT,
  } = {}) {
    const from = commitArgument('base', base);
    const to = commitArgument('head', head);
    const attributes = attributesFrom === undefined ? to : commitArgument('attributesFrom', attributesFrom);
    const commits = [
      ['base', from],
      ['head', to],
      ...(attributesFrom === undefined ? [] : [['attributesFrom', attributes]]),
    ];
    GitObjectFormat.require(commits, null, CHANGED_FILES);
    if (typeof renames !== 'boolean') {
      throw new InvalidArgumentError('renames must be a boolean', CHANGED_FILES, { renames });
    }
    requirePositiveInteger('maxBytes', maxBytes, CHANGED_FILES);
    requireTimeout(timeout, CHANGED_FILES);
    this._requireIsolatedSessions(CHANGED_FILES);
    await this._requireGitVersion(CHANGED_FILES_MIN_GIT, 'changedFiles', CHANGED_FILES);
    const [objectDirectory, objectFormat] = combinedAnswer(
      await this.execute({
        args: ['rev-parse', '--path-format=absolute', '--git-path', 'objects', '--show-object-format'],
      }),
      2
    );
    GitObjectFormat.requireKnown(objectFormat, 'changedFiles', CHANGED_FILES);
    GitObjectFormat.remember(this, objectFormat);
    GitObjectFormat.require(commits, objectFormat, CHANGED_FILES);
    // git ignores an --attr-source that names no object, and would mark
    // binaries by no attributes at all.
    await this._requireObject(attributes, CHANGED_FILES);

    const args = [
      `--attr-source=${attributes}`,
      'diff-tree',
      '-r',
      '-z',
      '--raw',
      '--numstat',
      '--no-abbrev',
      ...(renames ? ['-M', '-l0'] : ['--no-renames']),
      from.toString(),
      to.toString(),
    ];
    const directory = await IsolatedGitDirectory.create({ objectFormat });
    let output;
    let result;
    try {
      const session = await this._openSession({
        args,
        timeout,
        isolation: { gitDir: directory.path, objectDirectory },
      });
      await session.closeInput().catch(() => {});
      try {
        ({ stdout: output, result } = await GitStream.collectCommand(session.stdout, { maxBytes }));
      } catch (error) {
        session.terminate();
        await session.finished.catch(() => {});
        if (!/^Buffer limit exceeded/u.test(error?.message ?? '')) {
          throw error;
        }
        throw new GitPlumbingError('git diff-tree output exceeds maxBytes', CHANGED_FILES, {
          code: 'OUTPUT_LIMIT_EXCEEDED',
          args,
          maxBytes,
          originalError: error,
        });
      }
    } finally {
      await directory.dispose();
    }
    await this._diffTreeOutcome(result, args, [from, to]);
    return GitDiffTreeDecoder.decode(output);
  }

  /**
   * Refuses a session runner that cannot isolate a session from user
   * configuration: one that ignored the isolation would answer from the
   * user's configuration and attributes and say nothing.
   * @param {string} operation
   * @private
   */
  _requireIsolatedSessions(operation) {
    if (typeof this.sessionRunner !== 'function') {
      throw new UnsupportedCapabilityError('duplex command sessions', operation);
    }
    const capabilities = this.sessionRunner.capabilities;
    if (!Array.isArray(capabilities) || !capabilities.includes(SESSION_ISOLATION)) {
      throw new UnsupportedCapabilityError('isolated sessions', operation);
    }
  }

  /**
   * Refuses an object the repository does not hold.
   * @param {GitSha} oid
   * @param {string} operation
   * @private
   */
  async _requireObject(oid, operation) {
    const { status } = await this.executeWithStatus({ args: ['cat-file', '-e', oid.toString()] });
    if (status !== 0) {
      throw new GitObjectMissingError(oid.toString(), operation);
    }
  }

  /**
   * Turns a diff-tree completion into its failure, if it is one. git's stderr
   * is never dropped: a successful run that wrote any is a failure too.
   * @param {Object} result
   * @param {string[]} args
   * @param {GitSha[]} commits
   * @private
   */
  async _diffTreeOutcome(result, args, commits) {
    const stderr = result.stderr ?? '';
    if (result.timedOut) {
      throw new GitPlumbingError('git diff-tree timed out', CHANGED_FILES, {
        code: 'COMMAND_TIMED_OUT',
        args,
        stderr,
        timedOut: true,
      });
    }
    if (result.code !== 0) {
      const named = /(?:bad object|unable to read(?: tree \()?) ?([0-9a-f]{64}|[0-9a-f]{40})/u.exec(stderr)?.[1];
      for (const oid of named ? [named] : commits.map(String)) {
        const { status } = await this.executeWithStatus({ args: ['cat-file', '-e', oid] });
        if (status !== 0) {
          throw new GitObjectMissingError(oid, CHANGED_FILES, { args, stderr, exitCode: result.code });
        }
      }
      throw new GitPlumbingError(`git diff-tree failed: ${stderr.trim() || CommandEnding.ofSession(result).describe()}`, CHANGED_FILES, {
        code: 'GIT_DIFF_TREE_FAILED',
        args,
        stderr,
        exitCode: result.code,
        signal: result.signal ?? null,
      });
    }
    if (/rename detection was skipped|diff\.renameLimit/u.test(stderr)) {
      throw new GitPlumbingError('git skipped rename detection', CHANGED_FILES, {
        code: 'RENAME_DETECTION_SKIPPED',
        args,
        stderr,
      });
    }
    if (stderr !== '') {
      throw new GitPlumbingError(`git diff-tree warned: ${stderr.trim()}`, CHANGED_FILES, {
        code: 'GIT_STDERR_WARNING',
        args,
        stderr,
      });
    }
  }

  /**
   * Executes a git command and returns both stdout and exit status without throwing on non-zero exit.
   * A command that a deadline or a signal ended, or that did not start, has no status of its own,
   * so it rejects as execute() does.
   * @param {Object} options
   * @param {string[]} options.args - Array of git arguments.
   * @param {number} [options.maxBytes] - Maximum buffer size.
   * @returns {Promise<{stdout: string, status: number, latency: number}>}
   * @throws {GitPlumbingError} - If the command times out (`details.timedOut`), a signal ends it
   *   (`details.signal`), it does not start (`details.originalError`), or its output passes `maxBytes`.
   */
  async executeWithStatus({ args, maxBytes }) {
    const startTime = performance.now();
    let stdout;
    let result;
    try {
      const stream = await this.executeStream({ args });
      ({ stdout, result } = await GitStream.collectCommand(stream, { maxBytes, asString: true }));
    } catch (err) {
      throw new GitPlumbingError(err.message, 'GitPlumbing.executeWithStatus', {
        args,
        code: null,
        originalError: err,
        latency: performance.now() - startTime,
      });
    }

    const latency = performance.now() - startTime;
    const ending = new CommandEnding(result);
    if (ending.code === null) {
      throw new GitErrorClassifier().classify({
        code: null,
        stderr: result.stderr,
        timedOut: ending.timedOut,
        signal: ending.signal,
        error: ending.error,
        args,
        stdout,
        latency,
        operation: 'GitPlumbing.executeWithStatus',
      });
    }
    return { stdout: stdout.trim(), status: ending.code, latency };
  }

  /**
   * Returns the SHA-1 empty tree, whatever the repository's object format.
   * In a SHA-256 repository use `GitSha.emptyTree('sha256')`; `GitSha.emptyTree(format)`
   * names the empty tree of either format (git-stunts/plumbing#34).
   * @returns {string}
   */
  get emptyTree() {
    return GitSha.EMPTY_TREE_VALUE;
  }
}
