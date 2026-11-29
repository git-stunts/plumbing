/**
 * @fileoverview Signal and exit hooks of a Node.js-compatible process (Node, Bun)
 */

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
    this._process.on(signal, handler);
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

  othersListen(signal) {
    return this._process.listenerCount(signal) > 0;
  }

  raise(signal) {
    this._process.kill(this._process.pid, signal);
  }
}
