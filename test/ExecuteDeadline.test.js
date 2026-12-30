import GitPlumbing from '../index.js';

// Medium: injected in-memory runners, so what the runner reports is certain
// and no process starts.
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
    it(`rejects with the timeout error when the exit code is ${code}`, async () => {
      let runs = 0;
      const git = new GitPlumbing({
        runner: async () => {
          runs += 1;
          return completedWith({ code, timedOut: true });
        },
      });

      const outcome = await outcomeOf(git.execute({ args: ['cat-file', 'blob', 'HEAD'] }));

      expect(outcome.stdout).toBeUndefined();
      expect(outcome.message).toBe(`Git command timed out (code ${code})`);
      expect(outcome.details).toMatchObject({ timedOut: true, code, stdout: PREFIX });
      expect(runs).toBe(1);
    });
  }

  it('returns the output when the exit code is 0 and timedOut is false or absent', async () => {
    for (const completion of [{ code: 0, timedOut: false }, { code: 0 }]) {
      const git = new GitPlumbing({ runner: async () => completedWith(completion) });

      expect(await git.execute({ args: ['cat-file', 'blob', 'HEAD'] })).toBe(PREFIX);
    }
  });
});
