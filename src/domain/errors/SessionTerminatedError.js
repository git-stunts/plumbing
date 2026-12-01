import GitPlumbingError from './GitPlumbingError.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';

/**
 * Raised by a call that a session's `terminate()` abandoned: the call that was
 * running and every call still queued behind it.
 */
export default class SessionTerminatedError extends GitPlumbingError {
  /**
   * @param {string} operation
   * @param {Object} [details]
   */
  constructor(operation, details = {}) {
    super('The session was terminated', operation, { ...details, code: PlumbingErrorCode.SESSION_TERMINATED });
    this.name = 'SessionTerminatedError';
    this.code = PlumbingErrorCode.SESSION_TERMINATED;
  }
}
