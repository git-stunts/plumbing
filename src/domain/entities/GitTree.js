/**
 * @fileoverview GitTree entity - represents a Git tree object
 */

import GitSha from '../value-objects/GitSha.js';
import GitObjectType from '../value-objects/GitObjectType.js';
import GitTreeEntry from './GitTreeEntry.js';
import ValidationError from '../errors/ValidationError.js';
import { GitTreeSchema } from '../schemas/GitTreeSchema.js';
import MktreePathEncoder from '../services/MktreePathEncoder.js';

/**
 * @typedef {import('../schemas/GitTreeSchema.js').GitTree} GitTreeData
 */

/**
 * Represents a Git tree object
 */
export default class GitTree {
  /**
   * @param {GitSha|string|null} sha - The tree SHA
   * @param {GitTreeEntry[]|Object[]} entries - Array of entries
   */
  constructor(sha = null, entries = []) {
    const data = {
      sha: sha instanceof GitSha ? sha.toString() : sha,
      entries: entries.map(e => (e instanceof GitTreeEntry ? e.toJSON() : e))
    };

    const result = GitTreeSchema.safeParse(data);
    if (!result.success) {
      throw new ValidationError(
        `Invalid tree data: ${result.error.issues[0].message}`,
        'GitTree.constructor',
        { data, errors: result.error.issues }
      );
    }

    this.sha = sha instanceof GitSha ? sha : (result.data.sha ? GitSha.from(result.data.sha) : null);
    this._entries = entries.map((e, i) => (e instanceof GitTreeEntry ? e : new GitTreeEntry(result.data.entries[i])));
    // A repository has one object format, so a tree names ids of one format
    // (git-stunts/plumbing#34).
    const formats = new Set([this.sha, ...this._entries.map(e => e.sha)].filter(Boolean).map(id => id.format));
    if (formats.size > 1) {
      throw new ValidationError(
        'A tree names object ids of one format, SHA-1 or SHA-256, not both',
        'GitTree.constructor',
        { formats: [...formats] }
      );
    }
  }

  /**
   * Factory method to create a GitTree from raw data with validation.
   * @param {GitTreeData} data
   * @returns {GitTree}
   */
  static fromData(data) {
    const result = GitTreeSchema.safeParse(data);
    if (!result.success) {
      throw new ValidationError(
        `Invalid tree data: ${result.error.issues[0].message}`,
        'GitTree.fromData',
        { data, errors: result.error.issues }
      );
    }

    const sha = result.data.sha ? GitSha.from(result.data.sha) : null;
    const entries = result.data.entries.map(e => new GitTreeEntry(e));
    return new GitTree(sha, entries);
  }

  /**
   * Returns a copy of the tree entries
   * @returns {GitTreeEntry[]}
   */
  get entries() {
    return [...this._entries];
  }

  /**
   * Creates the empty GitTree of an object format.
   * @param {'sha1'|'sha256'} [format='sha1']
   * @returns {GitTree}
   * @throws {ValidationError} For a format git does not have.
   */
  static empty(format = 'sha1') {
    return new GitTree(GitSha.emptyTree(format), []);
  }

  /**
   * Adds an entry to the tree
   * @param {GitTreeEntry} entry
   * @returns {GitTree}
   */
  addEntry(entry) {
    if (!(entry instanceof GitTreeEntry)) {
      throw new ValidationError('Entry must be a GitTreeEntry instance', 'GitTree.addEntry', { entry });
    }
    return new GitTree(this.sha, [...this._entries, entry]);
  }

  /**
   * Serializes the tree entries into the format expected by `git mktree`.
   * Format: <mode> <type> <sha>\t<path>
   *
   * The type is the one the mode names (`tree`, `commit` for a gitlink, or
   * `blob`), since `git mktree` refuses a line whose type and mode disagree.
   * @returns {string}
   * @throws {ValidationError} For an entry whose path holds a newline or a NUL
   * byte, even one written into the entry after it was built, since git would
   * read the rest of that line as another entry (git-stunts/plumbing#84).
   * Each path is read once, so the path checked is the path written, and a
   * path that starts with `"` is C-quoted so git does not unquote it.
   */
  toMktreeFormat() {
    return this._entries
      .map((entry, index) => {
        const path = entry.path;
        GitTreeEntry.assertPath(path, 'GitTree.toMktreeFormat', index);
        return `${entry.mode} ${entry.type()} ${entry.sha}\t${MktreePathEncoder.encode(path)}`;
      })
      .join('\n') + '\n';
  }

  /**
   * Checks if the tree has been written to the repository
   * @returns {boolean}
   */
  isWritten() {
    return this.sha !== null;
  }

  /**
   * Returns the tree type
   * @returns {GitObjectType}
   */
  type() {
    return GitObjectType.tree();
  }

  /**
   * Returns a JSON representation of the tree
   * @returns {GitTreeData}
   */
  toJSON() {
    return {
      sha: this.sha ? this.sha.toString() : null,
      entries: this._entries.map(e => e.toJSON())
    };
  }
}