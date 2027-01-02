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
import ProcessGroup from '../../ProcessGroup.js';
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
   * The group is signalled with `Deno.kill(-pid)`, which needs unscoped
   * `--allow-run`. With a scoped one (`--allow-run=git`) Deno refuses it: the
   * leader alone is signalled and the completion reports `groupSignalError`.
   * @param {Deno.ChildProcess} child
   * @returns {ProcessGroup}
   * @private
   */
  static _group(child) {
    return new ProcessGroup({
      pid: child.pid,
      grouped: PROCESS_GROUPS,
      signalProcess: (pid, signal) => Deno.kill(pid, signal),
      signalLeader: (signal) => child.kill(signal),
    });
  }

  /**
   * Resolves with the leader's exit, which does not wait for its pipes. Deno gives
   * a killed leader the code 128 + signal number; that is not a code of the
   * leader, so it is `null` here (git-stunts/plumbing#115).
   * @param {Deno.ChildProcess} child
   * @returns {Promise<{code: number|null, signal: string|null, error?: Error}>}
   * @private
   */
  static _exited(child) {
    return child.status.then(
      ({ code, signal }) => ({ code: signal ? null : code, signal: signal ?? null }),
      (error) => ({ code: null, signal: null, error })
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
    const group = DenoShellRunner._group(child);
    const exited = DenoShellRunner._exited(child);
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
      exited,
      args,
      stdout,
      stderr,
      timeout,
      onDeadline: () => {
        void closeInput(true).catch(() => {});
        group.signal('SIGKILL');
      },
    }).then(async ({ code, signal, error, timedOut }) => {
      group.complete();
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
        code: timedOut ? null : code,
        error: processError,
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
      write: async (bytes) => await writer.write(bytes),
      closeInput: async () => await closeInput(),
      terminate: () => {
        // Terminating twice is terminating once.
        if (terminated) {
          return;
        }
        terminated = true;
        void closeInput(true).catch(() => {});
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
    const baseEnv = EnvironmentPolicy.filter(Deno.env.toObject());
    const env = envOverrides
      ? { ...baseEnv, ...EnvironmentPolicy.filterOverrides(envOverrides) }
      : baseEnv;

    const child = DenoShellRunner._spawn(command, args, cwd, env);
    const group = DenoShellRunner._group(child);
    // Input is written while the deadline runs: a child that never reads it
    // must not hold the call before its deadline is armed, and a child that
    // exits without reading it reports its exit status, not a write error.
    const writer = child.stdin.getWriter();
    const inputWritten = (async () => {
      if (input) {
        await writer.write(typeof input === 'string' ? ENCODER.encode(input) : input);
      }
      await writer.close();
    })().catch(() => {});

    const stdout = new StoppableWebStream(child.stdout);
    const stderr = new StoppableWebStream(child.stderr);
    const stderrPromise = new BoundedTextCollector(DEFAULT_MAX_STDERR_SIZE)
      .collect(stderr.stream)
      .catch((error) => `[stderr collection failed: ${error.message}]`);

    const exitPromise = ProcessDeadline.settle({
      exited: DenoShellRunner._exited(child),
      args,
      stdout,
      stderr,
      timeout,
      onDeadline: () => {
        void writer.abort().catch(() => {});
        group.signal('SIGKILL');
      },
    }).then(async ({ code, signal, error, timedOut }) => {
      group.complete();
      void writer.abort().catch(() => {});
      // At a deadline the write may never finish: Deno's abort() waits for an
      // in-flight subprocess write rather than interrupting it, and a helper can
      // hold the pipe without reading. The timeout result does not wait for it.
      if (!timedOut) {
        await inputWritten;
      }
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
