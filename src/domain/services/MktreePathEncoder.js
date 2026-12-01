/**
 * @fileoverview MktreePathEncoder - writes a tree entry path as `git mktree` reads it
 */

/**
 * Encodes one tree entry path for the line-oriented (non `-z`) input of
 * `git mktree`.
 *
 * git C-unquotes a name that starts with `"` and ignores anything after the
 * closing quote, so `"x"` would be stored as `x`, `"\056git"` as `.git`, and a
 * lone `"` would be refused. Such a path is written C-quoted, with `\` and `"`
 * escaped, so git stores it byte for byte. Any other path is written as it is.
 * The path must already hold no newline and no NUL byte
 * (git-stunts/plumbing#84).
 */
export default class MktreePathEncoder {
  /**
   * @param {string} path - A path GitTreePathSchema accepts.
   * @returns {string}
   */
  static encode(path) {
    if (!path.startsWith('"')) {
      return path;
    }
    return `"${path.replace(/[\\"]/gu, (character) => `\\${character}`)}"`;
  }
}
