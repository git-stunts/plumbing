/**
 * @fileoverview Custom error for validation failures
 */

import GitPlumbingError from './GitPlumbingError.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';
import PlumbingErrorClassCode from './PlumbingErrorClassCode.js';

/**
 * Error thrown when validation fails
 */
export default class ValidationError extends GitPlumbingError {
  static [PlumbingErrorClassCode] = PlumbingErrorCode.VALIDATION_ERROR;

  /**
   * @param {string} message
   * @param {string} operation
   * @param {Object} [details={}]
   */
  constructor(message, operation, details = {}) {
    super(message, operation, details);
    this.name = 'ValidationError';
  }
}
