/**
 * @fileoverview GitErrorClassifier - Domain service for categorizing Git errors
 */

import CommandEnding from '../value-objects/CommandEnding.js';
import GitPlumbingError from '../errors/GitPlumbingError.js';
import GitRepositoryLockedError from '../errors/GitRepositoryLockedError.js';
import isPlumbingError from '../errors/isPlumbingError.js';
import PlumbingErrorCode from '../errors/PlumbingErrorCode.js';

/**
 * What git prints before its message about a lock. A name of a path or a ref
 * never comes before it, so a name that contains the message does not match
 * (git-stunts/plumbing#112).
 */
const BEFORE_LOCK = String.raw`^(?:fatal|error): (?:update_ref failed for ref '[^ :]+': |\w+: )?`;

/** Another process holds a lock: git found the lock file. */
const HELD_LOCK = new RegExp(String.raw`${BEFORE_LOCK}(?:cannot lock ref '[^ :]+': )?Unable to create '.+\.lock': File exists\.?$`, 'u');
const HELD_CONFIG = /^error: could not lock config file .+: File exists$/u;

/** A refused ref includes a lost compare-and-swap, but not a file creation error. */
const REFUSED_LOCK = new RegExp(String.raw`${BEFORE_LOCK}cannot lock ref(?:erences$| '[^ :]+'(?:$|: ))`, 'u');

/** In another locale, look for the lock file, an empty line and git's advice. */
const LOCK_PATH = /['«‘](?:[A-Za-z]:)?\/.*\.lock['»’]./u;

/**
 * Whether git says that it could not take a lock. Exit code 128 also covers a
 * ref that git refused to lock; other codes count only for a lock file.
 * @param {number|null} code
 * @param {string} stderr
 * @returns {boolean}
 */
function isLockFailure(code, stderr) {
  if (code === null) {
    return false;
  }
  // Git prints path names verbatim, including newlines. Only the first
  // diagnostic after any warnings starts a message, even if a path itself
  // contains a complete second "fatal:" line.
  const diagnostic = stderr.replace(/^(?:warning: [^\n]*\n)+/u, '');
  const [line, separator, advice] = diagnostic.split(/\r?\n/u, 3);
  if (HELD_LOCK.test(line) || HELD_CONFIG.test(line)) {
    return true;
  }
  if (/^(?:fatal|error): path /u.test(line) || line.includes('Unable to create ')) {
    return false;
  }
  return (code === 128 && REFUSED_LOCK.test(line)) ||
    (separator === '' && Boolean(advice) && LOCK_PATH.test(line));
}

/**
 * Classifies Git errors based on exit codes and stderr patterns.
 */
export default class GitErrorClassifier {
  /**
   * @param {Object} [options]
   * @param {Array<{test: function(number|null, string, string|null): boolean, create: function(Object): Error}>} [options.customRules=[]]
   *   `test` receives the exit code, stderr and the signal. The code is `null` when the process gave none.
   */
  constructor({ customRules = [] } = {}) {
    /** @private */
    this.customRules = customRules;
  }

  /**
   * Classifies a Git command failure.
   * @param {Object} options
   * @param {number|null} options.code - Reported in `details` only when the process itself exited with it.
   * @param {string} options.stderr
   * @param {boolean} [options.timedOut=false] - Whether the runner stopped the command at its deadline.
   * @param {string|null} [options.signal=null] - The signal the command died of, if any.
   * @param {Error|null} [options.error=null] - Why no exit was observed, such as a failed start.
   * @param {string[]} options.args
   * @param {string} [options.stdout]
   * @param {string} options.traceId
   * @param {number} options.latency
   * @param {string} options.operation
   * @returns {GitPlumbingError}
   */
  classify({ code: reportedCode, stderr, timedOut = false, signal: reportedSignal = null, error = null, args, stdout, traceId, latency, operation }) {
    const ending = new CommandEnding({ code: reportedCode, signal: reportedSignal, timedOut, error });
    const { code, signal } = ending;
    const cause = ending.error === null ? {} : { originalError: ending.error };

    // 0. A command stopped at its deadline failed because of the deadline,
    // whatever its exit code and stderr; it is not retried.
    if (ending.timedOut) {
      return new GitPlumbingError(`Git command ${ending.describe()}`, operation, {
        args, stderr, stdout, code, signal, timedOut: true, traceId, latency, ...cause
      });
    }

    // 1. Check custom rules first
    for (const rule of this.customRules) {
      if (rule.test(code, stderr, signal)) {
        return rule.create({ code, signal, stderr, args, stdout, traceId, latency, operation });
      }
    }

    // 2. Check for lock contention, which another attempt can clear.
    if (isLockFailure(code, stderr)) {
      return new GitRepositoryLockedError(`Git command failed: repository is locked`, operation, {
        args,
        stderr,
        code,
        traceId,
        latency
      });
    }

    const failure = code === null ? ending.describe() : `failed with code ${code}`;
    return new GitPlumbingError(`Git command ${failure}`, operation, {
      args,
      stderr,
      stdout,
      code,
      signal,
      traceId,
      latency,
      ...cause
    });
  }

  /**
   * Checks if an error is retryable (e.g., lock contention).
   * @param {Error} err
   * @returns {boolean}
   */
  isRetryable(err) {
    // By class within this copy, by code across copies.
    return err instanceof GitRepositoryLockedError
      || isPlumbingError(err, PlumbingErrorCode.GIT_REPOSITORY_LOCKED);
  }
}