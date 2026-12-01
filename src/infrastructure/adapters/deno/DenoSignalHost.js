/**
 * @fileoverview Signal and exit hooks of a Deno process
 */

/**
 * Signal numbers on Linux and macOS, for the exit status of a re-raised signal
 * that Deno is not permitted to send.
 */
const SIGNAL_NUMBERS = Object.freeze({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 });

/**
 * `Deno.addSignalListener` and the `unload` event, for LiveResourceRegistry.
 */
export default class DenoSignalHost {
  /**
   * @param {typeof Deno} [deno=globalThis.Deno]
   * @param {EventTarget} [scope=globalThis] - Where the `unload` event fires.
   */
  constructor(deno = globalThis.Deno, scope = globalThis) {
    this._deno = deno;
    this._scope = scope;
  }

  onSignal(signal, handler) {
    this._deno.addSignalListener(signal, handler);
  }

  offSignal(signal, handler) {
    this._deno.removeSignalListener(signal, handler);
  }

  onExit(handler) {
    this._scope.addEventListener('unload', handler);
  }

  offExit(handler) {
    this._scope.removeEventListener('unload', handler);
  }

  /**
   * Deno has no way to count signal listeners, so this cannot tell whether the
   * application handles the signal itself (git-stunts/plumbing#35).
   */
  othersListen() {
    return false;
  }

  /**
   * Raises the signal on the current process. `Deno.kill` needs unscoped
   * `--allow-run`; without it the process exits with the status the signal
   * would have given it.
   */
  raise(signal) {
    try {
      this._deno.kill(this._deno.pid, signal);
    } catch {
      this._deno.exit(128 + (SIGNAL_NUMBERS[signal] ?? 0));
    }
  }
}
