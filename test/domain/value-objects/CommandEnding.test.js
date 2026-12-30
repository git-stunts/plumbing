import CommandEnding from '../../../src/domain/value-objects/CommandEnding.js';

// Oracle: git-stunts/plumbing#115.
describe('CommandEnding', () => {
  const failure = new Error('spawn git ENOENT');

  it('keeps the code of a process that exited', () => {
    for (const code of [0, 1, 128, 137]) {
      const ending = new CommandEnding({ code, signal: null, timedOut: false });

      expect(ending.code).toBe(code);
      expect(ending.succeeded).toBe(code === 0);
      expect(ending.describe()).toBe(`exited ${code}`);
    }
  });

  it('has no code, and says why, for every other ending', () => {
    for (const [completion, description] of [
      [{ timedOut: true }, 'timed out'],
      [{ timedOut: true, signal: 'SIGKILL' }, 'timed out (SIGKILL)'],
      [{ signal: 'SIGTERM' }, 'was killed by SIGTERM'],
      [{ error: failure }, 'gave no exit code: spawn git ENOENT'],
      [{ error: 'refused' }, 'gave no exit code: refused'],
    ]) {
      for (const code of [0, 1, null]) {
        const ending = new CommandEnding({ code, ...completion });

        expect(ending.code).toBeNull();
        expect(ending.succeeded).toBe(false);
        expect(ending.describe()).toBe(description);
      }
    }
    expect(new CommandEnding({ code: '0' }).describe()).toBe('gave no exit code');
  });

  it('reads only true as a deadline and only a name as a signal', () => {
    expect(new CommandEnding({ code: 0, timedOut: 'yes', signal: '', error: null }).succeeded).toBe(true);
  });

  it('keeps the exit code of a session beside an input error', () => {
    expect(CommandEnding.ofSession({ code: 128, error: failure }).describe()).toBe('exited 128');
    expect(CommandEnding.ofSession({ code: null, error: failure }).describe()).toBe(
      'gave no exit code: spawn git ENOENT'
    );
    expect(CommandEnding.ofSession({ code: 1, signal: 'SIGKILL' }).code).toBeNull();
  });
});
