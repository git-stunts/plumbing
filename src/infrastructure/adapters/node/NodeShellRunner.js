/**
 * @fileoverview Node.js implementation of the shell command runner (Streaming Only)
 */

import { spawn } from 'node:child_process';
import { RunnerResultSchema } from '../../../ports/RunnerResultSchema.js';
import { SessionRunnerResultSchema } from '../../../ports/SessionRunnerResultSchema.js';
import { DEFAULT_MAX_STDERR_SIZE } from '../../../ports/RunnerOptionsSchema.js';
import EnvironmentPolicy from '../../../domain/services/EnvironmentPolicy.js';
import BoundedTextCollector from '../../BoundedTextCollector.js';
import FailedSessionRunnerResult from '../../FailedSessionRunnerResult.js';
import { SESSION_ISOLATION } from '../../../ports/CommandSessionRunnerPort.js';
import StoppableNodeStream from './StoppableNodeStream.js';

/**
 * POSIX process groups. Each child leads a new group, so a deadline can stop
 * the child and every helper it started (git-stunts/plumbing#29).
 */
const PROCESS_GROUPS = globalThis.process?.platform !== 'win32';

/**
 * Executes shell commands using Node.js spawn and always returns a stream.
 */
export default class NodeShellRunner {
  /** Session options this runner honours beyond the base contract. */
  static capabilities = Object.freeze([SESSION_ISOLATION]);

  /**
   * @param {{spawnProcess?: typeof spawn}} [host] Node process boundary.
   */
  constructor({ spawnProcess = spawn } = {}) {
    this._spawn = spawnProcess;
  }

  /**
   * Signals the child's whole process group, falling back to the child alone.
   * @param {import('node:child_process').ChildProcess} child
   * @param {NodeJS.Signals} signal
   * @private
   */
  static _signalGroup(child, signal) {
    if (PROCESS_GROUPS && Number.isInteger(child.pid)) {
      try {
        globalThis.process.kill(-child.pid, signal);
        return;
      } catch {
        // The group has already gone; signal the leader as before.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // The process may already be complete.
    }
  }

  /**
   * Resolves with the leader's exit, which does not wait for its pipes.
   * @param {import('node:child_process').ChildProcess} child
   * @returns {Promise<{code: number|null, signal: string|null}>}
   * @private
   */
  static _exited(child) {
    return new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  }

  /**
   * Opens a long-lived duplex command session.
   * @type {import('../../../ports/CommandSessionRunnerPort.js').CommandSessionRunner}
   */
  async open({ command, args, cwd, timeout, maxStderrBytes, env: envOverrides, isolation }) {
    const baseEnv = EnvironmentPolicy.filter(globalThis.process?.env || {});
    const callerEnv = envOverrides
      ? { ...baseEnv, ...EnvironmentPolicy.filterOverrides(envOverrides) }
      : baseEnv;
    const env = isolation ? EnvironmentPolicy.isolate(callerEnv, isolation) : callerEnv;
    let child;
    try {
      child = this._spawn(command, args, { cwd, env, detached: PROCESS_GROUPS });
    } catch (error) {
      return new FailedSessionRunnerResult(error);
    }
    const stdout = new StoppableNodeStream(child.stdout);
    const stderr = new StoppableNodeStream(child.stderr);
    const exited = NodeShellRunner._exited(child);
    const stderrPromise = new BoundedTextCollector(maxStderrBytes)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);
    let inputError = null;
    let terminated = false;
    let timedOut = false;
    let timeoutId;

    child.stdin.on('error', (error) => {
      inputError ??= error;
    });

    const finished = new Promise((resolve) => {
      let settled = false;
      const settle = async (code, signal, error = null) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        resolve({
          code: timedOut && code === 0 ? 1 : (code ?? 1),
          error,
          signal,
          stderr: await stderrPromise,
          terminated,
          timedOut,
        });
      };
      child.once('error', (error) => void settle(1, null, error));
      // 'close' follows exit and the end of every pipe, so a helper holding a
      // pipe keeps the session open until the deadline.
      child.once('close', (code, signal) => void settle(code, signal));

      if (typeof timeout === 'number' && timeout > 0) {
        timeoutId = setTimeout(async () => {
          timedOut = true;
          child.stdin.destroy();
          NodeShellRunner._signalGroup(child, 'SIGKILL');
          stdout.stop();
          stderr.stop();
          const status = await exited;
          void settle(status.code, status.signal);
        }, timeout);
      }
    });

