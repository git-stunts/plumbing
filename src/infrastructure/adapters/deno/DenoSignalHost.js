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
  onSignal(signal, handler) {
    Deno.addSignalListener(signal, handler);
  }

  offSignal(signal, handler) {
    Deno.removeSignalListener(signal, handler);
  }

  onExit(handler) {
    globalThis.addEventListener('unload', handler);
  }

  offExit(handler) {
    globalThis.removeEventListener('unload', handler);
  }

  /**
   * Deno does not say whether anyone else listens, so the signal is raised
   * again; an application's own listener then sees it a second time.
   */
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
      Deno.kill(Deno.pid, signal);
    } catch {
      Deno.exit(128 + (SIGNAL_NUMBERS[signal] ?? 0));
    }
  }
}
