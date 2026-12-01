/**
 * @fileoverview Decodes `git diff-tree -r -z --raw --numstat` output into typed entries
 */

import GitChangedFile from '../value-objects/GitChangedFile.js';
import GitProtocolError from '../errors/GitProtocolError.js';
import GitNumstatDecoder from './GitNumstatDecoder.js';

const NUL = 0x00;
const COLON = 0x3a;
const OPERATION = 'GitDiffTreeDecoder.decode';
const DECODER = new TextDecoder();
const RAW_HEADER = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([AMDRCT])(\d{0,3})$/u;

/**
 * Decodes git's `-z` raw and numstat records (git-diff-tree(1), "Raw output
 * format" and "Other diff formats").
 *
 * With `--raw --numstat -z`, git writes every raw record and then every
 * numstat record, for the same files in the same order. A raw record is
 * `:<old mode> <new mode> <old oid> <new oid> <status>[<score>] NUL <path> NUL`,
 * with `<old path> NUL <new path> NUL` for a rename or copy. A raw record
 * starts with `:` and a numstat record with a digit or `-`, and a record's
 * paths are read by count, so a path that starts with `:` is unambiguous.
 *
 * The two lists must pair one for one, by path; anything else is a protocol
 * failure, never a guess.
 */
export default class GitDiffTreeDecoder {
  /**
   * @param {Uint8Array} bytes - The complete output.
   * @returns {GitChangedFile[]}
   * @throws {GitProtocolError} If the output is not well-formed.
   */
  static decode(bytes) {
    const raw = [];
    let offset = 0;
    while (offset < bytes.length && bytes[offset] === COLON) {
      const record = GitDiffTreeDecoder._rawRecord(bytes, offset);
      raw.push(record.entry);
      offset = record.end;
    }
    const counts = GitNumstatDecoder.decode(bytes.subarray(offset));
    if (counts.length !== raw.length) {
      throw new GitProtocolError(
        `git wrote ${raw.length} raw records and ${counts.length} numstat records`,
        OPERATION,
        { raw: raw.length, numstat: counts.length }
      );
    }
    return raw.map((entry, index) => {
      const count = counts[index];
      if (
        !sameBytes(entry.pathBytes, count.pathBytes) ||
        !sameBytes(entry.previousPathBytes, count.previousPathBytes)
      ) {
        throw new GitProtocolError('A numstat record names another path than its raw record', OPERATION, {
          index,
        });
      }
      try {
        return new GitChangedFile({
          ...entry,
          added: count.added,
          removed: count.removed,
          binary: count.binary,
        });
      } catch (error) {
        throw new GitProtocolError(`A diff record is not well-formed: ${error.message}`, OPERATION, {
          index,
        });
      }
    });
  }

  /**
   * Reads one raw record starting at `start`.
   * @private
   */
  static _rawRecord(bytes, start) {
    const headerEnd = fieldEnd(bytes, start, start);
    const match = RAW_HEADER.exec(DECODER.decode(bytes.subarray(start, headerEnd)));
    if (match === null) {
      throw new GitProtocolError('A raw diff record has a malformed header', OPERATION, { offset: start });
    }
    const [, previousMode, mode, previousOid, oid, status, digits] = match;
    const moved = status === 'R' || status === 'C';
    if (moved !== (digits !== '')) {
      throw new GitProtocolError('Only a rename or copy carries a similarity score', OPERATION, {
        offset: start,
      });
    }
    const firstEnd = fieldEnd(bytes, headerEnd + 1, start);
    const first = pathField(bytes, headerEnd + 1, firstEnd, start);
    if (!moved) {
      return {
        entry: { status, score: null, previousMode, mode, previousOid, oid, pathBytes: first },
        end: firstEnd + 1,
      };
    }
    const secondEnd = fieldEnd(bytes, firstEnd + 1, start);
    return {
      entry: {
        status,
        score: Number(digits),
        previousMode,
        mode,
        previousOid,
        oid,
        previousPathBytes: first,
        pathBytes: pathField(bytes, firstEnd + 1, secondEnd, start),
      },
      end: secondEnd + 1,
    };
  }
}

/** The index of the NUL that ends the field starting at `start`. */
function fieldEnd(bytes, start, recordOffset) {
  const end = bytes.indexOf(NUL, start);
  if (end === -1) {
    throw new GitProtocolError('A raw diff record is truncated', OPERATION, { offset: recordOffset });
  }
  return end;
}

/** A copy of a path field; an empty path is not well-formed. */
function pathField(bytes, start, end, recordOffset) {
  if (end <= start) {
    throw new GitProtocolError('A raw diff record names an empty path', OPERATION, { offset: recordOffset });
  }
  return bytes.slice(start, end);
}

/** Whether two optional byte strings are equal. */
function sameBytes(left, right) {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}
