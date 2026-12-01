/**
 * @fileoverview Signal and exit hooks of a Node.js-compatible process (Node, Bun)
 */

import { isPlumbingListener, markPlumbingListener } from './SignalOwnership.js';

/**
 * The `process` object's signal and exit events, for LiveResourceRegistry.
 */
export default class ProcessSignalHost {
  /**
   * @param {NodeJS.Process} [proc=globalThis.process]
   */
  constructor(proc = globalThis.process) {
    this._process = proc;
  }

  onSignal(signal, handler) {
    // First, so the registry sees the application's listeners, once() ones
    // included, before Node removes them as it calls them.
    this._process.prependListener(signal, markPlumbingListener(handler));
  }

  offSignal(signal, handler) {
    this._process.off(signal, handler);
  }

  onExit(handler) {
    this._process.on('exit', handler);
  }

  offExit(handler) {
    this._process.off('exit', handler);
  }

  /**
   * Whether the application listens for the signal. Listeners of every copy
   * of plumbing in the process are not the application's.
   */
  othersListen(signal) {
    return this._process.rawListeners(signal).some((listener) => !isPlumbingListener(listener));
  }

  raise(signal) {
    this._process.kill(this._process.pid, signal);
  }
}
