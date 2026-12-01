/**
 * @fileoverview Custom error types for Git plumbing operations
 */

import GitPlumbingError from './GitPlumbingError.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';

/**
 * Error thrown when Git object type validation fails
 */
export default class InvalidGitObjectTypeError extends GitPlumbingError {
  constructor(type, operation) {
    super(`Invalid Git object type: ${type}`, operation, { type });
    this.name = 'InvalidGitObjectTypeError';
    this.code = PlumbingErrorCode.INVALID_GIT_OBJECT_TYPE;
  }
}