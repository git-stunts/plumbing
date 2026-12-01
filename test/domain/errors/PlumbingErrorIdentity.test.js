import * as errorsSubpath from '../../../errors.js';
import * as packageRoot from '../../../index.js';
import GitErrorClassifier from '../../../src/domain/services/GitErrorClassifier.js';
import { loadErrorsCopy } from '../../support/load-errors-copy.js';

const {
  GitPlumbingError,
  GitObjectMissingError,
  isPlumbingError,
  PlumbingErrorCode,
} = errorsSubpath;

const BRAND = Symbol.for('@git-stunts/plumbing/error');

// The public contract: one code per class, never renamed or reused.
const EXPECTED_CODES = {
  GitPlumbingError: 'GIT_PLUMBING_ERROR',
  GitObjectMissingError: 'GIT_OBJECT_MISSING',
  GitRepositoryLockedError: 'GIT_REPOSITORY_LOCKED',
  GitProtocolError: 'GIT_PROTOCOL_ERROR',
  InvalidArgumentError: 'INVALID_ARGUMENT',
  InvalidGitObjectTypeError: 'INVALID_GIT_OBJECT_TYPE',
  ProhibitedFlagError: 'PROHIBITED_FLAG',
  ValidationError: 'VALIDATION_ERROR',
  UnsupportedCapabilityError: 'UNSUPPORTED_CAPABILITY',
  UnreadOutputLimitError: 'UNREAD_OUTPUT_LIMIT_EXCEEDED',
  SessionTerminatedError: 'SESSION_TERMINATED',
};

// The six classes that put a code in `details` before 4.0.0.
const DETAILS_CODE_CLASSES = [
  'GitObjectMissingError',
  'GitRepositoryLockedError',
  'GitProtocolError',
  'UnsupportedCapabilityError',
  'UnreadOutputLimitError',
  'SessionTerminatedError',
];

/**
 * Every error class the `./errors` subpath exports, read from the module
 * itself rather than from a hand-written list.
 * @param {Record<string, unknown>} namespace
 * @returns {Array<[string, new (...args: unknown[]) => Error]>}
 */
function exportedErrorClasses(namespace) {
  return Object.entries(namespace).filter(
    ([, value]) => typeof value === 'function' && value.prototype instanceof Error
  );
}

/** Every constructor takes a leading subject and an operation. */
function instantiate(ErrorClass) {
  return new ErrorClass('subject', 'op');
}

/** Deterministic PRNG, so a failing case reproduces. */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function throwingProxy(target) {
  const fail = () => {
    throw new Error('trap');
  };
  return new Proxy(target, {
    get: fail,
    has: fail,
    getOwnPropertyDescriptor: fail,
    getPrototypeOf: fail,
    ownKeys: fail,
  });
}

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function arbitraryValue(random, depth = 0) {
  const pick = Math.floor(random() * 16);
  switch (pick) {
    case 0: return undefined;
    case 1: return null;
    case 2: return random() * 1e6 - 5e5;
    case 3: return Number.NaN;
    case 4: return String(random());
    case 5: return Symbol(String(random()));
    case 6: return BigInt(Math.floor(random() * 1e6));
    case 7: return random() < 0.5;
    case 8: return () => random();
    case 9: return throwingProxy({});
    case 10: return revokedProxy();
    case 11: return Object.create(null);
    case 12: return { code: 'GIT_OBJECT_MISSING', [String(BRAND.description)]: true };
    case 13: return new Error(String(random()));
    case 14:
      return depth > 2 ? [] : [arbitraryValue(random, depth + 1), arbitraryValue(random, depth + 1)];
    default:
      return depth > 2 ? {} : { code: arbitraryValue(random, depth + 1), nested: arbitraryValue(random, depth + 1) };
  }
}

