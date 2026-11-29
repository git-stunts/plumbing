/**
 * @fileoverview Factory for creating shell runners based on the environment
 */

import NodeShellRunner from '../adapters/node/NodeShellRunner.js';
import BunShellRunner from '../adapters/bun/BunShellRunner.js';
import DenoShellRunner from '../adapters/deno/DenoShellRunner.js';

/**
 * Factory for shell runners
 */
export default class ShellRunnerFactory {
  static ENV_BUN = 'bun';
  static ENV_DENO = 'deno';
  static ENV_NODE = 'node';

  /** @private */
  static _registry = new Map();

  /**
   * Registers a custom runner class.
   * @param {string} name
   * @param {Function} RunnerClass
   */
  static register(name, RunnerClass) {
    this._registry.set(name, RunnerClass);
  }

  /**
   * Creates a shell runner for the current environment
   * @param {Object} [options]
   * @param {string} [options.env] - Override environment detection.
   * @returns {import('../../ports/CommandRunnerPort.js').CommandRunner} A functional shell runner
   */
  static create(options = {}) {
    return this.createPorts(options).runner;
  }

  /**
   * Creates the one-shot and optional session ports from one adapter instance.
   * @param {Object} [options]
   * @param {string} [options.env] - Override environment detection.
   * @returns {{runner: import('../../ports/CommandRunnerPort.js').CommandRunner, sessionRunner?: import('../../ports/CommandSessionRunnerPort.js').CommandSessionRunner}}
   */
  static createPorts(options = {}) {
    const runner = this._createRunner(options);
    let sessionRunner;
    if (typeof runner.open === 'function') {
      sessionRunner = runner.open.bind(runner);
      // Capabilities a runner class declares travel with its session port.
      Object.defineProperty(sessionRunner, 'capabilities', {
        value: Object.freeze([...(runner.constructor.capabilities ?? [])]),
      });
    }
    return Object.freeze({
      runner: runner.run.bind(runner),
      sessionRunner
    });
  }

  /**
   * @param {Object} [options]
   * @returns {Object}
   * @private
   */
  static _createRunner(options = {}) {
    const env = options.env || this._detectEnvironment();
    
    // Check registry first
    if (this._registry.has(env)) {
      const RunnerClass = this._registry.get(env);
      return new RunnerClass();
    }

    const runners = {
      [this.ENV_BUN]: BunShellRunner,
      [this.ENV_DENO]: DenoShellRunner,
      [this.ENV_NODE]: NodeShellRunner
    };

    const RunnerClass = runners[env];
    if (!RunnerClass) {
      throw new Error(`Unsupported environment: ${env}`);
    }

    return new RunnerClass();
  }

  /**
   * Resolves and validates a working directory using runtime-specific APIs.
   * @param {string} cwd
   * @returns {Promise<string>} The resolved absolute path.
   */
  static async validateCwd(cwd) {
    const env = this._detectEnvironment();

    if (env === this.ENV_NODE || env === this.ENV_BUN) {
      const { resolve } = await import('node:path');
      const { stat } = await import('node:fs/promises');
      const resolved = resolve(cwd);
      try {
        const stats = await stat(resolved);
        if (!stats.isDirectory()) {
          throw new Error('Not a directory');
        }
        return resolved;
      } catch {
        throw new Error(`Invalid working directory: ${cwd}`);
      }
    }

    if (env === this.ENV_DENO) {
      try {
        const resolved = await Deno.realPath(cwd);
        const info = await Deno.stat(resolved);
        if (!info.isDirectory) {
          throw new Error('Not a directory');
        }
        return resolved;
      } catch {
        throw new Error(`Invalid working directory: ${cwd}`);
      }
    }

    return cwd;
  }

  /**
   * Detects the current execution environment
   * @private
   * @returns {string}
   */
  static _detectEnvironment() {
    if (typeof globalThis.Bun !== 'undefined') {
      return this.ENV_BUN;
    }
    if (typeof globalThis.Deno !== 'undefined') {
      return this.ENV_DENO;
    }
    return this.ENV_NODE;
  }
}
