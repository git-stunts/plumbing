/**
 * @fileoverview Custom error types for Git plumbing operations
 */

import GitPlumbingError from './GitPlumbingError.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';
import PlumbingErrorClassCode from './PlumbingErrorClassCode.js';

/**
 * Error thrown when Git object type validation fails
 */
export default class InvalidGitObjectTypeError extends GitPlumbingError {
  static [PlumbingErrorClassCode] = PlumbingErrorCode.INVALID_GIT_OBJECT_TYPE;

  constructor(type, operation) {
    super(`Invalid Git object type: ${type}`, operation, { type });
    this.name = 'InvalidGitObjectTypeError';
  }
}