/**
 * @fileoverview GitErrorClassifier - Domain service for categorizing Git errors
 */

import CommandEnding from '../value-objects/CommandEnding.js';
import GitPlumbingError from '../errors/GitPlumbingError.js';
import GitRepositoryLockedError from '../errors/GitRepositoryLockedError.js';
import isPlumbingError from '../errors/isPlumbingError.js';
import PlumbingErrorCode from '../errors/PlumbingErrorCode.js';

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

    // 2. Check for lock contention (Exit code 128 indicates state/lock issues)
    // Use regex for more robust detection of lock files (index.lock or other .lock files)
    const lockRegex = /\w+\.lock/;
    const isLocked = code === 128 && (lockRegex.test(stderr) || stderr.includes('lock'));

    if (isLocked) {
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