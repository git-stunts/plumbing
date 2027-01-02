import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import ShellRunner from '../ShellRunner.js';
import NodeShellRunner from '../src/infrastructure/adapters/node/NodeShellRunner.js';
import BoundedTextCollector from '../src/infrastructure/BoundedTextCollector.js';
import ProcessDeadline from '../src/infrastructure/ProcessDeadline.js';
import StoppableNodeStream from '../src/infrastructure/adapters/node/StoppableNodeStream.js';
import StoppableWebStream from '../src/infrastructure/StoppableWebStream.js';

// Oracle: git-stunts/plumbing#9. When a command's completion resolves, the
// stderr it reports is all the stderr the command wrote. A git failure whose
// diagnostics arrive after its exit status must never be reported as a failure
// with empty or partial stderr, because the error classifier reads stderr.
//
// Media: controlled process events and real Node and Web streams (no
// subprocess, no clock in any assertion), then real short-lived subprocesses.

// Above Linux's largest pid_max (2^22), so even a stray real signal reaches nothing.
const UNUSED_PID = 4194305;
const ENCODER = new TextEncoder();
const LOCK_FAILURE =
  "fatal: cannot lock ref 'refs/heads/main': is at 1111111111111111111111111111111111111111 " +
  'but expected 2222222222222222222222222222222222222222\n';

class ControlledChild extends EventEmitter {
  constructor({ stderr = new PassThrough() } = {}) {
    super();
    this.pid = UNUSED_PID;
    this.stdout = new PassThrough();
    this.stderr = stderr;
    this.stdin = new Writable({
      write(_bytes, _encoding, done) {
        done();
      },
    });
    this.leaderSignals = [];
  }

  kill(signal) {
    this.leaderSignals.push(signal);
    return true;
  }
}

/** Records settlement without awaiting a promise that may never settle. */
function observe(promise) {
  const outcome = { settlements: 0, value: undefined };
  promise.then((value) => {
    outcome.settlements += 1;
    outcome.value = value;
  });
  return outcome;
}

