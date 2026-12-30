import ExecutionOrchestrator from '../../../src/domain/services/ExecutionOrchestrator.js';
import CommandRetryPolicy from '../../../src/domain/value-objects/CommandRetryPolicy.js';
import GitPlumbingError from '../../../src/domain/errors/GitPlumbingError.js';
import GitErrorClassifier from '../../../src/domain/services/GitErrorClassifier.js';
import GitRepositoryLockedError from '../../../src/domain/errors/GitRepositoryLockedError.js';
import ControlledClock from '../../support/controlled-clock.js';

describe('ExecutionOrchestrator', () => {
  it('aborts retries if backoff would exceed totalTimeout', async () => {
    // Mock classifier to always return a retryable error
    const classifier = new GitErrorClassifier();
    const orchestrator = new ExecutionOrchestrator({ classifier });
    
    const policy = new CommandRetryPolicy({
      maxAttempts: 3,
      initialDelayMs: 500, // Delay for 2nd retry
      totalTimeout: 600    // Short total timeout
    });

    let attempts = 0;
    const execute = async () => {
      attempts++;
      return { 
        stdout: '', 
        result: { code: 128, stderr: "fatal: Unable to create '/repo/.git/index.lock': File exists." } 
      };
    };

    let error;
    try {
      await orchestrator.orchestrate({
        execute,
        retryPolicy: policy,
        args: ['test'],
        traceId: 'trace'
      });
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(GitRepositoryLockedError);
    // With getDelay(attempt):
    // Attempt 1 fails. backoff = getDelay(1) = 0. 0 < 600. Proceeds to Attempt 2.
    // Attempt 2 fails. backoff = getDelay(2) = 500. elapsed + 500 > 600. Aborts.
    expect(attempts).toBe(2);
  });
});
describe('ExecutionOrchestrator and the retry budget', () => {
  // Oracle: git-stunts/plumbing#104. totalTimeout decides only whether another
  // attempt may start; an attempt that ended keeps its outcome. Until 4.0.0-rc.1
  // a success that ended after the budget threw "Total operation timeout
  // exceeded", and a test here recorded that as intended: a caller then saw a
  // failure for a command that had taken effect, and could run it again.
  //
  // Medium: controlled time. Each attempt takes the milliseconds it is given,
  // and each backoff timer wakes when the test says so.
  const BUDGET = 200;
  const LOCKED = { code: 128, stderr: "fatal: Unable to create '/repo/.git/index.lock': File exists." };
  const FAILED = { code: 1, stderr: 'fatal: no' };
  const OK = { code: 0, stderr: '' };
  const BOUNDARY = [
    ['before', BUDGET - 1],
    ['at', BUDGET],
    ['after', BUDGET + 1],
  ];
  let clock;

  beforeEach(() => {
    clock = new ControlledClock();
  });

  afterEach(() => {
    clock.restore();
  });

  /** Runs the attempts, each `[milliseconds, result]`, and reports the outcome and each start. */
  async function run(attempts, policy = {}) {
    const starts = [];
    const outcome = await new ExecutionOrchestrator()
      .orchestrate({
        execute: async () => {
          const [takes, result] = attempts[starts.length];
          starts.push(clock.now);
          clock.advance(takes);
          return { stdout: `output ${starts.length}\n`, result };
        },
        retryPolicy: new CommandRetryPolicy({
          maxAttempts: 3,
          initialDelayMs: 50, // the backoff before attempt 3 is 100 ms; before attempt 2, none
          totalTimeout: BUDGET,
          ...policy,
        }),
        args: ['repack'],
        traceId: 'trace',
      })
      .then(
        (stdout) => ({ stdout }),
        (error) => ({ error })
      );
    return { ...outcome, starts };
  }

  for (const [when, takes] of BOUNDARY) {
    it(`returns the output of a success that ends ${when} the budget, from one run`, async () => {
      const { stdout, starts } = await run([[takes, OK]]);

      expect(stdout).toBe('output 1');
      expect(starts).toEqual([0]);
    });

    it(`keeps the classified error of a failure that ends ${when} the budget`, async () => {
      const { error, starts } = await run([[takes, FAILED]]);

      expect(error).toBeInstanceOf(GitPlumbingError);
      expect(error.message).toBe('Git command failed with code 1');
      expect(error.details).toMatchObject({ code: 1, stderr: 'fatal: no' });
      expect(starts).toEqual([0]);
    });

    it(`keeps the outcome of a single allowed attempt that ends ${when} the budget`, async () => {
      const success = await run([[takes, OK]], { maxAttempts: 1 });
      expect(success.stdout).toBe('output 1');

      const locked = await run([[takes, LOCKED]], { maxAttempts: 1 });
      expect(locked.error).toBeInstanceOf(GitRepositoryLockedError);
      expect(locked.starts.length).toBe(1);
    });

    it(`reports timedOut with exit code 0 as a timeout when it ends ${when} the budget`, async () => {
      const { stdout, error, starts } = await run([[takes, { ...OK, timedOut: true }]]);

      expect(stdout).toBeUndefined();
      expect(error.message).toBe('Git command timed out');
      expect(error.details).toMatchObject({ timedOut: true, stdout: 'output 1\n' });
      expect(starts).toEqual([0]);
    });
  }

  it('retries a locked repository that answers before the cutoff', async () => {
    const { stdout, starts } = await run([[BUDGET - 1, LOCKED], [0, OK]]);

    expect(stdout).toBe('output 2');
    expect(starts).toEqual([0, BUDGET - 1]);
  });

  it('starts no retry when the locked attempt ends at or after the cutoff', async () => {
    for (const takes of [BUDGET, BUDGET + 1]) {
      const { error, starts } = await run([[takes, LOCKED], [0, OK]]);

      expect(error).toBeInstanceOf(GitRepositoryLockedError);
      expect(starts.length).toBe(1);
    }
  });

  it('waits out a backoff that ends before the cutoff', async () => {
    const { stdout, starts } = await run([[0, LOCKED], [99, LOCKED], [0, OK]]);

    expect(stdout).toBe('output 3');
    expect(starts).toEqual([0, 0, BUDGET - 1]);
  });

  it('starts no retry, and does not wait, when the backoff reaches the cutoff', async () => {
    const { error, starts } = await run([[0, LOCKED], [100, LOCKED], [0, OK]]);

    expect(error).toBeInstanceOf(GitRepositoryLockedError);
    expect(starts).toEqual([0, 0]);
    expect(clock.delays).toEqual([0]);
  });

  it('counts the budget from the start of the call, not of the last attempt', async () => {
    // Attempt 2 ends at 200 but ran for only 80 of the 200 ms itself.
    const { error, starts } = await run([[120, LOCKED], [80, LOCKED], [0, OK]]);

    expect(error).toBeInstanceOf(GitRepositoryLockedError);
    expect(starts).toEqual([0, 120]);
    expect(clock.delays).toEqual([0]);
  });

  it('counts a late wake from the start of the call, not of the last attempt', async () => {
    // Attempt 2 starts at 60; its 100 ms backoff would end at 160 but wakes at 200.
    clock.timerLateness = 40;
    const { error, starts } = await run([[20, LOCKED], [0, LOCKED], [0, OK]]);

    expect(error).toBeInstanceOf(GitRepositoryLockedError);
    expect(starts).toEqual([0, 60]);
    expect(clock.now).toBe(BUDGET);
  });

  it('starts no retry when the backoff timer wakes at or after the cutoff', async () => {
    for (const elapsed of [BUDGET, BUDGET + 1]) {
      clock.timerLateness = elapsed;
      const { error, starts } = await run([[0, LOCKED], [0, OK]]);

      expect(error).toBeInstanceOf(GitRepositoryLockedError);
      expect(starts.length).toBe(1);
    }
  });

  it('starts a retry when the backoff timer wakes late but before the cutoff', async () => {
    clock.timerLateness = BUDGET - 1;
    const { stdout, starts } = await run([[0, LOCKED], [0, OK]]);

    expect(stdout).toBe('output 2');
    expect(starts).toEqual([0, BUDGET - 1]);
  });

  it('returns the output of a retry that starts within the budget and ends after it', async () => {
    const { stdout, starts } = await run([[0, LOCKED], [BUDGET * 10, OK]]);

    expect(stdout).toBe('output 2');
    expect(starts.length).toBe(2);
  });

  it('never stops retrying for time when the budget is disabled', async () => {
    const { stdout, starts } = await run(
      [[BUDGET * 10, LOCKED], [BUDGET * 10, LOCKED], [BUDGET * 10, OK]],
      { totalTimeout: 0 }
    );

    expect(stdout).toBe('output 3');
    expect(starts).toEqual([0, BUDGET * 10, BUDGET * 20 + 100]);
  });
});

describe('ExecutionOrchestrator after a deadline', () => {
  // Oracle: git-stunts/plumbing#30 review. The runner reports a command it
  // stopped at its deadline with timedOut: true; the error must say so rather
  // than present the kill's exit code as git's own failure.
  it('reports a command stopped at its deadline as timed out', async () => {
    const orchestrator = new ExecutionOrchestrator();
    const execute = async () => ({
      stdout: '',
      result: { code: 137, stderr: '', signal: 'SIGKILL', timedOut: true },
    });

    const error = await orchestrator
      .orchestrate({
        execute,
        retryPolicy: CommandRetryPolicy.default(),
        args: ['fetch'],
        traceId: 'trace',
      })
      .then(
        () => null,
        (failure) => failure
      );

    expect(error.message).toMatch(/timed out/u);
    expect(error.details).toMatchObject({ timedOut: true, code: null, signal: 'SIGKILL' });
  });
});

describe('ExecutionOrchestrator across package copies', () => {
  // Oracle: git-stunts/plumbing#70. An error a runner built against another
  // copy of plumbing raises is passed through, not wrapped.
  it('passes through an error from another copy of plumbing', async () => {
    const { loadErrorsCopy } = await import('../../support/load-errors-copy.js');
    const copy = await loadErrorsCopy();
    const foreign = new copy.GitObjectMissingError('deadbeef', 'runner');
    const orchestrator = new ExecutionOrchestrator();
    const error = await orchestrator
      .orchestrate({
        execute: async () => { throw foreign; },
        retryPolicy: new CommandRetryPolicy({ maxAttempts: 1 }),
        args: ['cat-file'],
        traceId: 'trace',
      })
      .catch((caught) => caught);
    expect(error).toBe(foreign);
  });

  it('still wraps an error that is not a plumbing error', async () => {
    const cause = Object.assign(new Error('spawn failed'), { code: 'GIT_OBJECT_MISSING' });
    const orchestrator = new ExecutionOrchestrator();
    const error = await orchestrator
      .orchestrate({
        execute: async () => { throw cause; },
        retryPolicy: new CommandRetryPolicy({ maxAttempts: 1 }),
        args: ['cat-file'],
        traceId: 'trace',
      })
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(GitPlumbingError);
    expect(error.details.originalError).toBe(cause);
  });
});
