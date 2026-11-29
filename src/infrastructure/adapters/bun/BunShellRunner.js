/**
 * @fileoverview Bun implementation of the shell command runner (Streaming Only)
 */

import { RunnerResultSchema } from '../../../ports/RunnerResultSchema.js';
import { SessionRunnerResultSchema } from '../../../ports/SessionRunnerResultSchema.js';
import { DEFAULT_MAX_STDERR_SIZE } from '../../../ports/RunnerOptionsSchema.js';
import EnvironmentPolicy from '../../../domain/services/EnvironmentPolicy.js';
import BoundedTextCollector from '../../BoundedTextCollector.js';
import FailedSessionRunnerResult from '../../FailedSessionRunnerResult.js';
import { SESSION_ISOLATION } from '../../../ports/CommandSessionRunnerPort.js';
import ProcessDeadline from '../../ProcessDeadline.js';
import StoppableWebStream from '../../StoppableWebStream.js';

/**
 * POSIX process groups. Each child leads a new group, so a deadline can stop
 * the child and every helper it started (git-stunts/plumbing#29).
 */
const PROCESS_GROUPS = globalThis.process?.platform !== 'win32';

/**
 * Executes shell commands using Bun.spawn and always returns a stream.
 */
export default class BunShellRunner {
  /** Session options this runner honours beyond the base contract. */
  static capabilities = Object.freeze([SESSION_ISOLATION]);

  /**
   * Signals the child's whole process group, falling back to the child alone.
   * @param {import('bun').Subprocess} child
   * @param {string} signal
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
   * @param {import('bun').Subprocess} child
   * @returns {Promise<{code: number, signal: string|null, error?: Error}>}
   * @private
   */
  static _exited(child) {
    return child.exited.then(
      (code) => ({ code, signal: child.signalCode ?? null }),
      (error) => ({ code: 1, signal: null, error })
    );
  }

  /**
   * @param {string} command
   * @param {string[]} args
   * @param {string} [cwd]
   * @param {Object} env
   * @returns {import('bun').Subprocess}
   * @private
   */
  static _spawn(command, args, cwd, env) {
    return Bun.spawn([command, ...args], {
      cwd,
      env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: PROCESS_GROUPS,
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
      child = BunShellRunner._spawn(command, args, cwd, env);
    } catch (error) {
      return new FailedSessionRunnerResult(error);
    }
    const stdout = new StoppableWebStream(child.stdout);
    const stderr = new StoppableWebStream(child.stderr);
    const stderrPromise = new BoundedTextCollector(maxStderrBytes)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);
    let terminated = false;
    const closeStdin = () => {
      try {
        child.stdin.end();
      } catch {
        // Input may already be closed after an early process exit.
      }
    };

    const finished = ProcessDeadline.settle({
      exited: BunShellRunner._exited(child),
      outputs: [stdout, stderr],
      timeout,
      onDeadline: () => {
        closeStdin();
        BunShellRunner._signalGroup(child, 'SIGKILL');
      },
    }).then(async ({ code, signal, error, timedOut }) => ({
      code: timedOut && code === 0 ? 1 : code,
      ...(error === undefined ? {} : { error }),
      signal,
      stderr: await stderrPromise,
      terminated,
      timedOut,
    }));

    return SessionRunnerResultSchema.parse({
      stdoutStream: stdout.stream,
      finished,
      write: async (bytes) => {
        child.stdin.write(bytes);
        await child.stdin.flush();
      },
      closeInput: async () => {
        child.stdin.end();
      },
      terminate: () => {
        terminated = true;
        closeStdin();
        BunShellRunner._signalGroup(child, 'SIGTERM');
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

    const child = BunShellRunner._spawn(command, args, cwd, env);

    if (input) {
      child.stdin.write(input);
      child.stdin.end();
    } else {
      child.stdin.end();
    }

    const stdout = new StoppableWebStream(child.stdout);
    const stderr = new StoppableWebStream(child.stderr);
    const stderrPromise = new BoundedTextCollector(DEFAULT_MAX_STDERR_SIZE)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);

    const exitPromise = ProcessDeadline.settle({
      exited: BunShellRunner._exited(child),
      outputs: [stdout, stderr],
      timeout,
      onDeadline: () => BunShellRunner._signalGroup(child, 'SIGKILL'),
    }).then(async ({ code, signal, error, timedOut }) => ({
      code: timedOut && code === 0 ? 1 : code,
      ...(error === undefined ? {} : { error }),
      signal,
      stderr: await stderrPromise,
      timedOut,
    }));

    return RunnerResultSchema.parse({
      stdoutStream: stdout.stream,
      exitPromise,
    });
  }
}
