/**
 * @fileoverview ExecutionOrchestrator - Domain service for command execution lifecycle
 */

import CommandEnding from '../value-objects/CommandEnding.js';
import GitErrorClassifier from './GitErrorClassifier.js';
import GitPlumbingError from '../errors/GitPlumbingError.js';
import isPlumbingError from '../errors/isPlumbingError.js';

/**
 * ExecutionOrchestrator manages the retry and failure detection logic for Git commands.
 * The policy's `totalTimeout` is a retry budget: it decides only whether another
 * attempt may start. An attempt that ended keeps its outcome, however late it
 * ended (git-stunts/plumbing#104).
 */
export default class ExecutionOrchestrator {
  /**
   * @param {Object} [options]
   * @param {GitErrorClassifier} [options.classifier]
   */
  constructor({ classifier = new GitErrorClassifier() } = {}) {
    /** @private */
    this.classifier = classifier;
  }

  /**
   * Orchestrates the execution of a command with retry and lock detection.
   * @param {Object} options
   * @param {Function} options.execute - Async function that performs a single execution attempt.
   * @param {import('../value-objects/CommandRetryPolicy.js').default} options.retryPolicy
   * @param {string[]} options.args
   * @param {string} options.traceId
   * @returns {Promise<string>}
   */
  async orchestrate({ execute, retryPolicy, args, traceId }) {
    const operationStartTime = performance.now();
    let attempt = 0;

    while (attempt < retryPolicy.maxAttempts) {
      const startTime = performance.now();
      attempt++;

      try {
        const { stdout, result } = await execute();
        const latency = performance.now() - startTime;

        // A command that a deadline or a signal ended did not finish, so its
        // output is a prefix, whatever exit code the runner reports with it.
        const ending = new CommandEnding(result);

        if (!ending.succeeded) {
          const error = this.classifier.classify({
            code: ending.code,
            stderr: result.stderr,
            timedOut: ending.timedOut,
            signal: ending.signal,
            error: ending.error,
            args,
            stdout,
            traceId,
            latency,
            operation: 'ExecutionOrchestrator.orchestrate'
          });

          if (this.classifier.isRetryable(error) && attempt < retryPolicy.maxAttempts) {
            const backoff = retryPolicy.getDelay(attempt);

            if (this._reachesCutoff(operationStartTime, retryPolicy.totalTimeout, backoff)) {
              throw error; // The backoff alone would use up the budget
            }

            await new Promise(resolve => setTimeout(resolve, backoff));

            // The timer can wake later than asked
            if (this._reachesCutoff(operationStartTime, retryPolicy.totalTimeout)) {
              throw error;
            }
            continue;
          }

          throw error;
        }

        return stdout.trim();
      } catch (err) {
        // Rethrow plumbing errors from any copy of plumbing, wrap others
        if (isPlumbingError(err)) {
          throw err;
        }
        throw new GitPlumbingError(err.message, 'ExecutionOrchestrator.orchestrate', { 
          args, 
          traceId, 
          originalError: err 
        });
      }
    }

    throw new GitPlumbingError('All retry attempts exhausted', 'ExecutionOrchestrator.orchestrate', {
      args,
      traceId,
      attempt,
      retryPolicy
    });
  }

  /**
   * Whether an attempt that starts after `delay` would start at or beyond the
   * end of the retry budget. A `totalTimeout` of 0 disables the budget.
   * @private
   */
  _reachesCutoff(startTime, totalTimeout, delay = 0) {
    if (!totalTimeout) {return false;}
    return performance.now() - startTime + delay >= totalTimeout;
  }
}
