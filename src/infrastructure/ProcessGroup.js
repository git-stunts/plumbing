/**
 * @fileoverview The process group a command leads, and the signals sent to it
 */

import LiveResourceRegistry from './LiveResourceRegistry.js';

/**
 * Whether a signal failed only because nothing was left to receive it.
 * @param {unknown} error
 * @returns {boolean}
 */
function nothingLeft(error) {
  return (
    error?.code === 'ESRCH' ||
    error?.name === 'NotFound' ||
    /ESRCH|No such process/u.test(String(error?.message ?? ''))
  );
}

/**
 * A child process that leads a new process group, so a signal can reach the
 * child and every helper it started (git-stunts/plumbing#29).
 *
 * - The group is held in the LiveResourceRegistry while the command runs, so a
 *   SIGINT, SIGTERM or SIGHUP to the parent, or the parent's exit, still stops
 *   it: being its own group, a terminal's Ctrl-C no longer reaches it directly.
 * - After `SIGKILL` reached the group, or after the command has completed, no
 *   further signal is sent to the group id. Once the leader has been reaped the
 *   id can belong to an unrelated group.
 * - A group signal that is refused (Deno with a scoped `--allow-run`, or an
 *   operating-system permission error) falls back to the leader alone and is
 *   kept as `signalError`, which the completion reports as `groupSignalError`.
 * - Without process groups (Windows) only the leader is signalled.
 */
export default class ProcessGroup {
  /**
   * @param {Object} options
   * @param {number|undefined} options.pid - The leader's pid, if it started.
   * @param {boolean} options.grouped - Whether the leader leads its own group.
   * @param {function(number, string): void} options.signalProcess - `kill(pid, signal)`;
   *   a negative pid names a group.
   * @param {function(string): void} options.signalLeader - Signals the leader alone.
   * @param {LiveResourceRegistry} [options.registry=LiveResourceRegistry.shared()]
   */
  constructor({ pid, grouped, signalProcess, signalLeader, registry = LiveResourceRegistry.shared() }) {
    this._pid = pid;
    this._grouped = grouped && Number.isInteger(pid) && pid > 0;
    this._signalProcess = signalProcess;
    this._signalLeader = signalLeader;
    this._done = false;
    /** The error that refused a signal to the group, if one did. */
    this.signalError = undefined;
    this._unregister = this._grouped
      ? registry.add({ release: (reason) => this.signal(reason === 'exit' ? 'SIGTERM' : reason) })
      : () => {};
  }

  /**
   * Signals the group, or the leader alone where there is no group.
   * After `SIGKILL` or completion this does nothing.
   * @param {string} signal
   */
  signal(signal) {
    if (this._done) {
      return;
    }
    if (signal === 'SIGKILL') {
      this._finish();
    }
    if (this._grouped) {
      try {
        this._signalProcess(-this._pid, signal);
        return;
      } catch (error) {
        if (!nothingLeft(error)) {
          this.signalError ??= error;
        }
      }
    }
    try {
      this._signalLeader(signal);
    } catch {
      // The leader has already exited.
    }
  }

  /**
   * Marks the command complete; the group id is never signalled again.
   */
  complete() {
    this._finish();
  }

  /** @private */
  _finish() {
    this._done = true;
    this._unregister();
  }
}
