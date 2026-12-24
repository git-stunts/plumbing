/**
 * @fileoverview GitObjectFormat - the repository's object format, read once, and the ids it allows
 */

import GitSha from '../value-objects/GitSha.js';
import InvalidArgumentError from '../errors/InvalidArgumentError.js';
import UnsupportedCapabilityError from '../errors/UnsupportedCapabilityError.js';
import { OBJECT_ID_LENGTHS } from '../schemas/GitShaSchema.js';

/**
 * Each plumbing's object format, as a promise, with the working directory it
 * was read in: a repository's format never changes, but a plumbing on a
 * relative working directory follows the process from one repository to
 * another, so only a fixed directory is remembered.
 * @type {WeakMap<Object, {cwd: unknown, format: Promise<string>}>}
 */
const FORMATS = new WeakMap();

/** An absolute path on POSIX (`/…`) or Windows (`C:\…`, `C:/…`, `\\server\…`). */
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u;

/**
 * Whether a working directory is an absolute path.
 * @param {unknown} cwd
 * @returns {boolean}
 */
export function isAbsolutePath(cwd) {
  return typeof cwd === 'string' && ABSOLUTE_PATH.test(cwd);
}

/**
 * Whether a plumbing always runs git in the same directory, so a format read
 * once holds for every later call: its `cwd` is an absolute path, or it has no
 * `cwd` (a custom plumbing object). A relative `cwd`, `.` by default, is
 * resolved against the process's working directory each time git runs
 * (review of git-stunts/plumbing#37).
 * @param {Object} plumbing
 * @returns {boolean}
 */
function fixedDirectory(plumbing) {
  const { cwd } = plumbing;
  return typeof cwd !== 'string' || isAbsolutePath(cwd);
}

/**
 * The format remembered for a plumbing, if it still runs git where it was read.
 * @param {Object} plumbing
 * @returns {Promise<string>|undefined}
 */
function remembered(plumbing) {
  const entry = FORMATS.get(plumbing);
  return entry !== undefined && entry.cwd === plumbing.cwd ? entry.format : undefined;
}

/**
 * What git before 2.29 prints for `rev-parse --show-object-format`: it does
 * not know the option and prints it back. No git prints nothing; an empty
 * answer comes from a custom runner and is not a format
 * (git-stunts/plumbing#47).
 */
const PRE_2_29_ANSWERS = Object.freeze(['--show-object-format']);

/**
 * What git answered for the object format, for a refusal: quoted, so an
 * answer with spaces or newlines shows as it is, and said to be empty when
 * there is nothing to quote (git-stunts/plumbing#88).
 * @param {string} format
 * @returns {string}
 */
function describeAnswer(format) {
  return format === ''
    ? "The repository's object format answer was empty"
    : `The repository's object format is ${JSON.stringify(format)}`;
}

/**
 * A repository names its objects in one format, `sha1` or `sha256`
 * (git-stunts/plumbing#34). An id of the other format names no object there,
 * and git would report it as a bad object or, for a 40-digit id in a SHA-256
 * repository, expand it as an abbreviation; the typed APIs refuse it first.
 */
export default class GitObjectFormat {
  /**
   * The plumbing one operation runs all its git on: the format read and the
   * write that depends on it must reach the same repository, so a `GitPlumbing`
   * on a relative working directory is pinned to the absolute directory that
   * names when the operation starts (review of git-stunts/plumbing#37). A
   * custom plumbing object without that ability is used as it is.
   * @template T
   * @param {T} plumbing
   * @returns {T}
   */
  static pinned(plumbing) {
    return typeof plumbing._pinnedWorkingDirectory === 'function' ? plumbing._pinnedWorkingDirectory() : plumbing;
  }

  /**
   * The repository's object format, read with `git rev-parse
   * --show-object-format` the first time a plumbing asks and remembered for
   * it. A plumbing on a relative working directory (`.`, the default) is read
   * on every call, since the process may have moved to another repository.
   * @param {{execute: function(Object): Promise<string>, cwd?: string}} plumbing
   * @returns {Promise<string>}
   */
  static async of(plumbing) {
    let format = remembered(plumbing);
    if (format === undefined) {
      format = plumbing.execute({ args: ['rev-parse', '--show-object-format'] }).then(GitObjectFormat.parse);
      if (!fixedDirectory(plumbing)) {
        return await format;
      }
      const entry = { cwd: plumbing.cwd, format };
      FORMATS.set(plumbing, entry);
      // A failed read, or an answer that is not a format plumbing knows, is not
      // remembered: the next call reads again.
      const forget = () => {
        if (FORMATS.get(plumbing) === entry) {
          FORMATS.delete(plumbing);
        }
      };
      format.then((value) => {
        if (!GitObjectFormat.isKnown(value)) {
          forget();
        }
      }, forget);
    }
    return await format;
  }

