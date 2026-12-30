import GitPlumbing, { CommandRetryPolicy, InvalidArgumentError } from '../index.js';
import ShellRunner from '../ShellRunner.js';

// Medium: injected in-memory runners, so what the runner reports is certain
// and no process starts. The last test of the timeout option and of
// executeWithStatus() runs a real process.
const PREFIX = 'PART';

/** The result of a command that wrote PREFIX and then completed as given. */
function completedWith(completion) {
  return {
    stdoutStream: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(PREFIX));
        controller.close();
      },
    }),
    exitPromise: Promise.resolve({ stderr: '', ...completion }),
  };
}

/** Settles a call to its answer or its error, so either can be asserted. */
function outcomeOf(promise) {
  return promise.then(
    (stdout) => ({ stdout }),
    (error) => error
  );
}

describe('execute() of a runner that reports timedOut', () => {
  // Oracle: git-stunts/plumbing#98. A command stopped at its deadline did not
  // finish, so its output is a prefix, whatever exit code the runner reports.
  for (const code of [0, 1]) {
    it(`rejects with the timeout error when the runner reports exit code ${code}`, async () => {
      let runs = 0;
      const git = new GitPlumbing({
        runner: async () => {
          runs += 1;
          return completedWith({ code, timedOut: true });
        },
      });

      const outcome = await outcomeOf(git.execute({ args: ['cat-file', 'blob', 'HEAD'] }));

      expect(outcome.stdout).toBeUndefined();
      expect(outcome.message).toBe('Git command timed out');
      expect(outcome.details).toMatchObject({ timedOut: true, code: null, stdout: PREFIX });
      expect(runs).toBe(1);
    });
  }

  // docs/CUSTOM_RUNNERS.md: only the boolean `true` counts.
  it('returns the output when the exit code is 0 and timedOut is anything but true', async () => {
    for (const completion of [{ code: 0, timedOut: false }, { code: 0 }, { code: 0, timedOut: 'yes' }, { code: 0, timedOut: 1 }]) {
      const git = new GitPlumbing({ runner: async () => completedWith(completion) });

      expect(await git.execute({ args: ['cat-file', 'blob', 'HEAD'] })).toBe(PREFIX);
    }
  });
});

describe('the timeout option of execute() and executeStream()', () => {
  // Oracle: git-stunts/plumbing#103. The option is the deadline of each
  // attempt's process. The runner receives it on every attempt, a call without
  // it keeps the default, and it leaves the retry policy alone.
  const ARGS = ['repack', '--geometric=2', '-d'];
  const DEFAULT_TIMEOUT = 120000;
  // The longest delay a JavaScript timer can wait; Node fires a longer one after 1 ms.
  const LONGEST_TIMEOUT = 2147483647;
  const LOCKED = { code: 128, stderr: "fatal: Unable to create '/repo/.git/index.lock': File exists." };
  const OK = { code: 0 };

  /** A plumbing whose runner records each deadline and answers in order, repeating the last answer. */
  function recording(...completions) {
    const timeouts = [];
    const runner = async ({ timeout }) => {
      timeouts.push(timeout);
      return completedWith(completions[Math.min(timeouts.length, completions.length) - 1]);
    };
    return { git: new GitPlumbing({ runner }), timeouts };
  }

  for (const method of ['execute', 'executeStream']) {
    it(`${method}() hands the runner a shorter and a longer deadline, and later calls the default`, async () => {
      const { git, timeouts } = recording(OK);

      await git[method]({ args: ARGS, timeout: 5 });
      await git[method]({ args: ARGS });
      await git[method]({ args: ARGS, timeout: 3600000 });
      await git[method]({ args: ARGS, timeout: undefined });

      expect(timeouts).toEqual([5, DEFAULT_TIMEOUT, 3600000, DEFAULT_TIMEOUT]);
    });

    it(`${method}() refuses an invalid deadline before a process starts`, async () => {
      const { git, timeouts } = recording(OK);

      for (const timeout of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1000', null]) {
        const error = await outcomeOf(git[method]({ args: ARGS, timeout }));

        expect(error).toBeInstanceOf(InvalidArgumentError);
        expect(error.message).toBe('timeout must be a positive integer');
        expect(error.operation).toBe(`GitPlumbing.${method}`);
        expect(error.details).toEqual({ timeout });
      }
      expect(timeouts).toEqual([]);
    });

    it(`${method}() accepts the longest deadline a timer can wait and refuses the next integer`, async () => {
      const { git, timeouts } = recording(OK);

      await git[method]({ args: ARGS, timeout: LONGEST_TIMEOUT });
      const error = await outcomeOf(git[method]({ args: ARGS, timeout: LONGEST_TIMEOUT + 1 }));

      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error.message).toBe('timeout must be at most 2147483647');
      expect(error.operation).toBe(`GitPlumbing.${method}`);
      expect(error.details).toEqual({ timeout: LONGEST_TIMEOUT + 1 });
      expect(timeouts).toEqual([LONGEST_TIMEOUT]);
    });
  }

  it('hands the same deadline to every attempt', async () => {
    const { git, timeouts } = recording(LOCKED, LOCKED, OK);

    const stdout = await git.execute({
      args: ARGS,
      timeout: 5,
      retryPolicy: new CommandRetryPolicy({ initialDelayMs: 1 }),
    });

    expect(stdout).toBe(PREFIX);
    expect(timeouts).toEqual([5, 5, 5]);
  });

  it('leaves the retry policy unchanged', async () => {
    for (const timeout of [1, 3600000]) {
      const { git, timeouts } = recording(LOCKED);
      const retryPolicy = new CommandRetryPolicy({ maxAttempts: 2, initialDelayMs: 1 });
      const before = retryPolicy.toJSON();

      const error = await outcomeOf(git.execute({ args: ARGS, timeout, retryPolicy }));

      expect(error.name).toBe('GitRepositoryLockedError');
      expect(timeouts).toEqual([timeout, timeout]);
      expect(retryPolicy.toJSON()).toEqual(before);
    }
  });

  // Bounded: the stand-in never finishes, so only the caller's deadline can end
  // it, and the default would outlast this test. What arrives before the
  // deadline depends on scheduling, so only the outcome is asserted.
  it('stops a real process at the deadline and rejects with the timeout error', async () => {
    const git = new GitPlumbing({
      runner: (options) =>
        ShellRunner.run({
          ...options,
          command: 'sh',
          args: ['-c', `printf ${PREFIX}; exec sleep 100000`],
        }),
    });

    const outcome = await outcomeOf(git.execute({ args: ARGS, timeout: 1000 }));

    expect(outcome.stdout).toBeUndefined();
    expect(outcome.name).toBe('GitPlumbingError');
    expect(outcome.message).toMatch(/^Git command timed out/u);
    expect(outcome.details.timedOut).toBe(true);
  });
});

