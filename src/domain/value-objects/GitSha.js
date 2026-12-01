/**
 * @fileoverview GitSha value object - immutable SHA-1 or SHA-256 object id with validation
 */

import ValidationError from '../errors/ValidationError.js';
import { GitShaSchema, OBJECT_ID_LENGTHS } from '../schemas/GitShaSchema.js';

/** The empty tree's id in each object format. */
const EMPTY_TREES = Object.freeze({
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
});

/**
 * GitSha represents a Git object id with validation: 40 hexadecimal digits in
 * a SHA-1 repository, 64 in a SHA-256 one. Its `format` follows from its
 * length. Input is lowercased.
 */
export default class GitSha {
  /** The length of a SHA-1 id; a SHA-256 id is 64 digits (see `format`). */
  static LENGTH = 40;
  static SHORT_LENGTH = 7;
  /** The SHA-1 empty tree; `GitSha.emptyTree(format)` names either. */
  static EMPTY_TREE_VALUE = EMPTY_TREES.sha1;

  /**
   * @param {string} sha - The object id string
   */
  constructor(sha) {
    this._value = sha;
  }

  /**
   * Creates a GitSha from a string, throwing if invalid.
   * Consolidates validation into a single entry point.
   * @param {string} sha
   * @returns {GitSha}
   * @throws {ValidationError}
   */
  static from(sha) {
    const result = GitShaSchema.safeParse(sha);
    if (!result.success) {
      throw new ValidationError(
        `Invalid SHA-1 hash or SHA-256 hash: "${sha}". Must be a 40-character (SHA-1) or 64-character (SHA-256) hexadecimal string.`,
        'GitSha.from',
        { 
          sha,
          helpUrl: 'https://git-scm.com/book/en/v2/Git-Internals-Git-Objects'
        }
      );
    }
    return new GitSha(result.data);
  }

  /**
   * The empty tree of an object format.
   * @param {'sha1'|'sha256'} format
   * @returns {GitSha}
   * @throws {ValidationError} For a format git does not have.
   */
  static emptyTree(format) {
    if (!Object.hasOwn(EMPTY_TREES, format)) {
      throw new ValidationError(
        `Unknown object format: "${format}". Must be sha1 or sha256.`,
        'GitSha.emptyTree',
        { format }
      );
    }
    return new GitSha(EMPTY_TREES[format]);
  }

  /**
   * The object format this id belongs to, from its length.
   * @returns {'sha1'|'sha256'}
   */
  get format() {
    return this._value.length === OBJECT_ID_LENGTHS.sha256 ? 'sha256' : 'sha1';
  }

  /**
   * Returns the object id as a string
   * @returns {string}
   */
  toString() {
    return this._value;
  }

  /**
   * Returns the object id as a string (for JSON serialization)
   * @returns {string}
   */
  toJSON() {
    return this._value;
  }

  /**
   * Checks equality with another GitSha
   * @param {GitSha} other
   * @returns {boolean}
   */
  equals(other) {
    if (!(other instanceof GitSha)) {return false;}
    return this._value === other._value;
  }

  /**
   * Returns the short form (first 7 characters) of the SHA
   * @returns {string}
   */
  toShort() {
    return this._value.substring(0, GitSha.SHORT_LENGTH);
  }

  /**
   * Returns if this is the empty tree of its format
   * @returns {boolean}
   */
  isEmptyTree() {
    return this._value === EMPTY_TREES[this.format];
  }

  /**
   * The SHA-1 empty tree, kept for compatibility; see `GitSha.emptyTree(format)`.
   * @returns {GitSha}
   */
  static get EMPTY_TREE() {
    return new GitSha(GitSha.EMPTY_TREE_VALUE);
  }
}
