import GitPlumbingError from '../../domain/errors/GitPlumbingError.js';
import GitProtocolError from '../../domain/errors/GitProtocolError.js';
import InvalidArgumentError from '../../domain/errors/InvalidArgumentError.js';
import SessionTerminatedError from '../../domain/errors/SessionTerminatedError.js';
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
 * Typed, batched client for `git --attr-source=<commit> merge-tree
 * --write-tree --stdin -z --name-only --no-messages`.
 *
 * Each `mergeMany()` call runs one git process for its whole batch: it writes
 * every request, `<ours> SP <theirs> LF`, closes git's input, and reads the
 * answers while it writes. git before 2.49 holds its answers until its input
 * closes (git commit 344a107b55, "merge-tree --stdin: flush stdout to avoid
 * deadlock"), so a process kept open across calls would deadlock there.
 *
 * Each answer is `<status> NUL <tree> NUL`, one `<path> NUL` per conflicted
 * path, and an empty field (`NUL`): status `1` is clean and `0` conflicted.
 * git cannot answer some merges at all (unrelated histories, a missing
 * commit): it stops, and the call fails.
 *
 * A failure is named by whoever caused it. git stopping on its own is
 * `MERGE_UNRELATED_HISTORIES` or `MERGE_TREE_FAILED`; a deadline is
 * `SESSION_TIMED_OUT`; `terminate()` is `SESSION_TERMINATED`, for the running
 * call and every queued one. A failure plumbing raised itself (an answer budget,
 * a malformed answer) stays that failure, whatever git wrote to stderr.
 */
export default class GitMergeTreeSession {
  /**
   * @param {Object} options
   * @param {function(): Promise<import('../CommandSession.js').default>} options.open
   *   Starts one isolated merge-tree process.
   * @param {function(): Promise<void>} [options.release] - Runs once, when the session closes.
   * @param {'sha1'|'sha256'|null} [options.objectFormat=null] - The repository's object
   *   format; when given, a pair of the other format is refused before git runs.
   */
  constructor({ open, release = async () => {}, objectFormat = null }) {
    this._objectFormat = objectFormat;
    this._open = open;
    this._release = release;
    this._closed = false;
    this._terminated = false;
    this._closePromise = null;
    this._tail = Promise.resolve();
    this._current = null;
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
   * Merges a bounded batch of commit pairs through one git process, in order.
   * @param {Array<{ours: GitSha|string, theirs: GitSha|string}>} pairs
   * @param {Object} [options]
   * @param {number} [options.maxBytes=DEFAULT_MAX_BUFFER_SIZE] - Bytes of answers retained.
   * @returns {Promise<ReadonlyArray<GitMergeResult>>}
   */
  async mergeMany(pairs, { maxBytes = DEFAULT_MAX_BUFFER_SIZE } = {}) {
    const batch = buildBatch(pairs, this._objectFormat);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new InvalidArgumentError('maxBytes must be a positive safe integer', OPERATION, {
        maxBytes,
      });
    }
    if (batch.count === 0) {
      return Object.freeze([]);
    }
    return await this._serialize(async () => {
      const session = await this._open();
      if (this._terminated) {
        // terminate() ran while git was starting.
        session.terminate();
        await session.finished.catch(() => {});
        throw new SessionTerminatedError(OPERATION, { index: 0 });
      }
      this._current = session;
      const reader = new ByteReader(session.stdout);
      try {
        return await this._exchange(session, reader, batch, maxBytes);
      } finally {
        this._current = null;
        await reader.close();
      }
    });
  }

  /**
   * Waits for a running call, then releases the session. Repeated calls are harmless.
   * @returns {Promise<void>}
   */
  async close() {
    this._closed = true;
    this._closePromise ??= (async () => {
      try {
        await this._tail;
      } finally {
        await this._release();
      }
    })();
    return await this._closePromise;
  }

  /**
   * Abandons the session: stops a running call's git process, rejects it and
   * every queued call with `SessionTerminatedError`, then releases the session.
   * @returns {Promise<void>}
   */
  async terminate() {
    this._closed = true;
    this._terminated = true;
    this._current?.terminate();
    await this.close();
  }

  /** @private */
  async _exchange(session, reader, batch, maxBytes) {
    // Read while writing: answers can fill git's output pipe before git has
    // read all of its input.
    const writing = (async () => {
      await session.write(batch.input);
      await session.closeInput();
    })().then(
      () => null,
      (error) => error
    );
    const budget = { remaining: maxBytes };
    const results = [];
    try {
      for (let index = 0; index < batch.count; index += 1) {
        results.push(await this._readAnswer(reader, budget));
      }
    } catch (error) {
      // Stop git first: a write git is no longer reading would never settle.
      session.terminate();
      const result = await session.finished;
      await writing;
      throw this._failure(error, result, results.length);
    }
    const writeError = await writing;
    const result = await session.finished;
    if (writeError !== null || result.code !== 0) {
      throw this._failure(
        writeError ?? new GitProtocolError(`git merge-tree exited ${result.code}`, OPERATION, { result }),
        result,
        results.length,
        true
      );
    }
    return Object.freeze(results);
  }

  /**
   * Names a failed call by its cause.
   * @param {Error} error - What the call saw.
   * @param {Object} result - git's completion.
   * @param {number} answered - Answers read before the failure.
   * @param {boolean} [gitEnded=false] - Whether every answer was read before git failed.
   * @returns {Error}
   * @private
   */
  _failure(error, result, answered, gitEnded = false) {
    if (this._terminated) {
      return new SessionTerminatedError(OPERATION, { index: answered });
    }
    if (result.timedOut) {
      return new GitPlumbingError('git merge-tree was stopped at its deadline', OPERATION, {
        index: answered,
        exitCode: result.code,
        stderr: result.stderr,
        code: 'SESSION_TIMED_OUT',
      });
    }
    // git stopped answering, or failed after answering: its exit says why.
    // Anything else is plumbing's own failure, and stays that failure.
    if (gitEnded || stoppedAnswering(error)) {
      return explain(result, answered, OPERATION) ?? error;
    }
    return error;
  }

  /** @private */
  async _readAnswer(reader, budget) {
    const status = DECODER.decode(await this._readField(reader, budget));
    const tree = DECODER.decode(await this._readField(reader, budget));
    if (status !== CLEAN && status !== CONFLICTED) {
      throw new GitProtocolError(`Malformed merge-tree answer: ${JSON.stringify(status)}`, OPERATION, {
        status,
        tree,
      });
    }
    const pathBytes = [];
    for (
      let field = await this._readField(reader, budget);
      field.length > 0;
      field = await this._readField(reader, budget)
    ) {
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
  async _readField(reader, budget) {
    const field = await reader.readUntil(NUL, MAX_FIELD_BYTES);
    budget.remaining -= field.length + 1;
    if (budget.remaining < 0) {
      throw new GitPlumbingError('merge-tree answers exceed maxBytes', OPERATION, {
        code: 'OUTPUT_LIMIT_EXCEEDED',
      });
    }
    return field;
  }

  /** @private */
  async _serialize(operation) {
    if (this._closed) {
      throw new GitProtocolError('merge-tree session is closed', OPERATION);
    }
    const current = this._tail.then(() => {
      // A call queued before terminate() never starts git.
      if (this._terminated) {
        throw new SessionTerminatedError(OPERATION, { index: 0 });
      }
      return operation();
    });
    this._tail = current.catch(() => {});
    return await current;
  }
}

/**
 * Whether git closed its output before answering every merge.
 * @param {unknown} error
 * @returns {boolean}
 */
function stoppedAnswering(error) {
  return error instanceof GitProtocolError && error.details?.reason === 'end-of-output';
}

/**
 * Turns git's own failing exit into a typed failure, or `null` when git
 * exited 0.
 */
function explain(result, answered, operation) {
  const details = { index: answered, exitCode: result.code, signal: result.signal ?? null, stderr: result.stderr };
  if (result.code === UNSUPPORTED_EXIT_CODE && UNSUPPORTED.test(result.stderr)) {
    return new UnsupportedCapabilityError(CAPABILITY, operation, { stderr: result.stderr });
  }
  if (UNRELATED.test(result.stderr)) {
    return new GitPlumbingError('git refused to merge unrelated histories', operation, {
      ...details,
      code: 'MERGE_UNRELATED_HISTORIES',
    });
  }
  if (result.code === 0 && !result.signal) {
    return null;
  }
  const reason = result.stderr.trim() || (result.signal ? `killed by ${result.signal}` : `exit ${result.code}`);
  return new GitPlumbingError(`git merge-tree failed: ${reason}`, operation, {
    ...details,
    code: 'MERGE_TREE_FAILED',
  });
}

/**
 * Validates every pair before any byte reaches git.
 * @returns {{input: string, count: number}}
 */
function buildBatch(pairs, objectFormat) {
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
    requireObjectFormat(
      [
        [`pairs[${index}].ours`, ours],
        [`pairs[${index}].theirs`, theirs],
      ],
      objectFormat,
      OPERATION
    );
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

/**
 * Refuses ids that are not all of one object format, and, when the
 * repository's format is known, ids of the other format, before git sees any
 * of them: git would report such an id as a bad object, not a mismatch.
 * @param {Array<[string, GitSha|string]>} named - Each id with its argument's name.
 * @param {'sha1'|'sha256'|null} objectFormat - The repository's, or `null` before it is read.
 * @param {string} operation
 */
export function requireObjectFormat(named, objectFormat, operation) {
  if (named.length === 0) {
    return;
  }
  const [firstName, firstId] = named[0];
  const expected = objectFormat ?? GitSha.from(`${firstId}`).format;
  for (const [name, id] of named) {
    const format = GitSha.from(`${id}`).format;
    if (format !== expected) {
      const reason =
        objectFormat === null
          ? `${name} is a ${format} object id and ${firstName} a ${expected} one`
          : `${name} is a ${format} object id, but the repository uses ${expected}`;
      throw new InvalidArgumentError(reason, operation, { [name]: `${id}`, format, expected });
    }
  }
}
