/**
 * @fileoverview Bun implementation of the shell command runner (Streaming Only)
 */

import { constants as osConstants } from 'node:os';
import { RunnerResultSchema } from '../../../ports/RunnerResultSchema.js';
import { SessionRunnerResultSchema } from '../../../ports/SessionRunnerResultSchema.js';
import { DEFAULT_MAX_STDERR_SIZE } from '../../../ports/RunnerOptionsSchema.js';
import EnvironmentPolicy from '../../../domain/services/EnvironmentPolicy.js';
import BoundedTextCollector from '../../BoundedTextCollector.js';
import FailedSessionRunnerResult from '../../FailedSessionRunnerResult.js';
import { SESSION_ISOLATION } from '../../../ports/CommandSessionRunnerPort.js';
import ProcessDeadline from '../../ProcessDeadline.js';
import ProcessGroup from '../../ProcessGroup.js';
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
   * @param {import('bun').Subprocess} child
   * @returns {ProcessGroup}
   * @private
   */
  static _group(child) {
    return new ProcessGroup({
      pid: child.pid,
      grouped: PROCESS_GROUPS,
      signalProcess: (pid, signal) => globalThis.process.kill(pid, signal),
      signalLeader: (signal) => child.kill(signal),
    });
  }

  /**
   * Resolves with the leader's exit, which does not wait for its pipes. Bun gives
   * a killed leader the code 128 + signal number; that is not a code of the
   * leader, so it is `null` here (git-stunts/plumbing#115).
   * @param {import('bun').Subprocess} child
   * @returns {Promise<{code: number|null, signal: string|null, error?: Error}>}
   * @private
   */
  static _exited(child) {
    return child.exited.then(
      (code) => {
        const signal = BunShellRunner._signalName(child.signalCode);
        return { code: signal === null ? code : null, signal };
      },
      (error) => ({ code: null, signal: null, error })
    );
  }

  /**
   * A signal as its name. Bun reports a signal it cannot name as a number; the
   * result schema carries names, so a number is looked up, or kept as its text.
   * @param {string|number|null|undefined} code
   * @returns {string|null}
   * @private
   */
  static _signalName(code) {
    if (code === null || code === undefined) {
      return null;
    }
    if (typeof code === 'string') {
      return code;
    }
    const named = Object.entries(osConstants.signals).find(([, n]) => n === code);
    return named ? named[0] : String(code);
  }

  /**
   * Writes the input, if any, and closes stdin. A child that exits without
   * reading its input closes the pipe; its exit status, not an unhandled
   * EPIPE, is the result.
   * @param {import('bun').Subprocess} child
   * @param {string|Uint8Array} [input]
   * @private
   */
  static _endInput(child, input) {
    const ignore = (result) => {
      if (typeof result?.catch === 'function') {
        result.catch(() => {});
      }
    };
    try {
      if (input) {
        ignore(child.stdin.write(input));
      }
      ignore(child.stdin.end());
    } catch {
      // Input may already be closed after an early process exit.
    }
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
    const group = BunShellRunner._group(child);
    const exited = BunShellRunner._exited(child);
    const stdout = new StoppableWebStream(child.stdout);
    const stderr = new StoppableWebStream(child.stderr);
    const stderrPromise = new BoundedTextCollector(maxStderrBytes)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);
    let terminated = false;
    const closeStdin = () => BunShellRunner._endInput(child);

    const finished = ProcessDeadline.settle({
      exited,
      args,
      stdout,
      stderr,
      timeout,
      onDeadline: () => {
        closeStdin();
        group.signal('SIGKILL');
      },
    }).then(async ({ code, signal, error, timedOut }) => {
      group.complete();
      return {
        code: timedOut ? null : code,
        ...(error === undefined ? {} : { error }),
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
        child.stdin.write(bytes);
        await child.stdin.flush();
      },
      closeInput: async () => {
        // A child that has exited closes the pipe; ending it then is not an error.
        try {
          await child.stdin.end();
        } catch {
          // The pipe is already closed.
        }
      },
      terminate: () => {
        // Terminating twice is terminating once.
        if (terminated) {
          return;
        }
        terminated = true;
        closeStdin();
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
    // Create a clean environment using Domain Policy
    const baseEnv = EnvironmentPolicy.filter(globalThis.process?.env || {});
    const env = envOverrides
      ? { ...baseEnv, ...EnvironmentPolicy.filterOverrides(envOverrides) }
      : baseEnv;

    const child = BunShellRunner._spawn(command, args, cwd, env);
    const group = BunShellRunner._group(child);
    BunShellRunner._endInput(child, input);

    const stdout = new StoppableWebStream(child.stdout);
    const stderr = new StoppableWebStream(child.stderr);
    const stderrPromise = new BoundedTextCollector(DEFAULT_MAX_STDERR_SIZE)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);

    const exitPromise = ProcessDeadline.settle({
      exited: BunShellRunner._exited(child),
      args,
      stdout,
      stderr,
      timeout,
      onDeadline: () => group.signal('SIGKILL'),
    }).then(async ({ code, signal, error, timedOut }) => {
      group.complete();
      return {
        code: timedOut ? null : code,
        ...(error === undefined ? {} : { error }),
        signal,
        stderr: await stderrPromise,
        timedOut,
        ...(group.signalError === undefined ? {} : { groupSignalError: group.signalError }),
      };
    });

    return RunnerResultSchema.parse({
      stdoutStream: stdout.stream,
      exitPromise,
    });
  }
}
