/**
 * @fileoverview Signal and exit hooks of a Deno process
 */

import {
  SIGNAL_REGISTRY_VERSION,
  WRAPS,
  isPlumbingListener,
  markPlumbingListener,
  sharedSignalRegistry,
} from '../../SignalOwnership.js';

/**
 * Signal numbers on Linux and macOS, for the exit status of a re-raised signal
 * that Deno is not permitted to send.
 */
const SIGNAL_NUMBERS = Object.freeze({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 });

/** How many wrappers deep plumbing looks for its own; a guard against cycles. */
const MAX_WRAPPERS = 32;

/**
 * Whether `current` is `target` or calls through to it by way of functions
 * that each name the function they wrap (`WRAPS`).
 */
function reaches(current, target) {
  let fn = current;
  for (let depth = 0; typeof fn === 'function' && depth < MAX_WRAPPERS; depth += 1) {
    if (fn === target) {
      return true;
    }
    fn = fn[WRAPS];
  }
  return false;
}

/**
 * Sets a property, and reports whether it now holds the value. A frozen or
 * read-only Deno namespace refuses, and that is not an error.
 */
function replace(target, name, value) {
  try {
    target[name] = value;
  } catch {
    return false;
  }
  return target[name] === value;
}

/**
 * A tracker that sees nothing: for a Deno namespace plumbing cannot wrap.
 */
function blindTracker(deno, add, remove) {
  return Object.freeze({
    installed: false,
    add: (signal, handler) => add.call(deno, signal, handler),
    remove: (signal, handler) => remove.call(deno, signal, handler),
    handles: () => false,
    sees: () => false,
  });
}

/**
 * Deno has no way to count signal listeners (git-stunts/plumbing#35), so this
 * replaces `addSignalListener` and `removeSignalListener` on the namespace,
 * once per version, with functions that call through to the ones they replace
 * and record the listeners the application adds.
 *
 * - Deno holds the application's own function, so a `removeSignalListener`
 *   saved before plumbing loaded still removes it. Plumbing does not see that
 *   removal and keeps counting the listener, which errs towards not ending the
 *   process.
 * - While the application has a listener for a signal, plumbing keeps one of
 *   its own, added just before the application's first. Deno calls a signal's
 *   listeners synchronously in the order they were added, so this one records,
 *   for the rest of the turn, that the application listened at delivery; a
 *   listener that removes itself as it runs, as `once()` would, still counts.
 * - Listeners marked as plumbing's own (by any copy or version of plumbing)
 *   are passed through and not recorded.
 * - A namespace that cannot be changed (frozen, or read-only functions) is
 *   left as it is, and plumbing sees no listeners on it.
 * - Listeners added before plumbing was loaded cannot be seen. The
 *   application can declare them with `declareSignalHandler()`.
 *
 * @param {typeof Deno} deno
 * @param {Object} [options]
 * @param {number} [options.version=SIGNAL_REGISTRY_VERSION]
 * @returns {{installed: boolean, add: Function, remove: Function, handles: function(string): boolean, sees: function(): boolean}}
 */