describe('plumbing error codes', () => {
  // Oracle: git-stunts/plumbing#70 Acceptance. The classes are enumerated from
  // errors.js, so a new class without an entry here fails the test.
  it('gives an instance of every exported class its own documented code', () => {
    const classes = exportedErrorClasses(errorsSubpath);
    expect(classes.map(([name]) => name).sort()).toEqual(Object.keys(EXPECTED_CODES).sort());
    for (const [name, ErrorClass] of classes) {
      const error = instantiate(ErrorClass);
      expect(Object.hasOwn(error, 'code'), name).toBe(true);
      expect(error.code, name).toBe(EXPECTED_CODES[name]);
    }
  });

  it('never gives two classes the same code', () => {
    const codes = exportedErrorClasses(errorsSubpath).map(([, ErrorClass]) => instantiate(ErrorClass).code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('keeps details.code unchanged and equal to err.code for the six classes that had one', () => {
    for (const name of DETAILS_CODE_CLASSES) {
      const error = instantiate(errorsSubpath[name]);
      expect(error.details.code, name).toBe(EXPECTED_CODES[name]);
      expect(error.details.code, name).toBe(error.code);
    }
  });

  it("leaves git's numeric exit code in details.code", () => {
    const error = new GitErrorClassifier().classify({
      code: 137,
      stderr: '',
      timedOut: true,
      signal: 'SIGKILL',
      args: ['cat-file'],
      traceId: 'trace',
      latency: 1,
      operation: 'op',
    });
    expect(error.details.code).toBe(137);
    expect(error.code).toBe('GIT_PLUMBING_ERROR');
  });

  it('keeps details.code of a plain GitPlumbingError as the caller gave it', () => {
    const error = new GitPlumbingError('message', 'op', { code: 'GIT_DIFF_TREE_FAILED' });
    expect(error.details.code).toBe('GIT_DIFF_TREE_FAILED');
    expect(error.code).toBe('GIT_PLUMBING_ERROR');
  });

  it('accepts null details, as it did before codes existed', () => {
    const error = new GitPlumbingError('message', 'op', null);
    expect(error.details).toBeNull();
    expect(error.code).toBe('GIT_PLUMBING_ERROR');
    expect(isPlumbingError(error)).toBe(true);
  });

  it('lists every code once, in a frozen map keyed by the code itself', () => {
    expect(Object.isFrozen(PlumbingErrorCode)).toBe(true);
    expect(Object.values(PlumbingErrorCode).sort()).toEqual(Object.values(EXPECTED_CODES).sort());
    for (const [key, value] of Object.entries(PlumbingErrorCode)) {
      expect(value).toBe(key);
    }
  });
});

describe('isPlumbingError', () => {
  it('recognises an instance of every exported class, with and without its code', () => {
    for (const [name, ErrorClass] of exportedErrorClasses(errorsSubpath)) {
      const error = instantiate(ErrorClass);
      expect(isPlumbingError(error), name).toBe(true);
      expect(isPlumbingError(error, EXPECTED_CODES[name]), name).toBe(true);
    }
  });

  it("matches 'GIT_OBJECT_MISSING' only for a GitObjectMissingError", () => {
    for (const [name, ErrorClass] of exportedErrorClasses(errorsSubpath)) {
      const error = instantiate(ErrorClass);
      expect(isPlumbingError(error, 'GIT_OBJECT_MISSING'), name).toBe(name === 'GitObjectMissingError');
    }
    expect(isPlumbingError(new GitObjectMissingError('x', 'op'), PlumbingErrorCode.GIT_OBJECT_MISSING)).toBe(true);
  });

  it('rejects values that are not branded plumbing errors', () => {
    const forgedWithStringKey = { code: 'GIT_OBJECT_MISSING', '@git-stunts/plumbing/error': true };
    for (const value of [
      new Error('plain'),
      Object.assign(new Error('system'), { code: 'GIT_OBJECT_MISSING' }),
      null,
      undefined,
      'GitObjectMissingError',
      42,
      { code: 'GIT_OBJECT_MISSING' },
      forgedWithStringKey,
    ]) {
      expect(isPlumbingError(value)).toBe(false);
      expect(isPlumbingError(value, 'GIT_OBJECT_MISSING')).toBe(false);
    }
  });

  it('keeps the brand under the global symbol key, off every string key', () => {
    const error = new GitObjectMissingError('x', 'op');
    expect(Object.getOwnPropertySymbols(error)).toContain(BRAND);
    expect(error[BRAND]).toBe(true);
    expect(Object.keys(error).some((key) => key.includes('git-stunts'))).toBe(false);
  });

  it('does not carry the brand through a JSON round trip or an object spread', () => {
    const error = new GitObjectMissingError('x', 'op');
    const roundTripped = JSON.parse(JSON.stringify({ ...error, code: error.code }));
    expect(roundTripped.code).toBe('GIT_OBJECT_MISSING');
    expect(isPlumbingError(roundTripped)).toBe(false);
    expect(isPlumbingError({ ...error })).toBe(false);
  });

  it('does not let a caller overwrite or remove the brand', () => {
    const error = new GitPlumbingError('message', 'op');
    expect(() => { error[BRAND] = false; }).toThrow(TypeError);
    expect(() => { delete error[BRAND]; }).toThrow(TypeError);
    expect(isPlumbingError(error)).toBe(true);
  });

  it('recognises a frozen error', () => {
    const error = Object.freeze(new GitObjectMissingError('x', 'op'));
    expect(isPlumbingError(error, 'GIT_OBJECT_MISSING')).toBe(true);
  });

  it('returns false, without throwing, for an error that crossed structuredClone', () => {
    const clone = structuredClone(new GitObjectMissingError('x', 'op'));
    expect(isPlumbingError(clone)).toBe(false);
    expect(isPlumbingError(clone, 'GIT_OBJECT_MISSING')).toBe(false);
  });

  it('brands a consumer subclass, which keeps the base code unless it sets its own', () => {
    class ConsumerError extends GitPlumbingError {}
    class CodedConsumerError extends GitPlumbingError {
      constructor(message, operation) {
        super(message, operation);
        this.code = 'CONSUMER_FAILURE';
      }
    }
    expect(isPlumbingError(new ConsumerError('m', 'op'), 'GIT_PLUMBING_ERROR')).toBe(true);
    expect(isPlumbingError(new CodedConsumerError('m', 'op'), 'CONSUMER_FAILURE')).toBe(true);
    expect(isPlumbingError(new CodedConsumerError('m', 'op'), 'GIT_PLUMBING_ERROR')).toBe(false);
  });

  it('inherits the code of the plumbing class a consumer subclass extends', () => {
    class CasMissingError extends GitObjectMissingError {}
    const error = new CasMissingError('deadbeef', 'op');
    expect(error.code).toBe('GIT_OBJECT_MISSING');
    expect(error.details.code).toBe('GIT_OBJECT_MISSING');
  });

  // Oracle: Baker Street F-3 on git-stunts/plumbing#87. A consumer subclass
  // that defines `code` on its prototype constructed before codes existed; it
  // must still construct, and its own code must win.
  it("keeps a consumer subclass's prototype getter for code", () => {
    class GetterError extends GitObjectMissingError {
      get code() {
        return 'CAS_MISSING';
      }
    }
    const error = new GetterError('deadbeef', 'op');
    expect(error.code).toBe('CAS_MISSING');
    expect(isPlumbingError(error, 'CAS_MISSING')).toBe(true);
    expect(error.details.code).toBe('GIT_OBJECT_MISSING');
  });

  it("does not call a consumer subclass's setter for code", () => {
    const written = [];
    class AccessorError extends GitPlumbingError {
      get code() {
        return 'ACCESSOR_CODE';
      }
      set code(value) {
        written.push(value);
      }
    }
    const error = new AccessorError('m', 'op');
    expect(written).toEqual([]);
    expect(error.code).toBe('ACCESSOR_CODE');
  });

  it("keeps a consumer subclass's prototype data code", () => {
    class PrototypeCodeError extends GitPlumbingError {}
    PrototypeCodeError.prototype.code = 'PROTOTYPE_CODE';
    expect(new PrototypeCodeError('m', 'op').code).toBe('PROTOTYPE_CODE');
  });

  // Oracle: Baker Street F-2 on git-stunts/plumbing#87. A misspelt map key
  // reads as undefined; passing it must not match every plumbing error.
  it('matches nothing when a code argument is passed but is not a string', () => {
    const error = new GitPlumbingError('m', 'op');
    expect(isPlumbingError(error, PlumbingErrorCode.GIT_OBJECT_MISING)).toBe(false);
    expect(isPlumbingError(error, undefined)).toBe(false);
    expect(isPlumbingError(error, null)).toBe(false);
    expect(isPlumbingError(error)).toBe(true);
  });

  it('never throws on a proxy whose traps throw', () => {
    const branded = new Proxy(new GitPlumbingError('m', 'op'), {
      get(target, key) {
        if (key === 'code') {
          throw new Error('trap');
        }
        return Reflect.get(target, key);
      },
    });
    expect(isPlumbingError(throwingProxy({}))).toBe(false);
    expect(isPlumbingError(throwingProxy(() => {}), 'GIT_PLUMBING_ERROR')).toBe(false);
    expect(isPlumbingError(revokedProxy())).toBe(false);
    expect(isPlumbingError(branded)).toBe(true);
    expect(isPlumbingError(branded, 'GIT_PLUMBING_ERROR')).toBe(false);
  });

  it('never throws over arbitrary values', () => {
    const random = mulberry32(70);
    for (let i = 0; i < 2000; i += 1) {
      const value = arbitraryValue(random);
      const code = arbitraryValue(random);
      expect(() => isPlumbingError(value)).not.toThrow();
      expect(() => isPlumbingError(value, code)).not.toThrow();
      expect(isPlumbingError(value, code)).toBe(false);
    }
  });
});

describe('plumbing errors across package copies', () => {
  // Oracle: git-stunts/git-cas#177 review R2 and git-stunts/git-warp#1242.
  // A second module instance has its own class objects, as a second installed
  // copy of plumbing does.
  it('recognises an error from another copy by brand and code where instanceof fails', async () => {
    const copy = await loadErrorsCopy();
    expect(copy.GitObjectMissingError).not.toBe(GitObjectMissingError);

    const foreign = new copy.GitObjectMissingError('x', 'op');
    expect(foreign instanceof GitObjectMissingError).toBe(false);
    expect(foreign instanceof GitPlumbingError).toBe(false);
    expect(isPlumbingError(foreign)).toBe(true);
    expect(isPlumbingError(foreign, 'GIT_OBJECT_MISSING')).toBe(true);
    expect(isPlumbingError(foreign, 'GIT_PROTOCOL_ERROR')).toBe(false);

    const local = new GitObjectMissingError('x', 'op');
    expect(copy.isPlumbingError(local, copy.PlumbingErrorCode.GIT_OBJECT_MISSING)).toBe(true);
  });
});

describe('error identity exports', () => {
  it('exports isPlumbingError and PlumbingErrorCode from the package root and ./errors', () => {
    expect(typeof packageRoot.isPlumbingError).toBe('function');
    expect(packageRoot.isPlumbingError).toBe(errorsSubpath.isPlumbingError);
    expect(packageRoot.PlumbingErrorCode).toBe(errorsSubpath.PlumbingErrorCode);
    expect(errorsSubpath.PlumbingErrorCode).toBeDefined();
  });
});
