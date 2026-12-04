/**
 * @fileoverview Custom error for invalid arguments
 */

import GitPlumbingError from './GitPlumbingError.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';
import PlumbingErrorClassCode from './PlumbingErrorClassCode.js';

/**
 * Error thrown when an argument passed to a function is invalid
 */
export default class InvalidArgumentError extends GitPlumbingError {
  static [PlumbingErrorClassCode] = PlumbingErrorCode.INVALID_ARGUMENT;

  /**
   * @param {string} message
   * @param {string} operation
   * @param {Object} [details={}]
   */
  constructor(message, operation, details = {}) {
    super(message, operation, details);
    this.name = 'InvalidArgumentError';
  }
}
