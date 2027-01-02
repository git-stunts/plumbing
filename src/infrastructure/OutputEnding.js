/**
 * @fileoverview OutputEnding - the one rule for how a command's stdout ends
 */

import GitPlumbingError from '../domain/errors/GitPlumbingError.js';
import isPlumbingError from '../domain/errors/isPlumbingError.js';
import CommandEnding from '../domain/value-objects/CommandEnding.js';

const OPERATION = 'GitStream.read';
const CLOSED_EARLY = 'OUTPUT_CLOSED_EARLY';

/**
 * A stdout stream ends without an error in two cases only: the process closed
 * its pipe, or the owner stopped on purpose (it left the loop, destroyed or
 * cancelled the stream, or terminated the session). In each other case the
 * output is a prefix, and the stream fails with one of these errors, on Node,
 * Bun and Deno (git-stunts/plumbing#93, git-stunts/plumbing#97).
 *
 * How the process itself ended is not in the stream: a process that a signal
 * killed closes its pipe too. `finished` says that.
 */
export default class OutputEnding {
  /**
   * The command was stopped at its deadline. This is the timeout error of
   * `execute()`; the signal is known only when `finished` resolves.
   * @param {string[]} args
   * @returns {GitPlumbingError}
   */
  static deadline(args) {
    const ending = new CommandEnding({ timedOut: true });
    return new GitPlumbingError(`Git command ${ending.describe()}`, OPERATION, {
      args,
      code: ending.code,
      timedOut: true,
    });
  }

  /**
   * The stream closed before its end, and nobody stopped it on purpose.
   * @param {Error} [cause]
   * @returns {GitPlumbingError}
   */
  static closedEarly(cause) {
    return new GitPlumbingError('Git command output closed before its end', OPERATION, {
      code: CLOSED_EARLY,
      ...(cause === undefined ? {} : { originalError: cause }),
    });
  }

  /**
   * Whether a read failed at the command deadline, from any copy of plumbing.
   * @param {unknown} error
   * @returns {boolean}
   */
  static isDeadline(error) {
    return isPlumbingError(error) && error.operation === OPERATION && error.details?.timedOut === true;
  }
}
