import GitPlumbingError from './GitPlumbingError.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';
import PlumbingErrorClassCode from './PlumbingErrorClassCode.js';

/**
 * Raised when Git reports that a requested object does not exist.
 */
export default class GitObjectMissingError extends GitPlumbingError {
  static [PlumbingErrorClassCode] = PlumbingErrorCode.GIT_OBJECT_MISSING;

  /**
   * @param {string} objectName
   * @param {string} operation
   * @param {Object} [details]
   */
  constructor(objectName, operation, details = {}) {
    super(`Git object is missing: ${objectName}`, operation, {
      ...details,
      code: PlumbingErrorCode.GIT_OBJECT_MISSING,
      objectName,
    });
    this.name = 'GitObjectMissingError';
  }
}
