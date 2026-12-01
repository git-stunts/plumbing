/**
 * @fileoverview Releases plumbing's live resources when the parent process ends
 */

import ProcessSignalHost from './ProcessSignalHost.js';
import DenoSignalHost from './adapters/deno/DenoSignalHost.js';

/**
 * The signals a terminal or a supervisor uses to end a process. Each child
 * process leads its own process group (git-stunts/plumbing#29), so a Ctrl-C
 * delivered to the parent's foreground group no longer reaches it.
 */
export const TERMINATING_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);

/**
 * Holds every resource plumbing owns that must not outlive the process: the
 * process groups of running commands and sessions, and private directories.
 *
 * While it holds anything, it listens for SIGINT, SIGTERM and SIGHUP and for
 * process exit. On a signal it releases every resource with that signal,
 * removes all of its listeners, and raises the same signal again on the
 * current process, so the process ends exactly as it would have without
 * plumbing. On exit it releases every resource synchronously. When the last
 * resource is removed, it removes its listeners.
 */
export default class LiveResourceRegistry {
  /**
   * @param {Object} host
   * @param {function(string, function(): void): void} host.onSignal
   * @param {function(string, function(): void): void} host.offSignal
   * @param {function(function(): void): void} host.onExit
   * @param {function(function(): void): void} host.offExit
   * @param {function(string): boolean} host.othersListen - Whether anyone else handles the signal.
   * @param {function(string): void} host.raise - Raises the signal on the current process.
   */
  constructor(host) {
    this._host = host;
    this._resources = new Set();
    this._listening = false;
    this._signalHandlers = new Map(
      TERMINATING_SIGNALS.map((signal) => [signal, () => this._onSignal(signal)])
    );
    this._exitHandler = () => this._onExit();
  }

  /**
   * The registry of the current runtime, shared by every runner.
   * @returns {LiveResourceRegistry}
   */
  static shared() {
    if (!LiveResourceRegistry._shared) {
      const host = globalThis.Deno?.addSignalListener ? new DenoSignalHost() : new ProcessSignalHost();
      LiveResourceRegistry._shared = new LiveResourceRegistry(host);
    }
    return LiveResourceRegistry._shared;
  }

  /** The number of live resources. */
  get size() {
    return this._resources.size;
  }

  /**
   * Holds a resource until it is removed.
   * @param {{release: function(string): void}} resource - `release` receives the
   *   signal name, or `'exit'`, and must work synchronously.
   * @returns {function(): void} Removes the resource; repeated calls are harmless.
   */
  add(resource) {
    this._resources.add(resource);
    this._listen();
    return () => this.remove(resource);
  }

  /**
   * @param {{release: function(string): void}} resource
   */
  remove(resource) {
    this._resources.delete(resource);
    if (this._resources.size === 0) {
      this._unlisten();
    }
  }

  /** @private */
  _releaseAll(reason) {
    const resources = [...this._resources];
    this._resources.clear();
    this._unlisten();
    for (const resource of resources) {
      try {
        resource.release(reason);
      } catch {
        // One resource that cannot be released must not keep the others alive.
      }
    }
  }

  /** @private */
  _onSignal(signal) {
    // Forward the signal to every live group, and keep them registered: a group
    // that survives it (one that ignores SIGINT, say) is still tracked, so a
    // later signal or the parent's exit still reaches it.
    for (const resource of [...this._resources]) {
      try {
        resource.release(signal);
      } catch {
        // One resource that cannot be signalled must not keep the others alive.
      }
    }
    // The listener is installed first (prependListener), so an application's
    // own listener, even one added with once(), is still registered here.
    // Another listener means the application chose what this signal does.
    if (!this._host.othersListen(signal, this._signalHandlers.get(signal))) {
      this._resources.clear();
      this._unlisten();
      this._host.raise(signal);
    }
  }

  /** @private */
  _onExit() {
    this._releaseAll('exit');
  }

  /** @private */
  _listen() {
    if (this._listening) {
      return;
    }
    this._listening = true;
    for (const [signal, handler] of this._signalHandlers) {
      try {
        this._host.onSignal(signal, handler);
      } catch {
        // A platform without this signal (Windows) cannot deliver it either.
      }
    }
    this._host.onExit(this._exitHandler);
  }

  /** @private */
  _unlisten() {
    if (!this._listening) {
      return;
    }
    this._listening = false;
    for (const [signal, handler] of this._signalHandlers) {
      try {
        this._host.offSignal(signal, handler);
      } catch {
        // It was never added.
      }
    }
    this._host.offExit(this._exitHandler);
  }
}
