/**
 * @fileoverview Deno implementation of the shell command runner (Streaming Only)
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

const ENCODER = new TextEncoder();

/**
 * POSIX process groups. Each child leads a new group, so a deadline can stop
 * the child and every helper it started (git-stunts/plumbing#29).
 */
const PROCESS_GROUPS = globalThis.Deno?.build?.os !== 'windows';

/**
 * Executes shell commands using Deno.Command and always returns a stream.
 */
export default class DenoShellRunner {
  /** Session options this runner honours beyond the base contract. */
  static capabilities = Object.freeze([SESSION_ISOLATION]);

  /**
   * Signals the child's whole process group, falling back to the child alone.
   * @param {Deno.ChildProcess} child
   * @param {Deno.Signal} signal
   * @private
   */
  static _signalGroup(child, signal) {
    if (PROCESS_GROUPS && Number.isInteger(child.pid)) {
      try {
        Deno.kill(-child.pid, signal);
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
   * @param {Deno.ChildProcess} child
   * @returns {Promise<{code: number, signal: string|null, error?: Error}>}
   * @private
   */
  static _exited(child) {
    return child.status.then(
      (status) => ({ code: status.code, signal: status.signal ?? null }),
      (error) => ({ code: 1, signal: null, error })
    );
  }

  /**
   * @param {string} command
   * @param {string[]} args
   * @param {string} [cwd]
   * @param {Object} env
   * @returns {Deno.ChildProcess}
   * @private
   */
  static _spawn(command, args, cwd, env) {
    return new Deno.Command(command, {
      args,
      cwd,
      env,
      stdin: 'piped',
      stdout: 'piped',
      stderr: 'piped',
      detached: PROCESS_GROUPS,
    }).spawn();
  }

  /**
   * Opens a long-lived duplex command session.
   * @type {import('../../../ports/CommandSessionRunnerPort.js').CommandSessionRunner}
   */
  async open({ command, args, cwd, timeout, maxStderrBytes, env: envOverrides, isolation }) {
    const baseEnv = EnvironmentPolicy.filter(Deno.env.toObject());
    const callerEnv = envOverrides
      ? { ...baseEnv, ...EnvironmentPolicy.filterOverrides(envOverrides) }
      : baseEnv;
    const env = isolation ? EnvironmentPolicy.isolate(callerEnv, isolation) : callerEnv;
    let child;
    try {
      child = DenoShellRunner._spawn(command, args, cwd, env);
    } catch (error) {
      return new FailedSessionRunnerResult(error);
    }
    const writer = child.stdin.getWriter();
    const stdout = new StoppableWebStream(child.stdout);
    const stderr = new StoppableWebStream(child.stderr);
    const stderrPromise = new BoundedTextCollector(maxStderrBytes)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);
    let terminated = false;
    let inputClosurePromise = null;
    const closeInput = (abort = false) => {
      if (inputClosurePromise === null) {
        inputClosurePromise = abort ? writer.abort() : writer.close();
      }
      return inputClosurePromise;
    };

    const finished = ProcessDeadline.settle({
      exited: DenoShellRunner._exited(child),
      outputs: [stdout, stderr],
      timeout,
      onDeadline: () => {
        void closeInput(true).catch(() => {});
        DenoShellRunner._signalGroup(child, 'SIGKILL');
      },
    }).then(async ({ code, signal, error, timedOut }) => {
      let processError = error ?? null;
      try {
        await closeInput(true);
      } catch (closeError) {
        // Teardown after a clean exit must not rewrite the process result.
        if (code !== 0) {
          processError ??= closeError;
        }
      }
      return {
        code: code === 0 && (processError !== null || timedOut) ? 1 : code,
        error: processError,
        signal,
        stderr: await stderrPromise,
        terminated,
        timedOut,
      };
    });

    return SessionRunnerResultSchema.parse({
      stdoutStream: stdout.stream,
      finished,
      write: async (bytes) => await writer.write(bytes),
      closeInput: async () => await closeInput(),
      terminate: () => {
        terminated = true;
        void closeInput(true).catch(() => {});
        DenoShellRunner._signalGroup(child, 'SIGTERM');
      },
    });
  }

  /**
   * Executes a command
   * @type {import('../../../ports/CommandRunnerPort.js').CommandRunner}
   */
  async run({ command, args, cwd, input, timeout, env: envOverrides }) {
    // Create a clean environment using Domain Policy
    const baseEnv = EnvironmentPolicy.filter(Deno.env.toObject());
    const env = envOverrides
      ? { ...baseEnv, ...EnvironmentPolicy.filterOverrides(envOverrides) }
      : baseEnv;

    const child = DenoShellRunner._spawn(command, args, cwd, env);

    if (input && child.stdin) {
      const writer = child.stdin.getWriter();
      writer.write(typeof input === 'string' ? ENCODER.encode(input) : input);
      await writer.close();
    } else if (child.stdin) {
      await child.stdin.close();
    }

    const stdout = new StoppableWebStream(child.stdout);
    const stderr = new StoppableWebStream(child.stderr);
    const stderrPromise = new BoundedTextCollector(DEFAULT_MAX_STDERR_SIZE)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);

    const exitPromise = ProcessDeadline.settle({
      exited: DenoShellRunner._exited(child),
      outputs: [stdout, stderr],
      timeout,
      onDeadline: () => DenoShellRunner._signalGroup(child, 'SIGKILL'),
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
