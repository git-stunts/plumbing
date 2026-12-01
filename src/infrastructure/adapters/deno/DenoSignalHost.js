/**
 * @fileoverview Signal and exit hooks of a Deno process
 */

/**
 * Signal numbers on Linux and macOS, for the exit status of a re-raised signal
 * that Deno is not permitted to send.
 */
const SIGNAL_NUMBERS = Object.freeze({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 });

/**
 * Where the tracker lives on a Deno namespace. A registered symbol, so every
 * copy of plumbing loaded in one process shares one tracker.
 */
const TRACKER = Symbol.for('@git-stunts/plumbing/deno-signal-listeners');

/**
 * Deno has no way to count signal listeners (git-stunts/plumbing#35), so this
 * wraps `addSignalListener` and `removeSignalListener` on the namespace, once,
 * and records the listeners the application adds through them.
 *
 * Each application listener is called through a wrapper that marks its signal
 * as delivered until the current turn ends. Deno calls a signal's listeners
 * synchronously, in the order they were added, so plumbing's listener still
 * sees a listener that ran before it and removed itself, as `once()` would.
 *
 * Plumbing's own listeners go through the original functions and are never
 * recorded. Listeners added before plumbing was loaded cannot be seen.
 *
 * @param {typeof Deno} deno
 * @returns {{add: Function, remove: Function, handles: function(string): boolean}}
 */
export function trackSignalListeners(deno) {
  if (deno[TRACKER]) {
    return deno[TRACKER];
  }
  const add = deno.addSignalListener;
  const remove = deno.removeSignalListener;
  /** signal -> Map(application listener -> the wrapper Deno holds) */
  const listeners = new Map();
  const delivered = new Set();

  const wrap = (signal, listener) => (...args) => {
    if (!delivered.has(signal)) {
      delivered.add(signal);
      queueMicrotask(() => delivered.delete(signal));
    }
    return listener(...args);
  };

  const tracker = Object.freeze({
    add: (signal, handler) => add.call(deno, signal, handler),
    remove: (signal, handler) => remove.call(deno, signal, handler),
    handles: (signal) => delivered.has(signal) || (listeners.get(signal)?.size ?? 0) > 0,
  });

  deno.addSignalListener = function addSignalListener(signal, listener) {
    if (typeof listener !== 'function') {
      // Deno's own validation reports it.
      return add.call(deno, signal, listener);
    }
    if (!listeners.has(signal)) {
      listeners.set(signal, new Map());
    }
    const own = listeners.get(signal);
    const wrapper = own.get(listener) ?? wrap(signal, listener);
    add.call(deno, signal, wrapper);
    own.set(listener, wrapper);
    return undefined;
  };

  deno.removeSignalListener = function removeSignalListener(signal, listener) {
    const own = listeners.get(signal);
    const wrapper = own?.get(listener);
    if (!wrapper) {
      return remove.call(deno, signal, listener);
    }
    own.delete(listener);
    return remove.call(deno, signal, wrapper);
  };

  Object.defineProperty(deno, TRACKER, { value: tracker });
  return tracker;
}

// Before the application's own module body runs, so listeners it adds at
// startup are seen.
if (typeof globalThis.Deno?.addSignalListener === 'function') {
  trackSignalListeners(globalThis.Deno);
}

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
    this._listeners = trackSignalListeners(deno);
  }

  onSignal(signal, handler) {
    this._listeners.add(signal, handler);
  }

  offSignal(signal, handler) {
    this._listeners.remove(signal, handler);
  }

  onExit(handler) {
    this._scope.addEventListener('unload', handler);
  }

  offExit(handler) {
    this._scope.removeEventListener('unload', handler);
  }

  /**
   * Whether the application has a signal listener of its own, added through
   * `Deno.addSignalListener` after plumbing was loaded, or had one that ran
   * for this delivery.
   */
  othersListen(signal) {
    return this._listeners.handles(signal);
  }

  /**
   * Raises the signal on the current process. `Deno.kill` needs unscoped
   * `--allow-run`; without it the process exits with the status the signal
   * would have given it. The registry raises a signal only when the
   * application has no listener of its own, so an application that handles
   * the signal is never exited here.
   */
  raise(signal) {
    try {
      this._deno.kill(this._deno.pid, signal);
    } catch {
      this._deno.exit(128 + (SIGNAL_NUMBERS[signal] ?? 0));
    }
  }
}
