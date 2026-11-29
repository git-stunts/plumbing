/**
 * @fileoverview Decodes `git diff-tree -r --numstat -z` output into typed entries
 */

/**
 * Decodes git's `-z` numstat records.
 */
export default class GitNumstatDecoder {
  /**
   * @param {Uint8Array} _bytes
   * @returns {import('../value-objects/GitChangedFile.js').default[]}
   */
  static decode(_bytes) {
    throw new Error('not implemented');
  }
}
