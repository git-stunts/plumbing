import GitPlumbing, { GitPlumbingError } from '../index.js';
import { loadErrorsCopy } from './support/load-errors-copy.js';

// Medium: injected runners that fail before any process starts.
// Oracle: git-stunts/plumbing#70. A runner built against another installed
// copy of plumbing raises that copy's errors; plumbing passes them through
// instead of wrapping them in a GitPlumbingError of its own.
describe('plumbing errors from another copy of plumbing', () => {
  let foreign;

  beforeEach(async () => {
    const copy = await loadErrorsCopy();
    foreign = new copy.GitRepositoryLockedError('locked', 'runner');
  });

  it('passes a runner error through executeStream', async () => {
    const plumbing = new GitPlumbing({ runner: async () => { throw foreign; } });
    const error = await plumbing.executeStream({ args: ['rev-parse', 'HEAD'] }).catch((caught) => caught);
    expect(error).toBe(foreign);
  });

  it('passes a session runner error through openSession', async () => {
    const plumbing = new GitPlumbing({
      runner: async () => { throw new Error('unused'); },
      sessionRunner: async () => { throw foreign; },
    });
    const error = await plumbing.openSession({ args: ['cat-file', '--batch'] }).catch((caught) => caught);
    expect(error).toBe(foreign);
  });

  it('still wraps a runner error that is not a plumbing error', async () => {
    const cause = new Error('spawn failed');
    const plumbing = new GitPlumbing({ runner: async () => { throw cause; } });
    const error = await plumbing.executeStream({ args: ['rev-parse', 'HEAD'] }).catch((caught) => caught);
    expect(error).toBeInstanceOf(GitPlumbingError);
    expect(error.details.originalError).toBe(cause);
  });
});
