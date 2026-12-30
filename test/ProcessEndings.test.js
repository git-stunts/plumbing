import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import GitPlumbing, { CommandRetryPolicy } from '../index.js';
import ShellRunner from '../ShellRunner.js';
import ShellRunnerFactory from '../src/infrastructure/factories/ShellRunnerFactory.js';

// Medium: each case ends a real process on the runtime that runs the test.
// Oracle: git-stunts/plumbing#115. Several git commands use exit code 1 for
// "no", so `details.code` is a number only when the process itself exited with
// it. A stand-in program ends in the way the case needs.
const ARGS = ['symbolic-ref', '--quiet', 'HEAD'];
const LOCK = 'fatal: Unable to create index.lock';

/** A plumbing that runs the stand-in instead of git, and counts the attempts. */
function standIn(ending) {
  const attempts = [];
  const git = new GitPlumbing({
    runner: (options) => {
      attempts.push(options.args);
      return ShellRunner.run({ ...options, ...ending });
    },
  });
  return { git, attempts };
}

const sh = (script, timeout) => ({
  command: 'sh',
  args: ['-c', script],
  ...(timeout === undefined ? {} : { timeout }),
});

const rejectionOf = (promise) =>
  promise.then(
    (answer) => {
      throw new Error(`expected a rejection, got ${JSON.stringify(answer)}`);
    },
    (error) => error
  );

// Bounded: a stand-in that sleeps never finishes by itself.
const DEADLINES = [
  ['without output', sh('exec sleep 100000', 500), 'SIGKILL', ''],
  ['with output', sh('printf PART; exec sleep 100000', 1000), 'SIGKILL', 'PART'],
  // The leader exits with 0 at once; a helper holds the pipe until the deadline.
  ['after the leader exited with 0', sh('sleep 100000 & exit 0', 500), null, ''],
  ['after the leader exited with 1', sh('sleep 100000 & exit 1', 500), null, ''],
];

for (const method of ['execute', 'executeWithStatus']) {
  describe(`${method}() of a process that gave no exit code`, () => {
    for (const [name, ending, signal, stdout] of DEADLINES) {
      it(`has no code after a deadline ${name}`, async () => {
        const { git, attempts } = standIn(ending);

        const error = await rejectionOf(git[method]({ args: ARGS }));

        expect(error.message).toBe(`Git command timed out${signal ? ` (${signal})` : ''}`);
        expect(error.details).toMatchObject({ code: null, timedOut: true, signal, stdout });
        expect(attempts.length).toBe(1);
      });
    }

    it('has no code after a signal, and names the signal', async () => {
      for (const signal of ['KILL', 'TERM']) {
        const { git, attempts } = standIn(sh(`printf PART; echo "${LOCK}" >&2; kill -${signal} $$`));

        const error = await rejectionOf(git[method]({ args: ARGS }));

        expect(error.name).toBe('GitPlumbingError');
        expect(error.message).toBe(`Git command was killed by SIG${signal}`);
        expect(error.details).toMatchObject({ code: null, signal: `SIG${signal}`, stdout: 'PART' });
        expect(error.details.timedOut).toBeUndefined();
        expect(error.details.stderr).toContain(LOCK);
        // Lock text in stderr does not make a killed process a retry.
        expect(attempts.length).toBe(1);
      }
    });

    it('has no code when the program does not start, and keeps the cause', async () => {
      const { git, attempts } = standIn({ command: 'no-such-program-115', args: [] });

      const error = await rejectionOf(git[method]({ args: ARGS }));

      expect(error.name).toBe('GitPlumbingError');
      expect(error.message).toContain('no-such-program-115');
      expect(error.message).not.toMatch(/code \d/u);
      expect(typeof error.details.code).not.toBe('number');
      expect(error.details.originalError).toBeInstanceOf(Error);
      expect(attempts.length).toBe(1);
    });
  });
}

describe('a custom runner that reports a number for a process that gave no exit code', () => {
  // docs/CUSTOM_RUNNERS.md: the runner should report null; a number does not
  // become an answer of git, not even the 128 of a locked repository or a 0.
  const reporting = (completion) => {
    const attempts = [];
    const git = new GitPlumbing({
      runner: async ({ args }) => {
        attempts.push(args);
        return {
          stdoutStream: new ReadableStream({ start: (controller) => controller.close() }),
          exitPromise: Promise.resolve({ stderr: LOCK, timedOut: false, ...completion }),
        };
      },
    });
    return { git, attempts };
  };
  const cause = new Error('connection lost');

  for (const method of ['execute', 'executeWithStatus']) {
    for (const code of [0, 1, 128, 137, null, undefined]) {
      it(`${method}() rejects without a code when the runner reports ${code}`, async () => {
        for (const [completion, message] of [
          [{ code, signal: 'SIGKILL' }, 'Git command was killed by SIGKILL'],
          [{ code, error: cause }, 'Git command gave no exit code: connection lost'],
          [{ code, timedOut: true }, 'Git command timed out'],
        ]) {
          const { git, attempts } = reporting(completion);

          const error = await rejectionOf(git[method]({ args: ARGS }));

          expect(error.message).toBe(message);
          expect(error.details.code).toBeNull();
          expect(error.details.signal).toBe(completion.signal ?? null);
          expect(error.details.originalError).toBe(completion.error);
          expect(attempts.length).toBe(1);
        }
      });
    }

    it(`${method}() rejects when the runner reports no code and no reason`, async () => {
      for (const code of [null, undefined]) {
        const error = await rejectionOf(reporting({ code }).git[method]({ args: ARGS }));

        expect(error.message).toBe('Git command gave no exit code');
        expect(error.details.code).toBeNull();
      }
    });
  }

  it('executeWithStatus() still gives the status of a process that exited', async () => {
    for (const code of [0, 1, 128]) {
      expect((await reporting({ code, signal: null }).git.executeWithStatus({ args: ARGS })).status).toBe(code);
    }
  });
});