/** Lets every queued callback and stream event run; reads no clock. */
async function turns(count = 20) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Waits on the condition, never on a duration. */
async function until(condition) {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Reads a Node or Web stream of output to its end. */
async function drain(stream) {
  for await (const _ of stream) {
    // Output is not the subject.
  }
}

function nodeRunner(child, signals = []) {
  return new NodeShellRunner({
    spawnProcess: () => child,
    signalProcess: (pid, signal) => signals.push([pid, signal]),
  });
}

describe('stderr is complete when a Node command completes', () => {
  it('waits for stderr written after the exit event and before close', async () => {
    const child = new ControlledChild();
    const result = await nodeRunner(child).run({ command: 'git', args: [] });
    const completion = observe(result.exitPromise);
    child.stdout.end();

    child.emit('exit', 128, null);
    await turns();
    child.stderr.write(LOCK_FAILURE.slice(0, 20));
    await turns();
    expect(completion.settlements).toBe(0);

    child.stderr.end(LOCK_FAILURE.slice(20));
    child.emit('close', 128, null);
    const { code, stderr, timedOut } = await result.exitPromise;

    expect(code).toBe(128);
    expect(stderr).toBe(LOCK_FAILURE);
    expect(timedOut).toBe(false);
  });

  it('waits for session stderr written after the exit event and before close', async () => {
    const child = new ControlledChild();
    const session = await nodeRunner(child).open({ command: 'git', args: [], maxStderrBytes: 4096 });
    const completion = observe(session.finished);
    child.stdout.end();

    child.emit('exit', 128, null);
    await turns();
    child.stderr.write(LOCK_FAILURE.slice(0, 20));
    await turns();
    expect(completion.settlements).toBe(0);

    child.stderr.end(LOCK_FAILURE.slice(20));
    child.emit('close', 128, null);
    const { code, stderr } = await session.finished;

    expect(code).toBe(128);
    expect(stderr).toBe(LOCK_FAILURE);
  });
});

describe('a Node command settles exactly once', () => {
  it('reports a spawn error once, whatever process events follow it', async () => {
    const child = new ControlledChild();
    const result = await nodeRunner(child).run({ command: 'git', args: [] });
    const completion = observe(result.exitPromise);
    const failure = new Error('spawn git ENOENT');

    child.emit('error', failure);
    child.emit('exit', 0, null);
    child.stdout.destroy();
    child.stderr.destroy();
    child.emit('close', 0, null);
    await result.exitPromise;
    await turns();

    expect(completion.settlements).toBe(1);
    expect(completion.value.error).toBe(failure);
    expect(completion.value.code).toBeNull();
    expect(completion.value.stderr).toContain('spawn git ENOENT');
  });

  it('keeps the exit status when an error follows the exit', async () => {
    const child = new ControlledChild();
    const result = await nodeRunner(child).run({ command: 'git', args: [] });
    const completion = observe(result.exitPromise);

    child.emit('exit', 128, null);
    child.emit('error', new Error('kill EPERM'));
    child.stdout.end();
    child.stderr.end(LOCK_FAILURE);
    child.emit('close', 128, null);
    await result.exitPromise;
    await turns();

    expect(completion.settlements).toBe(1);
    expect(completion.value.code).toBe(128);
    expect(completion.value.error).toBeUndefined();
    expect(completion.value.stderr).toBe(LOCK_FAILURE);
  });

  it('kills at the deadline, waits for the pipes to close, and still reports the timeout', async () => {
    // A pipe whose close is still in progress when the killed leader exits.
    let finishDestroy = null;
    const stderr = new Readable({
      read() {},
      destroy(error, done) {
        finishDestroy = () => done(error);
      },
    });
    const child = new ControlledChild({ stderr });
    const signals = [];
    const result = await nodeRunner(child, signals).run({ command: 'git', args: [], timeout: 1 });
    const completion = observe(result.exitPromise);

    await until(() => signals.length > 0 && finishDestroy !== null);
    child.emit('exit', null, 'SIGKILL');
    await turns();
    expect(completion.settlements).toBe(0);

    finishDestroy();
    child.emit('close', null, 'SIGKILL');
    await result.exitPromise;
    await turns();

    expect(signals).toEqual([[-UNUSED_PID, 'SIGKILL']]);
    expect(completion.settlements).toBe(1);
    expect(completion.value.timedOut).toBe(true);
    expect(completion.value.signal).toBe('SIGKILL');
    expect(completion.value.code).not.toBe(0);
  });
});

// Every runner (Node, Bun, Deno) completes through ProcessDeadline, with the
// leader's exit and one output view per pipe. This is the contract they share:
// completion waits for each pipe to end after the exit, so stderr collected
// from the view is whole when completion resolves.
describe('the shared completion contract keeps late stderr', () => {
  async function settlesWithLateStderr(makeOutput) {
    const { output, write, end } = makeOutput();
    let exit;
    const exited = new Promise((resolve) => {
      exit = resolve;
    });
    const stderrText = new BoundedTextCollector(4096).collect(output.stream);
    const settled = observe(
      ProcessDeadline.settle({
        exited,
        args: ['log'],
        stdout: { drained: Promise.resolve(), fail: () => {} },
        stderr: output,
        timeout: 60_000,
        onDeadline: () => {},
      })
    );

    exit({ code: 128, signal: null });
    await turns();
    write(LOCK_FAILURE.slice(0, 20));
    await turns();
    expect(settled.settlements).toBe(0);

    write(LOCK_FAILURE.slice(20));
    end();
    await until(() => settled.settlements > 0);
    expect(settled.value).toEqual({ code: 128, signal: null, timedOut: false });
    expect(await stderrText).toBe(LOCK_FAILURE);
  }

  it('on a Node stream view (Node)', async () => {
    await settlesWithLateStderr(() => {
      const pipe = new PassThrough();
      return {
        output: new StoppableNodeStream(pipe),
        write: (text) => pipe.write(text),
        end: () => pipe.end(),
      };
    });
  });

  it('on a Web stream view (Bun and Deno)', async () => {
    await settlesWithLateStderr(() => {
      let controller;
      const pipe = new ReadableStream({
        start(c) {
          controller = c;
        },
      });
      return {
        output: new StoppableWebStream(pipe),
        write: (text) => controller.enqueue(ENCODER.encode(text)),
        end: () => controller.close(),
      };
    });
  });
});

// Medium: real subprocesses on this runtime (Node, Bun or Deno, whichever runs
// the suite). Each child writes its diagnostics immediately before a nonzero
// exit, many at once, as concurrent compare-and-swap failures do.
describe('short failing commands never lose stderr', () => {
  const ROUNDS = 4;
  const CONCURRENT = 32;

  async function runAll(start) {
    for (let round = 0; round < ROUNDS; round += 1) {
      const completions = await Promise.all(
        Array.from({ length: CONCURRENT }, async (_, i) => {
          const { result, expected } = await start(round * CONCURRENT + i);
          await drain(result.stdoutStream);
          return { completion: await result.exitPromise, expected };
        })
      );
      for (const { completion, expected } of completions) {
        expect(completion.timedOut).toBe(false);
        expect(completion.code).not.toBe(0);
        expect(completion.stderr).toBe(expected);
      }
    }
  }

  it('keeps all of git stderr from concurrent failures', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbing-stderr-'));
    // The runner passes LANG and LC_* through; pin git's untranslated messages.
    const env = { LC_ALL: 'C' };
    const git = async (args) => {
      const result = await ShellRunner.run({ command: 'git', args, cwd: repo, env });
      await drain(result.stdoutStream);
      return { completion: await result.exitPromise };
    };
    try {
      await git(['init', '--quiet']);
      // A read that fails takes no lock, so every concurrent failure writes the
      // same diagnostic; a guarded update-ref would race on its lock file and
      // could legitimately report a different one.
      const failing = ['show-ref', '--verify', 'refs/stunts/missing'];
      // One failure alone is the baseline every concurrent failure must match.
      const { completion: alone } = await git(failing);
      expect(alone.code).not.toBe(0);
      expect(alone.stderr).toContain('refs/stunts/missing');

      await runAll(async () => ({
        result: await ShellRunner.run({ command: 'git', args: failing, cwd: repo, env }),
        expected: alone.stderr,
      }));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps stderr larger than one pipe write written just before exit', async () => {
    await runAll(async (n) => {
      // 8 KiB: more than PIPE_BUF, so it reaches the parent in several reads.
      const expected = `${n}:${'e'.repeat(8192)}\n`;
      return {
        result: await ShellRunner.run({
          command: 'sh',
          args: ['-c', 'printf "%s\\n" "$1" >&2; exit 128', 'sh', expected.slice(0, -1)],
        }),
        expected,
      };
    });
  });
});
