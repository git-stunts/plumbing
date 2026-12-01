/**
 * @fileoverview Decodes `git diff-tree -r --numstat -z` records
 */

import GitProtocolError from '../errors/GitProtocolError.js';

const TAB = 0x09;
const NUL = 0x00;
const DASH = 0x2d;
const DIGIT_ZERO = 0x30;
const DIGIT_NINE = 0x39;
const OPERATION = 'GitNumstatDecoder.decode';

/**
 * Decodes git's `-z` numstat records (git-diff-tree(1), "Other diff formats").
 *
 * A record is `added TAB removed TAB path NUL`. A rename or copy leaves the
 * path field empty and follows it with two NUL-terminated paths, the old and
 * the new: `added TAB removed TAB NUL old NUL new NUL`. A path is never empty,
 * so an empty path field marks the three-field form unambiguously. A path may
 * hold a tab or a newline; only the first two tabs of a record separate fields.
 * A binary file counts `-` for both.
 */
export default class GitNumstatDecoder {
  /**
   * @param {Uint8Array} bytes - The complete numstat records.
   * @returns {Array<{pathBytes: Uint8Array, previousPathBytes?: Uint8Array, added: number|null, removed: number|null, binary: boolean}>}
   * @throws {GitProtocolError} If the output is not well-formed numstat.
   */
  static decode(bytes) {
    const files = [];
    let offset = 0;
    while (offset < bytes.length) {
      const addedEnd = GitNumstatDecoder._fieldEnd(bytes, offset, TAB, offset);
      const removedEnd = GitNumstatDecoder._fieldEnd(bytes, addedEnd + 1, TAB, offset);
      const added = GitNumstatDecoder._count(bytes.subarray(offset, addedEnd), offset);
      const removed = GitNumstatDecoder._count(bytes.subarray(addedEnd + 1, removedEnd), offset);
      if ((added === null) !== (removed === null)) {
        throw new GitProtocolError('A numstat record mixes a binary count with a line count', OPERATION, {
          offset,
        });
      }

      let pathBytes;
      let previousPathBytes;
      const pathStart = removedEnd + 1;
      if (bytes[pathStart] === NUL) {
        const previousEnd = GitNumstatDecoder._fieldEnd(bytes, pathStart + 1, NUL, offset);
        const pathEnd = GitNumstatDecoder._fieldEnd(bytes, previousEnd + 1, NUL, offset);
        previousPathBytes = GitNumstatDecoder._path(bytes, pathStart + 1, previousEnd, offset);
        pathBytes = GitNumstatDecoder._path(bytes, previousEnd + 1, pathEnd, offset);
        offset = pathEnd + 1;
      } else {
        const pathEnd = GitNumstatDecoder._fieldEnd(bytes, pathStart, NUL, offset);
        pathBytes = GitNumstatDecoder._path(bytes, pathStart, pathEnd, offset);
        offset = pathEnd + 1;
      }

      files.push(
        Object.freeze({ pathBytes, previousPathBytes, added, removed, binary: added === null })
      );
    }
    return files;
  }

  /**
   * Finds the byte that ends a field. A count field may not run past a NUL.
   * @private
   */
  static _fieldEnd(bytes, start, terminator, recordOffset) {
    for (let i = start; i < bytes.length; i++) {
      if (bytes[i] === terminator) {
        return i;
      }
      if (terminator === TAB && bytes[i] === NUL) {
        break;
      }
    }
    throw new GitProtocolError('A numstat record is truncated', OPERATION, { offset: recordOffset });
  }

  /**
   * Reads a count: decimal digits, or `-` for a binary file.
   * @private
   */
  static _count(field, recordOffset) {
    if (field.length === 1 && field[0] === DASH) {
      return null;
    }
    if (field.length === 0 || field.some((byte) => byte < DIGIT_ZERO || byte > DIGIT_NINE)) {
      throw new GitProtocolError('A numstat count is not a number', OPERATION, {
        offset: recordOffset,
      });
    }
    const value = Number(new TextDecoder().decode(field));
    if (!Number.isSafeInteger(value)) {
      throw new GitProtocolError('A numstat count is out of range', OPERATION, {
        offset: recordOffset,
      });
    }
    return value;
  }

  /**
   * Copies a path's bytes; an empty path is not well-formed.
   * @private
   */
  static _path(bytes, start, end, recordOffset) {
    if (end <= start) {
      throw new GitProtocolError('A numstat record names an empty path', OPERATION, {
        offset: recordOffset,
      });
    }
    return bytes.slice(start, end);
  }
}
