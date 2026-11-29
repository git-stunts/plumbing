/**
 * @fileoverview Decodes `git diff-tree -r -z --raw --numstat` output into typed entries
 */

/**
 * Not implemented yet: the red commit for git-stunts/plumbing#28 calls it.
 */
export default class GitDiffTreeDecoder {
  /**
   * @param {Uint8Array} _bytes
   * @returns {import('../value-objects/GitChangedFile.js').default[]}
   */
  static decode(_bytes) {
    throw new Error('not implemented');
  }
}