export function trackSignalListeners(deno, { version = SIGNAL_REGISTRY_VERSION } = {}) {
  const registry = sharedSignalRegistry(version);
  const existing = registry.denoTrackers.get(deno);
  if (existing) {
    return existing;
  }
  const add = deno.addSignalListener;
  const remove = deno.removeSignalListener;
  /** signal -> the application's listeners */
  const listeners = new Map();
  /** signal -> plumbing's listener that runs before the application's */
  const sentinels = new Map();
  const delivered = new Set();

  const counted = (signal) => listeners.get(signal)?.size ?? 0;

  const sentinelFor = (signal) =>
    markPlumbingListener(() => {
      if (counted(signal) > 0 && !delivered.has(signal)) {
        delivered.add(signal);
        queueMicrotask(() => delivered.delete(signal));
      }
    });

  const track = (signal, listener) => {
    if (!sentinels.has(signal)) {
      const sentinel = sentinelFor(signal);
      add.call(deno, signal, sentinel);
      sentinels.set(signal, sentinel);
    }
    if (!listeners.has(signal)) {
      listeners.set(signal, new Set());
    }
    listeners.get(signal).add(listener);
  };

  const untrack = (signal, listener) => {
    const own = listeners.get(signal);
    if (!own?.delete(listener) || own.size > 0) {
      return;
    }
    const sentinel = sentinels.get(signal);
    sentinels.delete(signal);
    if (sentinel) {
      remove.call(deno, signal, sentinel);
    }
  };

  const tracked = (listener) => typeof listener === 'function' && !isPlumbingListener(listener);

  function addSignalListener(signal, listener) {
    if (!tracked(listener)) {
      return add.call(deno, signal, listener);
    }
    const isNew = !listeners.get(signal)?.has(listener);
    if (isNew) {
      track(signal, listener);
    }
    try {
      return add.call(deno, signal, listener);
    } catch (error) {
      if (isNew) {
        untrack(signal, listener);
      }
      throw error;
    }
  }
  addSignalListener[WRAPS] = add;

  function removeSignalListener(signal, listener) {
    const result = remove.call(deno, signal, listener);
    if (tracked(listener)) {
      untrack(signal, listener);
    }
    return result;
  }
  removeSignalListener[WRAPS] = remove;

  let tracker;
  if (replace(deno, 'addSignalListener', addSignalListener) && replace(deno, 'removeSignalListener', removeSignalListener)) {
    tracker = Object.freeze({
      installed: true,
      add: (signal, handler) => add.call(deno, signal, handler),
      remove: (signal, handler) => remove.call(deno, signal, handler),
      handles: (signal) => delivered.has(signal) || counted(signal) > 0,
      /** Whether new listeners still pass through plumbing. */
      sees: () =>
        reaches(deno.addSignalListener, addSignalListener) && reaches(deno.removeSignalListener, removeSignalListener),
    });
  } else {
    // Put back whichever function was replaced before the other was refused.
    if (deno.addSignalListener === addSignalListener) {
      replace(deno, 'addSignalListener', add);
    }
    tracker = blindTracker(deno, add, remove);
  }
  registry.denoTrackers.set(deno, tracker);
  return tracker;
}

// Before the application's own module body runs, so listeners it adds at
// startup are seen. Loading plumbing must never fail on account of this.
if (typeof globalThis.Deno?.addSignalListener === 'function') {
  try {
    trackSignalListeners(globalThis.Deno);
  } catch {
    // Plumbing then sees no listeners; declareSignalHandler() still works.
  }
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
    try {
      this._listeners = trackSignalListeners(deno);
    } catch {
      this._listeners = blindTracker(deno, deno.addSignalListener, deno.removeSignalListener);
    }
  }

  onSignal(signal, handler) {
    this._listeners.add(signal, markPlumbingListener(handler));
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
   * Whether the application has a signal listener plumbing saw it add, or had
   * one that ran for this delivery.
   */
  othersListen(signal) {
    return this._listeners.handles(signal);
  }

  /**
   * Raises the signal on the current process. `Deno.kill` needs unscoped
   * `--allow-run`; without it the process exits with the status the signal
   * would have given it.
   *
   * The registry raises a signal only when the application neither listens
   * for it as far as plumbing can see nor declared it. When something has
   * replaced plumbing's wrapper since, plumbing can no longer see new
   * listeners, so a refused self-signal then leaves the process running
   * rather than exit an application that may handle it.
   */
  raise(signal) {
    try {
      this._deno.kill(this._deno.pid, signal);
    } catch {
      if (this._listeners.installed && !this._listeners.sees()) {
        return;
      }
      this._deno.exit(128 + (SIGNAL_NUMBERS[signal] ?? 0));
    }
  }
}
