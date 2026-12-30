/**
 * @fileoverview ExecutionOrchestrator - Domain service for command execution lifecycle
 */

import GitErrorClassifier from './GitErrorClassifier.js';
import GitPlumbingError from '../errors/GitPlumbingError.js';
import isPlumbingError from '../errors/isPlumbingError.js';

/**
 * ExecutionOrchestrator manages the retry and failure detection logic for Git commands.
 * Implements a "Total Operation Timeout" to prevent infinite retry loops.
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

      // 1. Check for total operation timeout before starting attempt
      this._checkTotalTimeout(operationStartTime, retryPolicy.totalTimeout, args, traceId);

      try {
        const { stdout, result } = await execute();
        const latency = performance.now() - startTime;

        // 2. Check for total operation timeout after execute() completes
        this._checkTotalTimeout(operationStartTime, retryPolicy.totalTimeout, args, traceId);

        // A command stopped at its deadline did not finish, so its output is
        // a prefix, whatever exit code the runner reports with it.
        const timedOut = result.timedOut === true;

        if (timedOut || result.code !== 0) {
          const error = this.classifier.classify({
            code: result.code,
            stderr: result.stderr,
            timedOut,
            signal: result.signal ?? null,
            args,
            stdout,
            traceId,
            latency,
            operation: 'ExecutionOrchestrator.orchestrate'
          });

          if (this.classifier.isRetryable(error) && attempt < retryPolicy.maxAttempts) {
            const backoff = retryPolicy.getDelay(attempt);
            
            // Re-check if we have time for backoff + next attempt
            if (retryPolicy.totalTimeout && (performance.now() - operationStartTime + backoff) > retryPolicy.totalTimeout) {
              throw error; // Not enough time left for backoff
            }

            await new Promise(resolve => setTimeout(resolve, backoff));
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
   * Helper to verify if total operation timeout has been exceeded.
   * @private
   */
  _checkTotalTimeout(startTime, totalTimeout, args, traceId) {
    if (!totalTimeout) {return;}
    
    const elapsedTotal = performance.now() - startTime;
    if (elapsedTotal > totalTimeout) {
      throw new GitPlumbingError(
        `Total operation timeout exceeded after ${Math.round(elapsedTotal)}ms`, 
        'ExecutionOrchestrator.orchestrate',
        { args, traceId, elapsedTotal, totalTimeout }
      );
    }
  }
}