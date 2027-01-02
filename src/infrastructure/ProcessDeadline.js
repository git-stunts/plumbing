/**
 * @fileoverview Settles one child process under one deadline
 */

import OutputEnding from './OutputEnding.js';

/**
 * A child process is complete when it has exited and every output pipe it was
 * given has ended. Exit alone is not completion: a helper the child started can
 * outlive it and hold a pipe open, and a caller reading that pipe would wait on
 * the helper rather than the deadline.
 *
 * Every output's `drained` settles only after the last byte of that pipe has
 * reached its view, so stderr collected from the view is complete when the
 * result resolves, even when it arrives after the leader's exit
 * (git-stunts/plumbing#9).
 *
 * At the deadline the owner's `onDeadline` stops the whole process group, the
 * pipes are released, and the result waits for the leader's exit, which a
 * `SIGKILL` makes certain, and for each released pipe to close. A pipe held by
 * any process, even one that left the group, never holds the caller past the
 * deadline, because releasing it closes our end. The result still reports
 * the timeout.
 */
export default class ProcessDeadline {
  /**
   * @param {Object} options
   * @param {Promise<{code: number|null, signal: string|null, error?: Error}>} options.exited
   *   The leader's exit. It must resolve, never reject.
   * @param {string[]} options.args
   * @param {{drained: Promise<void>, fail: function(Error): void}} options.stdout
   * @param {{drained: Promise<void>, stop: function(): void}} options.stderr
   * @param {number} [options.timeout] - Milliseconds; absent or zero means no deadline.
   * @param {function(): void} options.onDeadline - Stops the process group.
   * @returns {Promise<{code: number|null, signal: string|null, error?: Error, timedOut: boolean}>}
   */
  static async settle({ exited, args, stdout, stderr, timeout, onDeadline }) {
    const completion = Promise.all([exited, stdout.drained, stderr.drained]).then(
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
    // An unfinished stdout is a prefix, but the stderr seen so far is
    // still useful diagnostic text. Preserve a pipe that already ended.
    stdout.fail(OutputEnding.deadline(args));
    stderr.stop();
    // Stopping releases each pipe, so it closes however long a helper holds
    // its other end; waiting for that close is bounded, and leaves no pipe
    // still closing when the timeout is reported (git-stunts/plumbing#9).
    const [killed] = await Promise.all([exited, stdout.drained, stderr.drained]);
    return { ...killed, timedOut: true };
  }
}
