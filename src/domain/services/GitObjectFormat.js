/**
 * @fileoverview GitObjectFormat - the repository's object format, read once, and the ids it allows
 */

import GitSha from '../value-objects/GitSha.js';
import InvalidArgumentError from '../errors/InvalidArgumentError.js';
import UnsupportedCapabilityError from '../errors/UnsupportedCapabilityError.js';
import { OBJECT_ID_LENGTHS } from '../schemas/GitShaSchema.js';

/** Each plumbing's object format, as a promise: a repository's format never changes. */
const FORMATS = new WeakMap();

/**
 * A repository names its objects in one format, `sha1` or `sha256`
 * (git-stunts/plumbing#34). An id of the other format names no object there,
 * and git would report it as a bad object or, for a 40-digit id in a SHA-256
 * repository, expand it as an abbreviation; the typed APIs refuse it first.
 */
export default class GitObjectFormat {
  /**
   * The repository's object format, read with `git rev-parse
   * --show-object-format` the first time a plumbing asks and remembered for it.
   * @param {{execute: function(Object): Promise<string>}} plumbing
   * @returns {Promise<string>}
   */
  static async of(plumbing) {
    let format = FORMATS.get(plumbing);
    if (format === undefined) {
      format = plumbing.execute({ args: ['rev-parse', '--show-object-format'] }).then((output) => output.trim());
      FORMATS.set(plumbing, format);
      // A failed read is not remembered: the next call reads again.
      format.catch(() => {
        if (FORMATS.get(plumbing) === format) {
          FORMATS.delete(plumbing);
        }
      });
    }
    return await format;
  }

  /**
   * Remembers a format a plumbing read some other way, so it is not read again.
   * @param {Object} plumbing
   * @param {string} format
   */
  static remember(plumbing, format) {
    FORMATS.set(plumbing, Promise.resolve(format));
  }

  /**
   * Refuses an object format that has no object id length plumbing knows.
   * @param {string} format - As git reported it.
   * @param {string} capability
   * @param {string} operation
   * @throws {UnsupportedCapabilityError}
   */
  static requireKnown(format, capability, operation) {
    if (!Object.hasOwn(OBJECT_ID_LENGTHS, format)) {
      throw new UnsupportedCapabilityError(`${capability} in ${format} repositories`, operation, {
        objectFormat: format,
      });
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
