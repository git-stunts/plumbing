import GitPlumbingError from '../../domain/errors/GitPlumbingError.js';
import GitProtocolError from '../../domain/errors/GitProtocolError.js';
import InvalidArgumentError from '../../domain/errors/InvalidArgumentError.js';
import UnsupportedCapabilityError from '../../domain/errors/UnsupportedCapabilityError.js';
import GitSha from '../../domain/value-objects/GitSha.js';
import GitMergeResult from '../../domain/value-objects/GitMergeResult.js';
import { DEFAULT_MAX_BUFFER_SIZE } from '../../ports/RunnerOptionsSchema.js';
import ByteReader from '../ByteReader.js';

const DECODER = new TextDecoder();
const NUL = 0x00;
/** The most merges one `mergeMany()` call sends. */
export const MAX_BATCH_MERGES = 4096;
/** The longest single field (a path) read from git. */
const MAX_FIELD_BYTES = 64 * 1024;
const CLEAN = '1';
const CONFLICTED = '0';
const UNSUPPORTED_EXIT_CODE = 129;
const UNSUPPORTED = /unknown option|unknown switch|usage: git/iu;
const UNRELATED = /refusing to merge unrelated histories/iu;
const CAPABILITY = 'git merge-tree --write-tree --stdin with --attr-source';
const OPERATION = 'GitMergeTreeSession.mergeMany';

/**
 * Typed client for one `git --attr-source=<commit> merge-tree --write-tree
 * --stdin -z --name-only --no-messages` process.
 *
 * Each request is one line, `<ours> SP <theirs> LF`. Each answer is
 * `<status> NUL <tree> NUL` followed by one `<path> NUL` per conflicted path
 * and an empty field (`NUL`): status `1` is clean and `0` conflicted.
 * git cannot answer some merges at all (unrelated histories, a missing
 * commit): it stops, and the session with it.
 */
export default class GitMergeTreeSession {
  /**
   * @param {import('../CommandSession.js').default} session
   * @param {Object} [options]
   * @param {function(): Promise<void>} [options.release] - Runs once the process has finished.
   */
  constructor(session, { release = async () => {} } = {}) {
    this._session = session;
    this._reader = new ByteReader(session.stdout);
    this._closed = false;
    this._closePromise = null;
    this._tail = Promise.resolve();
    this._failure = null;
    this._released = session.finished.then(
      async () => await release(),
      async () => await release()
    );
  }

  /**
   * Merges one pair of commits.
   * @param {{ours: GitSha|string, theirs: GitSha|string}} pair
   * @returns {Promise<GitMergeResult>}
   */
  async merge(pair) {
    const [result] = await this.mergeMany([pair]);
    return result;
  }

