/**
 * @fileoverview Custom error types for Git plumbing operations
 */

import PlumbingErrorBrand from './PlumbingErrorBrand.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';

/**
 * Base error for Git operations. Every instance carries a stable `code` and
 * the plumbing error brand; recognise one with `isPlumbingError(err, code)`,
 * which works across installed copies of plumbing where `instanceof` does not.
 */
export default class GitPlumbingError extends Error {
  /**
   * @param {string} message
   * @param {string} operation
   * @param {Object|null} [details={}]
   */
  constructor(message, operation, details = {}) {
    super(message);
    this.name = 'GitPlumbingError';
    /** @type {string} The stable code of this error's class; see `PlumbingErrorCode`. */
    this.code = PlumbingErrorCode.GIT_PLUMBING_ERROR;
    this.operation = operation;
    this.details = details;
    // Symbol-keyed, so JSON and string-keyed copies never carry it, and
    // non-writable, so it cannot be overwritten or removed.
    Object.defineProperty(this, PlumbingErrorBrand, { value: true });
  }
}