    return SessionRunnerResultSchema.parse({
      stdoutStream: stdout.stream,
      finished,
      write: async (bytes) => {
        if (inputError !== null) {
          throw inputError;
        }
        if (child.stdin.destroyed || !child.stdin.writable) {
          throw new Error('Command session input is not writable');
        }
        await new Promise((resolve, reject) => {
          child.stdin.write(bytes, (error) => {
            const failure = error ?? inputError;
            if (failure !== null) {
              reject(failure);
              return;
            }
            resolve();
          });
        });
      },
      closeInput: async () => {
        if (child.stdin.destroyed || child.stdin.writableEnded) {
          if (inputError !== null) {
            throw inputError;
          }
          return;
        }
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            child.stdin.off('error', onError);
            child.stdin.off('finish', onClosed);
            child.stdin.off('close', onClosed);
            child.off('close', onClosed);
          };
          const onError = (error) => {
            cleanup();
            reject(error);
          };
          const onClosed = () => {
            cleanup();
            if (inputError !== null) {
              reject(inputError);
            } else {
              resolve();
            }
          };
          child.stdin.once('error', onError);
          child.stdin.once('finish', onClosed);
          // A child can close its pipe without flushing Writable's final hook.
          // Process success remains the responsibility of session.finished.
          child.stdin.once('close', onClosed);
          // Process completion is terminal even if stdin's close notification
          // is delayed behind an unfinished writable callback.
          child.once('close', onClosed);
          try {
            child.stdin.end();
          } catch (error) {
            onError(error);
          }
        });
      },
      terminate: () => {
        terminated = true;
        child.stdin.destroy();
        if (!child.killed) {
          NodeShellRunner._signalGroup(child, 'SIGTERM');
        }
      },
    });
  }

  /**
   * Executes a command
   * @type {import('../../../ports/CommandRunnerPort.js').CommandRunner}
   */
  async run({ command, args, cwd, input, timeout, env: envOverrides }) {
    // Create a clean environment using Domain Policy
    const baseEnv = EnvironmentPolicy.filter(globalThis.process?.env || {});
    const env = envOverrides
      ? { ...baseEnv, ...EnvironmentPolicy.filterOverrides(envOverrides) }
      : baseEnv;

    const child = this._spawn(command, args, { cwd, env, detached: PROCESS_GROUPS });
    const stdout = new StoppableNodeStream(child.stdout);
    const exited = NodeShellRunner._exited(child);

    if (child.stdin) {
      if (input) {
        child.stdin.end(input);
      } else {
        child.stdin.end();
      }
    }

    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < DEFAULT_MAX_STDERR_SIZE) {
        stderr += chunk.toString();
      }
    });

    const exitPromise = new Promise((resolve) => {
      let timeoutId;
      let timedOut = false;
      let settled = false;
      const settle = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        resolve(result);
      };
      const settleExit = (code, signal) =>
        settle({
          code: timedOut && code === 0 ? 1 : (code ?? 1),
          signal,
          stderr,
          timedOut,
        });

      if (typeof timeout === 'number' && timeout > 0) {
        timeoutId = setTimeout(async () => {
          timedOut = true;
          NodeShellRunner._signalGroup(child, 'SIGKILL');
          stdout.stop();
          child.stderr?.destroy();
          const status = await exited;
          settleExit(status.code, status.signal);
        }, timeout);
      }

      // 'close' follows exit and the end of every pipe, so a helper holding a
      // pipe keeps the command open until the deadline.
      child.once('close', (code, signal) => settleExit(code, signal));

      child.once('error', (err) => {
        settle({
          code: 1,
          signal: null,
          stderr: `${stderr}\n${err.message}`,
          timedOut: false,
          error: err,
        });
      });
    });

    return RunnerResultSchema.parse({
      stdoutStream: stdout.stream,
      exitPromise,
    });
  }
}
