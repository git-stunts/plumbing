/**
 * @fileoverview CommandEnding value object - how the process of a command ended
 */

/**
 * How the process of a command ended. `code` is a number only when the process
 * itself exited with it. A process that a deadline or a signal ended, or that
 * did not start, gave no exit code: `code` is `null`, whatever number a runner
 * reports. Several git commands use exit code 1 for "no", so an invented number
 * reads as an answer of git (git-stunts/plumbing#115).
 */
export default class CommandEnding {
  /**
   * @param {Object} completion - What a runner reports for a finished command.
   * @param {number|null} [completion.code]
   * @param {string|null} [completion.signal] - The signal the process died of.
   * @param {boolean} [completion.timedOut] - Only `true` is a deadline.
   * @param {Error|null} [completion.error] - Why no exit was observed, such as a failed start.
   */
  constructor({ code, signal, timedOut, error }) {
    /** @type {boolean} */
    this.timedOut = timedOut === true;
    /** @type {string|null} */
    this.signal = signal || null;
    /** @type {Error|null} */
    this.error = error ?? null;
    const exited = !this.timedOut && this.signal === null && this.error === null;
    /** @type {number|null} */
    this.code = exited && Number.isInteger(code) ? code : null;
    Object.freeze(this);
  }

  /**
   * The ending of a session. A session can report an input `error` beside the
   * exit code of a process that did exit; that error does not hide the code.
   * @param {Object} completion - What a session runner reports.
   * @returns {CommandEnding}
   */
  static ofSession({ code, signal, timedOut, error }) {
    return new CommandEnding({ code, signal, timedOut, error: Number.isInteger(code) ? null : error });
  }

  /**
   * Whether the process exited with 0.
   * @returns {boolean}
   */
  get succeeded() {
    return this.code === 0;
  }

  /**
   * The ending as the predicate of a message, such as `was killed by SIGKILL`.
   * @returns {string}
   */
  describe() {
    if (this.timedOut) {
      return `timed out${this.signal === null ? '' : ` (${this.signal})`}`;
    }
    if (this.signal !== null) {
      return `was killed by ${this.signal}`;
    }
    if (this.error !== null) {
      return `gave no exit code: ${this.error.message ?? this.error}`;
    }
    return this.code === null ? 'gave no exit code' : `exited ${this.code}`;
  }
}