describe('a command whose working directory is gone', () => {
  it('does not start, so it has no status', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'plumbing-gone-'));
    const git = new GitPlumbing({ runner: ShellRunner.run, cwd: directory });
    rmSync(directory, { recursive: true });

    for (const method of ['execute', 'executeWithStatus']) {
      const error = await rejectionOf(git[method]({ args: ARGS }));

      expect(typeof error.details.code).not.toBe('number');
      expect(error.details.originalError).toBeInstanceOf(Error);
    }
  });
});

describe('execute() of a process that did not start', () => {
  it('reports the code as null on every runtime', async () => {
    const { git } = standIn({ command: 'no-such-program-115', args: [] });

    expect((await rejectionOf(git.execute({ args: ARGS }))).details.code).toBeNull();
  });
});

describe('a process that gave an exit code', () => {
  let directory;
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'plumbing-endings-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('keeps the 1 and the 128 of git', async () => {
    const git = await GitPlumbing.createDefault({ cwd: directory });
    const outside = await rejectionOf(git.execute({ args: ['rev-parse', 'HEAD'] }));
    expect(outside.message).toBe('Git command failed with code 128');
    expect(outside.details.code).toBe(128);
    expect(outside.details.signal).toBeNull();

    await git.execute({ args: ['init', '-q'] });
    const missing = ['rev-parse', '--verify', '--quiet', 'refs/heads/none'];
    const no = await rejectionOf(git.execute({ args: missing }));
    expect(no.message).toBe('Git command failed with code 1');
    expect(no.details.code).toBe(1);
    expect(await git.executeWithStatus({ args: missing })).toMatchObject({ stdout: '', status: 1 });
  });

  it('keeps a code above 128 that the process itself gave', async () => {
    // A shell exits with 137 when its own child was killed: it is the shell's answer.
    const { git } = standIn(sh('exit 137'));

    expect((await rejectionOf(git.execute({ args: ARGS }))).details.code).toBe(137);
  });

  it('still retries a locked repository', async () => {
    const { git, attempts } = standIn(sh(`echo "${LOCK}" >&2; exit 128`));
    const retryPolicy = new CommandRetryPolicy({ maxAttempts: 3, initialDelayMs: 1 });

    const error = await rejectionOf(git.execute({ args: ARGS, retryPolicy }));

    expect(error.name).toBe('GitRepositoryLockedError');
    expect(attempts.length).toBe(3);
  });
});

describe('the result of the built-in runner', () => {
  const run = async (ending) => await (await ShellRunner.run({ ...ending })).exitPromise;

  it('has a null code without an exit code of the process', async () => {
    expect(await run(sh('exec sleep 100000', 500))).toMatchObject({ code: null, signal: 'SIGKILL', timedOut: true });
    expect(await run(sh('sleep 100000 & exit 0', 500))).toMatchObject({ code: null, signal: null, timedOut: true });
    expect(await run(sh('kill -KILL $$'))).toMatchObject({ code: null, signal: 'SIGKILL', timedOut: false });
    expect(await run(sh('exit 3'))).toMatchObject({ code: 3, signal: null, timedOut: false });
  });
});

describe('a session whose process gave no exit code', () => {
  const session = (ending) => ShellRunner.open({ maxStderrBytes: 1024, ...ending });

  it('has a null code after a deadline, a termination and a signal', async () => {
    const late = await session(sh('exec sleep 100000', 500));
    expect(await late.finished).toMatchObject({ code: null, signal: 'SIGKILL', timedOut: true });

    const terminated = await session(sh('exec sleep 100000'));
    terminated.terminate();
    expect(await terminated.finished).toMatchObject({ code: null, signal: 'SIGTERM', terminated: true });

    const killed = await session(sh('kill -KILL $$'));
    expect(await killed.finished).toMatchObject({ code: null, signal: 'SIGKILL', timedOut: false });
  });

  it('has a null code and the cause when the program does not start', async () => {
    const result = await (await session({ command: 'no-such-program-115', args: [] })).finished;

    expect(result.code).toBeNull();
    expect(result.error).toBeInstanceOf(Error);
  });

  it('names the ending, and not a code, in the error of a typed session', async () => {
    const { runner, sessionRunner } = ShellRunnerFactory.createPorts();
    const git = new GitPlumbing({
      runner,
      sessionRunner: (options) => sessionRunner({ ...options, ...sh('cat >/dev/null; kill -KILL $$') }),
    });
    for (const open of ['openMktreeSession', 'openCatFileSession', 'openUpdateRefSession', 'openFastImportSession']) {
      const typed = await git[open]();
      const error = await rejectionOf(typed.close());

      expect(error.message).toContain('was killed by SIGKILL');
      expect(error.details.result.code).toBeNull();
    }
  });
});
