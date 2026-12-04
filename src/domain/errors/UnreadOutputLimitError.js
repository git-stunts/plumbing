import GitPlumbingError from './GitPlumbingError.js';
import PlumbingErrorCode from './PlumbingErrorCode.js';
import PlumbingErrorClassCode from './PlumbingErrorClassCode.js';

/**
 * Raised on a command's output stream when more output arrived while nobody
 * was reading it than the runner keeps for a later reader. The rest of the
 * output is discarded so the command can still finish.
 */
export default class UnreadOutputLimitError extends GitPlumbingError {
  static [PlumbingErrorClassCode] = PlumbingErrorCode.UNREAD_OUTPUT_LIMIT_EXCEEDED;

  /**
   * @param {number} maxUnreadBytes
   * @param {string} operation
   * @param {Object} [details]
   */
  constructor(maxUnreadBytes, operation, details = {}) {
    super(
      `Command output exceeded ${maxUnreadBytes} unread bytes before anyone read it`,
      operation,
      { ...details, code: PlumbingErrorCode.UNREAD_OUTPUT_LIMIT_EXCEEDED, maxUnreadBytes }
    );
    this.name = 'UnreadOutputLimitError';
  }
}
