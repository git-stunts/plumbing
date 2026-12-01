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
import ProcessDeadline from '../../ProcessDeadline.js';
import ProcessGroup from '../../ProcessGroup.js';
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
   * @param {Object} [host] Node process boundary.
   * @param {typeof spawn} [host.spawnProcess]
   * @param {function(number, string): void} [host.signalProcess] - `process.kill`.
   */
  constructor({
    spawnProcess = spawn,
    signalProcess = (pid, signal) => globalThis.process.kill(pid, signal),
  } = {}) {
    this._spawn = spawnProcess;
    this._signalProcess = signalProcess;
  }

  /**
   * @param {import('node:child_process').ChildProcess} child
   * @returns {ProcessGroup}
   * @private
   */
  _group(child) {
    return new ProcessGroup({
      pid: child.pid,
      grouped: PROCESS_GROUPS,
      signalProcess: this._signalProcess,
      signalLeader: (signal) => child.kill(signal),
    });
  }

  /**
   * Resolves with the leader's exit, which does not wait for its pipes. A child
   * that fails to start reports the error instead.
   * @param {import('node:child_process').ChildProcess} child
   * @returns {Promise<{code: number|null, signal: string|null, error?: Error}>}
   * @private
   */
  static _exited(child) {
    return new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', (error) => resolve({ code: 1, signal: null, error }));
    });
  }

  /**
   * @param {Object} envOverrides
   * @returns {Object}
   * @private
   */
  static _env(envOverrides) {
    const baseEnv = EnvironmentPolicy.filter(globalThis.process?.env || {});
    return envOverrides
      ? { ...baseEnv, ...EnvironmentPolicy.filterOverrides(envOverrides) }
      : baseEnv;
  }

  /**
   * Opens a long-lived duplex command session.
   * @type {import('../../../ports/CommandSessionRunnerPort.js').CommandSessionRunner}
   */
  async open({ command, args, cwd, timeout, maxStderrBytes, env: envOverrides, isolation }) {
    const callerEnv = NodeShellRunner._env(envOverrides);
    const env = isolation ? EnvironmentPolicy.isolate(callerEnv, isolation) : callerEnv;
    let child;
    try {
      child = this._spawn(command, args, { cwd, env, detached: PROCESS_GROUPS });
    } catch (error) {
      return new FailedSessionRunnerResult(error);
    }
    const group = this._group(child);
    const stdout = new StoppableNodeStream(child.stdout);
    const stderr = new StoppableNodeStream(child.stderr);
    const exited = NodeShellRunner._exited(child);
    const stderrPromise = new BoundedTextCollector(maxStderrBytes)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);
    let inputError = null;
    let terminated = false;

    child.stdin.on('error', (error) => {
      inputError ??= error;
    });

    const finished = ProcessDeadline.settle({
      exited,
      outputs: [stdout, stderr],
      timeout,
      onDeadline: () => {
        child.stdin.destroy();
        group.signal('SIGKILL');
      },
    }).then(async ({ code, signal, error, timedOut }) => {
      group.complete();
      return {
        code: timedOut && code === 0 ? 1 : (code ?? 1),
        error: error ?? null,
        signal,
        stderr: await stderrPromise,
        terminated,
        timedOut,
        ...(group.signalError === undefined ? {} : { groupSignalError: group.signalError }),
      };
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
        // Terminating twice is terminating once.
        if (terminated) {
          return;
        }
        terminated = true;
        child.stdin.destroy();
        group.signal('SIGTERM');
        // Output nobody will read must not hold completion, and a helper that
        // outlives the leader must not hold stderr open.
        stdout.stop();
        void exited.then(() => stderr.stop());
      },
    });
  }

  /**
   * Executes a command
   * @type {import('../../../ports/CommandRunnerPort.js').CommandRunner}
   */
  async run({ command, args, cwd, input, timeout, env: envOverrides }) {
    const env = NodeShellRunner._env(envOverrides);
    const child = this._spawn(command, args, { cwd, env, detached: PROCESS_GROUPS });
    const group = this._group(child);
    const stdout = new StoppableNodeStream(child.stdout);
    const stderr = new StoppableNodeStream(child.stderr);
    const exited = NodeShellRunner._exited(child);
    const stderrPromise = new BoundedTextCollector(DEFAULT_MAX_STDERR_SIZE)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);

    if (child.stdin) {
      // A child that exits without reading its input closes the pipe; its exit
      // status, not an unhandled EPIPE, is the result.
      child.stdin.on('error', () => {});
      if (input) {
        child.stdin.end(input);
      } else {
        child.stdin.end();
      }
    }

    const exitPromise = ProcessDeadline.settle({
      exited,
      outputs: [stdout, stderr],
      timeout,
      onDeadline: () => {
        child.stdin?.destroy();
        group.signal('SIGKILL');
      },
    }).then(async ({ code, signal, error, timedOut }) => {
      group.complete();
      const text = await stderrPromise;
      return {
        code: timedOut && code === 0 ? 1 : (code ?? 1),
        signal,
        stderr: error ? `${text}\n${error.message}` : text,
        timedOut,
        ...(error === undefined ? {} : { error }),
        ...(group.signalError === undefined ? {} : { groupSignalError: group.signalError }),
      };
    });

    return RunnerResultSchema.parse({
      stdoutStream: stdout.stream,
      exitPromise,
    });
  }
}