  /**
   * The format in git's whole answer to `rev-parse --show-object-format`.
   * git 2.29 and later print `sha1` or `sha256`. git before 2.29 does not
   * know the option and prints it back; SHA-256 repositories need git 2.29
   * or later, so exactly that answer, after trimming, is `sha1`. Every other
   * answer is returned trimmed, for `requireKnown()` to refuse: an empty one
   * (no git prints nothing; a custom runner might), another spelling (git
   * prints lowercase), extra lines, an error.
   * Only the cached read uses this; the combined reads of changedFiles() (git
   * 2.41 or later) and merge-tree sessions (git 2.43 or later) accept `sha1`
   * and `sha256` alone.
   * @param {unknown} answer - git's stdout.
   * @returns {string}
   */
  static parse(answer) {
    if (typeof answer !== 'string') {
      return String(answer);
    }
    const format = answer.trim();
    return PRE_2_29_ANSWERS.includes(format) ? 'sha1' : format;
  }

  /**
   * Whether plumbing knows a format: exactly `sha1` or `sha256`.
   * @param {unknown} format
   * @returns {boolean}
   */
  static isKnown(format) {
    return typeof format === 'string' && Object.hasOwn(OBJECT_ID_LENGTHS, format);
  }

  /**
   * Remembers a format a plumbing read some other way, so it is not read again;
   * not for a plumbing on a relative working directory (see `of()`).
   * @param {Object} plumbing
   * @param {string} format
   */
  static remember(plumbing, format) {
    if (!GitObjectFormat.isKnown(format) || !fixedDirectory(plumbing)) {
      return;
    }
    FORMATS.set(plumbing, { cwd: plumbing.cwd, format: Promise.resolve(format) });
  }

  /**
   * Refuses an object format that has no object id length plumbing knows.
   * @param {string} format - As git reported it.
   * @param {string} capability
   * @param {string} operation
   * @throws {UnsupportedCapabilityError}
   */
  static requireKnown(format, capability, operation) {
    if (!GitObjectFormat.isKnown(format)) {
      const error = new UnsupportedCapabilityError(`${capability} in ${format} repositories`, operation, {
        objectFormat: format,
      });
      // The repository, not the runner, is what is unsupported.
      error.message = `${describeAnswer(format)}; ${capability} supports sha1 and sha256 repositories`;
      throw error;
    }
  }

  /**
   * Refuses ids that are not all of one object format, and, when the
   * repository's format is given, ids of the other format.
   * @param {Array<[string, GitSha|string]>} named - Each id with its argument's name.
   * @param {string|null} objectFormat - The repository's, or `null` when it is not read yet.
   * @param {string} operation
   * @throws {InvalidArgumentError}
   */
  static require(named, objectFormat, operation) {
    if (named.length === 0) {
      return;
    }
    const [firstName, firstId] = named[0];
    const expected = objectFormat ?? GitSha.from(`${firstId}`).format;
    for (const [name, id] of named) {
      const format = GitSha.from(`${id}`).format;
      if (format !== expected) {
        const reason =
          objectFormat === null
            ? `${name} is a ${format} object id and ${firstName} a ${expected} one`
            : `${name} is a ${format} object id, but the repository uses ${expected}`;
        throw new InvalidArgumentError(reason, operation, { [name]: `${id}`, format, expected });
      }
    }
  }

  /**
   * Refuses ids of another format than the repository's, reading the format
   * once per plumbing; an unknown format is an `UnsupportedCapabilityError`.
   * Reads nothing when there is no id.
   * @param {Object} plumbing
   * @param {Array<[string, GitSha|string]>} named
   * @param {string} capability
   * @param {string} operation
   * @returns {Promise<void>}
   */
  static async check(plumbing, named, capability, operation) {
    if (named.length === 0) {
      return;
    }
    GitObjectFormat.require(named, null, operation);
    const format = await GitObjectFormat.of(plumbing);
    GitObjectFormat.requireKnown(format, capability, operation);
    GitObjectFormat.require(named, format, operation);
  }
}