  /**
   * Merges a bounded batch of commit pairs through the one process, in order.
   * @param {Array<{ours: GitSha|string, theirs: GitSha|string}>} pairs
   * @param {Object} [options]
   * @param {number} [options.maxBytes=DEFAULT_MAX_BUFFER_SIZE] - Bytes of answers retained.
   * @returns {Promise<ReadonlyArray<GitMergeResult>>}
   */
  async mergeMany(pairs, { maxBytes = DEFAULT_MAX_BUFFER_SIZE } = {}) {
    const batch = buildBatch(pairs);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new InvalidArgumentError('maxBytes must be a positive safe integer', OPERATION, {
        maxBytes,
      });
    }
    if (batch.count === 0) {
      return Object.freeze([]);
    }
    return await this._serialize(async () => {
      // Read while writing: a large batch fills git's output pipe before git
      // has read all of its input.
      const writing = this._session.write(batch.input).then(
        () => null,
        (error) => error
      );
      const budget = { remaining: maxBytes };
      const results = [];
      try {
        for (let index = 0; index < batch.count; index += 1) {
          results.push(await this._readAnswer(budget));
        }
      } catch (error) {
        // Stop git first: a write git is no longer reading would never settle.
        const failure = await this._fail(error, results.length);
        await writing;
        throw failure;
      }
      const writeError = await writing;
      if (writeError !== null) {
        throw await this._fail(writeError, results.length);
      }
      return Object.freeze(results);
    });
  }

  /**
   * Closes input and verifies orderly process completion.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closePromise !== null) {
      return await this._closePromise;
    }
    this._closed = true;
    this._closePromise = (async () => {
      try {
        await this._tail;
        if (this._failure !== null) {
          return;
        }
        await this._session.closeInput();
        const result = await this._session.finished;
        if (result.code !== 0) {
          throw explain(result, null, 'GitMergeTreeSession.close');
        }
      } finally {
        await this._reader.close();
        await this._released;
      }
    })();
    return await this._closePromise;
  }

  /**
   * Terminates the process without attempting protocol completion.
   * @returns {Promise<void>}
   */
  async terminate() {
    this._closed = true;
    this._session.terminate();
    try {
      await this._session.finished;
    } finally {
      await this._reader.close();
      await this._released;
    }
  }

  /** @private */
  async _readAnswer(budget) {
    const status = DECODER.decode(await this._readField(budget));
    const tree = DECODER.decode(await this._readField(budget));
    if (status !== CLEAN && status !== CONFLICTED) {
      throw new GitProtocolError(`Malformed merge-tree answer: ${JSON.stringify(status)}`, OPERATION, {
        status,
        tree,
      });
    }
    const pathBytes = [];
    for (let field = await this._readField(budget); field.length > 0; field = await this._readField(budget)) {
      pathBytes.push(field);
    }
    try {
      if (status === CLEAN) {
        if (pathBytes.length > 0) {
          throw new Error('A clean merge names no conflicted path');
        }
        return GitMergeResult.clean(tree);
      }
      return GitMergeResult.conflicted(tree, pathBytes);
    } catch (error) {
      throw new GitProtocolError(`Malformed merge-tree answer: ${error.message}`, OPERATION, {
        status,
        tree,
      });
    }
  }

  /** @private */
  async _readField(budget) {
    const field = await this._reader.readUntil(NUL, MAX_FIELD_BYTES);
    budget.remaining -= field.length + 1;
    if (budget.remaining < 0) {
      throw new GitPlumbingError('merge-tree answers exceed maxBytes', OPERATION, {
        code: 'OUTPUT_LIMIT_EXCEEDED',
      });
    }
    return field;
  }

  /**
   * Stops the process, then explains the failure from how git finished.
   * The session cannot continue: git stops on the merges it cannot answer.
   * @private
   */
  async _fail(error, answered) {
    this._closed = true;
    this._session.terminate();
    const result = await this._session.finished;
    this._failure = explain(result, answered, OPERATION) ?? error;
    return this._failure;
  }

  /** @private */
  async _serialize(operation) {
    if (this._closed) {
      throw this._failure ?? new GitProtocolError('merge-tree session is closed', OPERATION);
    }
    const current = this._tail.then(operation);
    this._tail = current.catch(() => {});
    return await current;
  }
}

/**
 * Turns git's own exit into a typed failure, or `null` when git did not
 * stop on its own (plumbing stopped it after a protocol failure).
 */
function explain(result, answered, operation) {
  const details = { code: undefined, index: answered, exitCode: result.code, stderr: result.stderr };
  if (result.timedOut) {
    return new GitPlumbingError('merge-tree session stopped at its deadline', operation, {
      ...details,
      code: 'SESSION_TIMED_OUT',
    });
  }
  if (result.code === UNSUPPORTED_EXIT_CODE && UNSUPPORTED.test(result.stderr)) {
    return new UnsupportedCapabilityError(CAPABILITY, operation, { stderr: result.stderr });
  }
  if (UNRELATED.test(result.stderr)) {
    return new GitPlumbingError('git refused to merge unrelated histories', operation, {
      ...details,
      code: 'MERGE_UNRELATED_HISTORIES',
    });
  }
  if (result.terminated && result.stderr.trim() === '') {
    return null;
  }
  return new GitPlumbingError(`git merge-tree failed: ${result.stderr.trim()}`, operation, {
    ...details,
    code: 'MERGE_TREE_FAILED',
  });
}

/**
 * Validates every pair before any byte reaches git.
 * @returns {{input: string, count: number}}
 */
function buildBatch(pairs) {
  if (!Array.isArray(pairs)) {
    throw new InvalidArgumentError('pairs must be an array', OPERATION);
  }
  if (pairs.length > MAX_BATCH_MERGES) {
    throw new InvalidArgumentError(
      `A merge-tree batch may contain at most ${MAX_BATCH_MERGES} merges`,
      OPERATION,
      { count: pairs.length, maxMerges: MAX_BATCH_MERGES }
    );
  }
  const lines = pairs.map((pair, index) => {
    const ours = commitId(pair?.ours, `pairs[${index}].ours`, OPERATION);
    const theirs = commitId(pair?.theirs, `pairs[${index}].theirs`, OPERATION);
    return `${ours} ${theirs}\n`;
  });
  return { input: lines.join(''), count: lines.length };
}

/**
 * Accepts a GitSha or a string that is one.
 * @param {unknown} value
 * @param {string} name
 * @param {string} operation
 * @returns {string}
 */
export function commitId(value, name, operation) {
  if (value instanceof GitSha) {
    return value.toString();
  }
  if (typeof value === 'string') {
    try {
      return GitSha.from(value).toString();
    } catch {
      // Reported below with the argument's name.
    }
  }
  throw new InvalidArgumentError(`${name} must be a commit id (GitSha)`, operation, { [name]: value });
}
