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
 * and record the listeners the application adds. Plumbing registers nothing
 * with Deno for this, so it never changes what a signal does.
 *
 * - Deno holds the application's own function, so a `removeSignalListener`
 *   saved before plumbing loaded still removes it. Plumbing does not see that
 *   removal and keeps counting the listener while it runs a command, which
 *   errs towards not ending the process. That removal is not supported;
 *   removing the same function through the wrapper as well clears the record.
 * - A listener removed through the wrapper still counts for the rest of the
 *   turn. Deno calls a signal's listeners synchronously in one turn, so a
 *   listener that removes itself as it runs, as `once()` would, still counts
 *   for that delivery, whether it ran before plumbing's listener or after.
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
  /** Signals an application listener was removed from in the current turn. */
  const removedThisTurn = new Set();

  const counted = (signal) => listeners.get(signal)?.size ?? 0;
  const tracked = (listener) => typeof listener === 'function' && !isPlumbingListener(listener);

  function addSignalListener(signal, listener) {
    const result = add.call(deno, signal, listener);
    if (tracked(listener)) {
      if (!listeners.has(signal)) {
        listeners.set(signal, new Set());
      }
      listeners.get(signal).add(listener);
    }
    return result;
  }
  addSignalListener[WRAPS] = add;

  function removeSignalListener(signal, listener) {
    const result = remove.call(deno, signal, listener);
    if (tracked(listener) && listeners.get(signal)?.delete(listener) && !removedThisTurn.has(signal)) {
      // The record lasts until the next microtask checkpoint, not until the
      // end of a signal's delivery. Deno can complete several async operations
      // in one batch before it runs microtasks, so a signal that lands in the
      // same batch as the removal of the application's last listener still
      // sees that listener counted: plumbing forwards the signal to its groups
      // but does not raise it again, and that one signal does not end the
      // process. This narrow window errs towards not ending the process.
      removedThisTurn.add(signal);
      queueMicrotask(() => removedThisTurn.delete(signal));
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
      handles: (signal) => counted(signal) > 0 || removedThisTurn.has(signal),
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
   * @param {Object} [options]
   * @param {function(function(): void): void} [options.afterDelivery] - Runs a
   *   function once the current signal delivery is over. Deno calls a signal's
   *   listeners in one synchronous loop, so a microtask does.
   */
  constructor(deno = globalThis.Deno, scope = globalThis, { afterDelivery = (fn) => queueMicrotask(fn) } = {}) {
    this._deno = deno;
    this._scope = scope;
    this._afterDelivery = afterDelivery;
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
   * would have given it, once the current signal delivery is over, so every
   * copy of plumbing in the process passes the signal on first.
   *
   * The registry raises a signal only when the application neither listens
   * for it as far as plumbing can see nor declared it. When something has
   * replaced plumbing's wrapper since, plumbing can no longer see new
   * listeners, so a refused self-signal then leaves the process running
   * rather than exit an application that may handle it, and reports that the
   * process keeps running, so the registry keeps tracking surviving commands.
   *
   * @returns {boolean} `false` when the signal was neither raised nor turned
   *   into an exit, and the process keeps running.
   */
  raise(signal) {
    try {
      this._deno.kill(this._deno.pid, signal);
      return true;
    } catch {
      if (this._listeners.installed && !this._listeners.sees()) {
        return false;
      }
      // Exit once this delivery is over, not now: Deno.exit() does not
      // return, and another copy of plumbing whose listener comes later in
      // the same delivery must still pass the signal on to its own commands.
      const status = 128 + (SIGNAL_NUMBERS[signal] ?? 0);
      this._afterDelivery(() => this._deno.exit(status));
      return true;
    }
  }
}
