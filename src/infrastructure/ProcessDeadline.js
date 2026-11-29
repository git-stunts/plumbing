/**
 * @fileoverview Settles one child process under one deadline
 */

/**
 * A child process is complete when it has exited and every output pipe it was
 * given has ended. Exit alone is not completion: a helper the child started can
 * outlive it and hold a pipe open, and a caller reading that pipe would wait on
 * the helper rather than the deadline.
 *
 * At the deadline the owner's `onDeadline` stops the whole process group, the
 * pipes are ended, and the result waits only for the leader's exit, which a
 * `SIGKILL` makes certain. A pipe held by any process, even one that left the
 * group, never holds the caller past the deadline.
 */
export default class ProcessDeadline {
  /**
   * @param {Object} options
   * @param {Promise<{code: number|null, signal: string|null, error?: Error}>} options.exited
   *   The leader's exit. It must resolve, never reject.
   * @param {Array<{drained: Promise<void>, stop: function(): void}>} options.outputs
   * @param {number} [options.timeout] - Milliseconds; absent or zero means no deadline.
   * @param {function(): void} options.onDeadline - Stops the process group.
   * @returns {Promise<{code: number|null, signal: string|null, error?: Error, timedOut: boolean}>}
   */
  static async settle({ exited, outputs, timeout, onDeadline }) {
    const completion = Promise.all([exited, ...outputs.map((output) => output.drained)]).then(
      ([status]) => status
    );
    if (typeof timeout !== 'number' || timeout <= 0) {
      return { ...(await completion), timedOut: false };
    }

    let timeoutId;
    const deadline = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(null), timeout);
    });
    const status = await Promise.race([completion, deadline]);
    clearTimeout(timeoutId);
    if (status !== null) {
      return { ...status, timedOut: false };
    }

    onDeadline();
    for (const output of outputs) {
      output.stop();
    }
    return { ...(await exited), timedOut: true };
  }
}
