/**
 * @fileoverview Custom error types for Git plumbing operations
 */

import PlumbingErrorBrand from './PlumbingErrorBrand.js';
import PlumbingErrorClassCode from './PlumbingErrorClassCode.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';

/**
 * Base error for Git operations. Every instance carries the stable `code` of
 * its class and the plumbing error brand; recognise one with
 * `isPlumbingError(err, code)`, which also recognises errors raised by other
 * copies of plumbing from 4.0.0 on, where `instanceof` fails.
 */
export default class GitPlumbingError extends Error {
  static [PlumbingErrorClassCode] = PlumbingErrorCode.GIT_PLUMBING_ERROR;

  /**
   * @param {string} message
   * @param {string} operation
   * @param {Object|null} [details={}]
   */
  constructor(message, operation, details = {}) {
    super(message);
    this.name = 'GitPlumbingError';
    // A consumer subclass that defines `code` on its prototype (a getter or a
    // value) keeps it; otherwise the error takes its class's code.
    if (!('code' in this)) {
      /** @type {string} The stable code of this error's class; see `PlumbingErrorCode`. */
      this.code = new.target[PlumbingErrorClassCode] ?? PlumbingErrorCode.GIT_PLUMBING_ERROR;
    }
    this.operation = operation;
    this.details = details;
    // Symbol-keyed, so JSON and string-keyed copies never carry it, and
    // non-writable, so it cannot be overwritten or removed.
    Object.defineProperty(this, PlumbingErrorBrand, { value: true });
  }
}