describe('executeWithStatus() of a command stopped at its deadline', () => {
  // Oracle: git-stunts/plumbing#105. A status answers how a command ended. A
  // command stopped at its deadline did not end by itself, so it has none: the
  // call rejects as execute() does, whatever exit code the runner reports.
  const ARGS = ['cat-file', 'blob', 'HEAD'];

  for (const code of [0, 1]) {
    it(`rejects with the timeout error when the runner reports exit code ${code}`, async () => {
      const git = new GitPlumbing({
        runner: async () => completedWith({ code, signal: 'SIGKILL', stderr: 'diagnostics', timedOut: true }),
      });

      const outcome = await outcomeOf(git.executeWithStatus({ args: ARGS }));

      expect(outcome.name).toBe('GitPlumbingError');
      expect(outcome.message).toBe('Git command timed out (SIGKILL)');
      expect(outcome.operation).toBe('GitPlumbing.executeWithStatus');
      expect(outcome.details).toMatchObject({
        args: ARGS,
        timedOut: true,
        code: null,
        signal: 'SIGKILL',
        stdout: PREFIX,
        stderr: 'diagnostics',
      });
      expect(outcome.details.originalError).toBeUndefined();
    });
  }

  it('returns the output and the status of a command that completed', async () => {
    for (const completion of [{ code: 0 }, { code: 3 }, { code: 3, timedOut: false }, { code: 0, timedOut: 'yes' }]) {
      const git = new GitPlumbing({ runner: async () => completedWith(completion) });

      const { stdout, status } = await git.executeWithStatus({ args: ARGS });

      expect({ stdout, status }).toEqual({ stdout: PREFIX, status: completion.code });
    }
  });

  // Bounded: the stand-in never finishes, so only the deadline can end it.
  it('rejects when a built-in runner stops a real process at its deadline', async () => {
    const git = new GitPlumbing({
      runner: (options) =>
        ShellRunner.run({
          ...options,
          command: 'sh',
          args: ['-c', `printf ${PREFIX}; exec sleep 100000`],
          timeout: 1000,
        }),
    });

    const outcome = await outcomeOf(git.executeWithStatus({ args: ARGS }));

    expect(outcome.name).toBe('GitPlumbingError');
    expect(outcome.message).toMatch(/^Git command timed out/u);
    expect(outcome.details.timedOut).toBe(true);
  });
});
