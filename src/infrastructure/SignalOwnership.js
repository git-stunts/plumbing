/**
 * @fileoverview Who handles a terminating signal: the application or plumbing
 */

import InvalidArgumentError from '../domain/errors/InvalidArgumentError.js';

/**
 * The signals a terminal or a supervisor uses to end a process. Each child
 * process leads its own process group (git-stunts/plumbing#29), so a Ctrl-C
 * delivered to the parent's foreground group no longer reaches it.
 */
export const TERMINATING_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);

/**
 * The shape of the shared registry. A change to that shape takes a new
 * version, so a copy of plumbing never reuses a registry it does not
 * understand.
 *
 * Declarations (`declareSignalHandler`) live in this registry. A future
 * version 2 must carry forward the declarations held in version 1, and keep
 * honouring them, or an application's declaration made through an older copy
 * of plumbing would be lost.
 */
export const SIGNAL_REGISTRY_VERSION = 1;

/**
 * Marks a signal listener as plumbing's own. Every copy and version of
 * plumbing sets and reads this same key, so no copy counts another's listener
 * as the application's.
 */
export const PLUMBING_LISTENER = Symbol.for('@git-stunts/plumbing/signal-listener');

/**
 * Set on a function plumbing installs in place of another, pointing to the
 * function it calls through. Every version uses this same key.
 */
export const WRAPS = Symbol.for('@git-stunts/plumbing/wraps');

/** Registries that could not be stored on the global object. */
const localRegistries = new Map();

/**
 * The registry every copy of plumbing of this version shares in this process,
 * stored on the global object under a registered, versioned symbol.
 * @param {number} [version=SIGNAL_REGISTRY_VERSION]
 * @returns {{version: number, declarations: Map<string, Set<object>>, denoTrackers: WeakMap<object, object>}}
 */
export function sharedSignalRegistry(version = SIGNAL_REGISTRY_VERSION) {
  const key = Symbol.for(`@git-stunts/plumbing/signal-registry/v${version}`);
  const stored = globalThis[key] ?? localRegistries.get(version);
  if (stored) {
    return stored;
  }
  const registry = { version, declarations: new Map(), denoTrackers: new WeakMap() };
  try {
    Object.defineProperty(globalThis, key, { value: registry });
  } catch {
    // A global object that cannot be extended: this copy keeps its own.
    localRegistries.set(version, registry);
  }
  return registry;
}

/**
 * @param {Function} listener
 * @returns {Function} The same listener, marked as plumbing's own.
 */
export function markPlumbingListener(listener) {
  listener[PLUMBING_LISTENER] = true;
  return listener;
}

/**
 * Whether a listener, or the function a once() wrapper wraps, is plumbing's own.
 * @param {*} listener
 * @returns {boolean}
 */
export function isPlumbingListener(listener) {
  return listener?.[PLUMBING_LISTENER] === true || listener?.listener?.[PLUMBING_LISTENER] === true;
}

/**
 * Declares that the application handles a terminating signal itself, for a
 * listener plumbing cannot see: on Deno, one added before plumbing was loaded,
 * or through a `Deno.addSignalListener` that bypasses plumbing's wrapper.
 *
 * While the declaration stands, plumbing treats the signal as it treats one
 * the application listens for: it forwards the signal to the process groups
 * of running commands but does not raise it again on the current process, and
 * on Deno it never exits the process for it. Every copy of plumbing in the
 * process honours it.
 *
 * @param {'SIGINT'|'SIGTERM'|'SIGHUP'} signal
 * @returns {function(): void} Withdraws this declaration; repeated calls are harmless.
 * @throws {InvalidArgumentError} For any other signal.
 */
export function declareSignalHandler(signal) {
  if (!TERMINATING_SIGNALS.includes(signal)) {
    throw new InvalidArgumentError(
      `declareSignalHandler accepts ${TERMINATING_SIGNALS.join(', ')}; got ${String(signal)}`,
      'declareSignalHandler',
      { signal }
    );
  }
  const { declarations } = sharedSignalRegistry();
  if (!declarations.has(signal)) {
    declarations.set(signal, new Set());
  }
  const declaration = Object.freeze({ signal });
  declarations.get(signal).add(declaration);
  return () => {
    declarations.get(signal).delete(declaration);
  };
}

/**
 * @param {string} signal
 * @returns {boolean} Whether the application has declared that it handles the signal.
 */
export function signalHandlerDeclared(signal) {
  return (sharedSignalRegistry().declarations.get(signal)?.size ?? 0) > 0;
}
