/**
 * @fileoverview GitMergeResult value object - one answer from a merge-tree session
 */

import GitSha from './GitSha.js';
import ValidationError from '../errors/ValidationError.js';
import { GitMergeResultSchema } from '../schemas/GitMergeResultSchema.js';

const DECODER = new TextDecoder();

/**
 * One merge answer: `clean` with its tree, or `conflicted` with its tree and
 * the conflicted paths (possibly none).
 *
 * `paths` is each path decoded as UTF-8; `pathBytes` holds the exact bytes git
 * named, for paths that are not UTF-8.
 */
export default class GitMergeResult {
  /**
   * @param {Object} data
   * @param {'clean'|'conflicted'} data.kind
   * @param {string} data.tree
   * @param {Uint8Array[]} [data.pathBytes] - Conflicted results only.
   */
  constructor(data) {
    const result = GitMergeResultSchema.safeParse(data);
    if (!result.success) {
      throw new ValidationError(
        `Invalid merge result: ${result.error.issues[0].message}`,
        'GitMergeResult.constructor',
        { errors: result.error.issues }
      );
    }
    /** @type {'clean'|'conflicted'} */
    this.kind = result.data.kind;
    /** @type {GitSha} */
    this.tree = GitSha.from(result.data.tree);
    if (result.data.kind === 'conflicted') {
      const pathBytes = result.data.pathBytes.map((bytes) => Uint8Array.from(bytes));
      /** @type {ReadonlyArray<string>|undefined} */
      this.paths = Object.freeze(pathBytes.map((bytes) => DECODER.decode(bytes)));
      /** @type {ReadonlyArray<Uint8Array>|undefined} */
      this.pathBytes = Object.freeze(pathBytes);
    }
    Object.freeze(this);
  }

  /**
   * @param {string} tree
   * @returns {GitMergeResult}
   */
  static clean(tree) {
    return new GitMergeResult({ kind: 'clean', tree });
  }

  /**
   * @param {string} tree
   * @param {Uint8Array[]} pathBytes
   * @returns {GitMergeResult}
   */
  static conflicted(tree, pathBytes) {
    return new GitMergeResult({ kind: 'conflicted', tree, pathBytes });
  }

  /**
   * @returns {boolean}
   */
  isClean() {
    return this.kind === 'clean';
  }

  /**
   * Returns a JSON representation without the byte forms.
   * @returns {{kind: string, tree: string, paths?: string[]}}
   */
  toJSON() {
    return {
      kind: this.kind,
      tree: this.tree.toString(),
      ...(this.kind === 'conflicted' ? { paths: [...this.paths] } : {}),
    };
  }
}
