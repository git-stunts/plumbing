import GitErrorClassifier from '../../../src/domain/services/GitErrorClassifier.js';
import GitRepositoryLockedError from '../../../src/domain/errors/GitRepositoryLockedError.js';
import GitPlumbingError from '../../../src/domain/errors/GitPlumbingError.js';

describe('GitErrorClassifier', () => {
  const classifier = new GitErrorClassifier();
  const baseOptions = {
    args: ['rev-parse', 'HEAD'],
    traceId: 'test-trace',
    latency: 100,
    operation: 'test-op'
  };

  it('classifies index.lock as a locked error', () => {
    const error = classifier.classify({
      ...baseOptions,
      code: 128,
      stderr: 'fatal: Unable to create \'/path/to/.git/index.lock\': File exists.'
    });

    expect(error).toBeInstanceOf(GitRepositoryLockedError);
    expect(classifier.isRetryable(error)).toBe(true);
  });

  it('classifies other .lock files as locked errors', () => {
    const error = classifier.classify({
      ...baseOptions,
      code: 128,
      stderr: 'fatal: Unable to create \'/path/to/.git/refs/heads/main.lock\': File exists.'
    });

    expect(error).toBeInstanceOf(GitRepositoryLockedError);
  });

  it('allows injecting custom rules via constructor', () => {
    class CustomError extends Error { constructor(msg) { super(msg); this.name = 'CustomError'; } }
    
    const customClassifier = new GitErrorClassifier({
      customRules: [{
        test: (code, _stderr) => code === 42,
        create: (_opts) => new CustomError('Meaning of life error')
      }]
    });

    const error = customClassifier.classify({
      ...baseOptions,
      code: 42,
      stderr: 'The universe exploded'
    });

    expect(error.name).toBe('CustomError');
    expect(error.message).toBe('Meaning of life error');
  });

  it('gives a custom rule the signal, and no code, of a killed command', () => {
    const seen = [];
    const customClassifier = new GitErrorClassifier({
      customRules: [{
        test: (code, stderr, signal) => {
          seen.push([code, stderr, signal]);
          return signal === 'SIGKILL';
        },
        create: ({ code, signal, operation }) => new GitRepositoryLockedError(`${code} ${signal}`, operation),
      }],
    });

    const error = customClassifier.classify({ ...baseOptions, code: 137, signal: 'SIGKILL', stderr: 'gone' });

    expect(seen).toEqual([[null, 'gone', 'SIGKILL']]);
    expect(error.message).toBe('null SIGKILL');
    expect(customClassifier.isRetryable(error)).toBe(true);
  });

  it('classifies generic failures as GitPlumbingError', () => {
    const error = classifier.classify({
      ...baseOptions,
      code: 1,
      stderr: "error: unknown option `foo'"
    });

    expect(error).toBeInstanceOf(GitPlumbingError);
    expect(error).not.toBeInstanceOf(GitRepositoryLockedError);
    expect(classifier.isRetryable(error)).toBe(false);
  });

  it('classifies code 128 without lock message as GitPlumbingError', () => {
    const error = classifier.classify({
      ...baseOptions,
      code: 128,
      stderr: 'fatal: not a git repository'
    });

    expect(error).toBeInstanceOf(GitPlumbingError);
    expect(error).not.toBeInstanceOf(GitRepositoryLockedError);
  });
});

describe('GitErrorClassifier across package copies', () => {
  // Oracle: git-stunts/plumbing#70. A custom rule built against another copy
  // of plumbing creates that copy's lock error; it is still retried.
  it('retries a lock error from another copy of plumbing', async () => {
    const { loadErrorsCopy } = await import('../../support/load-errors-copy.js');
    const copy = await loadErrorsCopy();
    const classifier = new GitErrorClassifier({
      customRules: [{
        test: () => true,
        create: ({ operation }) => new copy.GitRepositoryLockedError('locked', operation),
      }],
    });
    const error = classifier.classify({
      code: 128, stderr: 'index.lock', args: [], traceId: 't', latency: 0, operation: 'op',
    });
    expect(error).not.toBeInstanceOf(GitRepositoryLockedError);
    expect(classifier.isRetryable(error)).toBe(true);
  });

  it('does not retry an error that merely copies the lock code', () => {
    const classifier = new GitErrorClassifier();
    expect(classifier.isRetryable({ code: 'GIT_REPOSITORY_LOCKED' })).toBe(false);
    expect(classifier.isRetryable(null)).toBe(false);
  });
});

describe('GitErrorClassifier lock retry by class or code', () => {
  // Oracle: Baker Street F-9 on git-stunts/plumbing#87. A subclass of this
  // copy's lock error that sets its own code was retried before codes existed.
  it('still retries a lock error subclass that sets its own code', () => {
    class AppLockedError extends GitRepositoryLockedError {
      constructor(message, operation) {
        super(message, operation);
        this.code = 'APP_LOCKED';
      }
    }
    expect(new GitErrorClassifier().isRetryable(new AppLockedError('locked', 'op'))).toBe(true);
  });
});
