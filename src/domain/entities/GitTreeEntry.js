/**
 * @fileoverview GitTreeEntry entity - represents an entry in a Git tree
 */

import GitSha from '../value-objects/GitSha.js';
import GitFileMode from '../value-objects/GitFileMode.js';
import ValidationError from '../errors/ValidationError.js';
import { GitTreeEntrySchema } from '../schemas/GitTreeEntrySchema.js';
import { GitTreePathSchema } from '../schemas/GitTreePathSchema.js';

/**
 * @typedef {import('../schemas/GitTreeEntrySchema.js').GitTreeEntry} GitTreeEntryData
 */

/**
 * Represents an entry in a Git tree
 */
export default class GitTreeEntry {
  /**
   * @param {Object} options
   * @param {GitFileMode|string} options.mode - File mode
   * @param {GitSha|string} options.sha - Object SHA
   * @param {string} options.path - File path
   */
  constructor({ mode, sha, path }) {
    const data = {
      mode: mode instanceof GitFileMode ? mode.toString() : mode,
      sha: sha instanceof GitSha ? sha.toString() : sha,
      path
    };

    const result = GitTreeEntrySchema.safeParse(data);
    if (!result.success) {
      throw new ValidationError(
        `Invalid tree entry: ${result.error.issues[0].message}`,
        'GitTreeEntry.constructor',
        { data, errors: result.error.issues }
      );
    }

    this.mode = mode instanceof GitFileMode ? mode : new GitFileMode(result.data.mode);
    this.sha = sha instanceof GitSha ? sha : GitSha.from(result.data.sha);
    this.path = result.data.path;
  }

  /**
   * Refuses a path that cannot name a tree entry: an empty one, or one holding
   * a newline or a NUL byte, which `git mktree` would read as the end of the
   * entry (git-stunts/plumbing#84).
   * @param {unknown} path
   * @param {string} operation - The operation to name in the error.
   * @param {number} index - The entry's position, for the error's details.
   * @throws {ValidationError}
   */
  static assertPath(path, operation, index) {
    const result = GitTreePathSchema.safeParse(path);
    if (!result.success) {
      throw new ValidationError(
        `Invalid tree entry path: ${result.error.issues[0].message}`,
        operation,
        { index, path, errors: result.error.issues }
      );
    }
  }

  /**
   * Returns the object type
   * @returns {import('../value-objects/GitObjectType.js').default}
   */
  type() {
    return this.mode.getObjectType();
  }

  /**
   * Returns if the entry is a directory (tree)
   * @returns {boolean}
   */
  isTree() {
    return this.mode.isTree();
  }

  /**
   * Returns if the entry is a blob
   * @returns {boolean}
   */
  isBlob() {
    return this.type().isBlob();
  }

  /**
   * Returns a JSON representation of the entry
   * @returns {GitTreeEntryData}
   */
  toJSON() {
    return {
      mode: this.mode.toString(),
      sha: this.sha.toString(),
      path: this.path
    };
  }
}