/**
 * @fileoverview GitChangedFile value object - one file changed between two commits
 */

import ValidationError from '../errors/ValidationError.js';
import GitSha from './GitSha.js';
import { GitChangedFileSchema } from '../schemas/GitChangedFileSchema.js';

const DECODER = new TextDecoder();

/**
 * One file changed between two commits: git's raw diff record (status, modes,
 * object ids) and its numstat record (line counts) for that file.
 *
 * A rename is one value with status `R`, a `score` and a `previousPath`, never
 * a removal and an addition. A binary file is `binary: true` with `null`
 * counts. The modes tell a gitlink (`160000`), a symlink (`120000`) and a mode
 * change apart. `pathBytes` and `previousPathBytes` hold the exact paths,
 * which `path` cannot when a path is not UTF-8; each read returns a fresh copy,
 * so the value cannot be changed through them.
 */
export default class GitChangedFile {
  #pathBytes;
  #previousPathBytes;

  /**
   * @param {Object} data
   * @param {'A'|'M'|'D'|'R'|'C'|'T'} data.status
   * @param {number|null} data.score - Similarity of a rename or copy, 0 to 100.
   * @param {string} data.previousMode
   * @param {string} data.mode
   * @param {string} data.previousOid
   * @param {string} data.oid
   * @param {Uint8Array} data.pathBytes
   * @param {Uint8Array} [data.previousPathBytes]
   * @param {number|null} data.added
   * @param {number|null} data.removed
   * @param {boolean} data.binary
   */
  constructor({ status, score, previousMode, mode, previousOid, oid, pathBytes, previousPathBytes, added, removed, binary }) {
    const data = {
      status,
      score,
      previousMode,
      mode,
      previousOid,
      oid,
      path: pathBytes instanceof Uint8Array ? DECODER.decode(pathBytes) : pathBytes,
      pathBytes,
      ...(previousPathBytes === undefined
        ? {}
        : {
            previousPath:
              previousPathBytes instanceof Uint8Array ? DECODER.decode(previousPathBytes) : previousPathBytes,
            previousPathBytes,
          }),
      added,
      removed,
      binary,
    };
    const result = GitChangedFileSchema.safeParse(data);
    if (!result.success) {
      throw new ValidationError(
        `Invalid changed file: ${result.error.issues[0].message}`,
        'GitChangedFile.constructor',
        { errors: result.error.issues }
      );
    }

    /** @type {'A'|'M'|'D'|'R'|'C'|'T'} */
    this.status = result.data.status;
    /** @type {number|null} */
    this.score = result.data.score;
    /** @type {string} */
    this.previousMode = result.data.previousMode;
    /** @type {string} */
    this.mode = result.data.mode;
    /** @type {GitSha} */
    this.previousOid = GitSha.from(result.data.previousOid);
    /** @type {GitSha} */
    this.oid = GitSha.from(result.data.oid);
    /** @type {string} */
    this.path = result.data.path;
    this.#pathBytes = Uint8Array.from(result.data.pathBytes);
    if (result.data.previousPath !== undefined) {
      /** @type {string|undefined} */
      this.previousPath = result.data.previousPath;
      this.#previousPathBytes = Uint8Array.from(result.data.previousPathBytes);
    }
    /** @type {number|null} */
    this.added = result.data.added;
    /** @type {number|null} */
    this.removed = result.data.removed;
    /** @type {boolean} */
    this.binary = result.data.binary;
    Object.freeze(this);
  }

  /**
   * The exact path, as a fresh copy.
   * @returns {Uint8Array}
   */
  get pathBytes() {
    return this.#pathBytes.slice();
  }

  /**
   * The exact previous path of a rename or copy, as a fresh copy.
   * @returns {Uint8Array|undefined}
   */
  get previousPathBytes() {
    return this.#previousPathBytes?.slice();
  }

  /**
   * Returns a JSON representation without the byte forms.
   * @returns {Object}
   */
  toJSON() {
    return {
      status: this.status,
      score: this.score,
      path: this.path,
      ...(this.previousPath === undefined ? {} : { previousPath: this.previousPath }),
      previousMode: this.previousMode,
      mode: this.mode,
      previousOid: this.previousOid.toString(),
      oid: this.oid.toString(),
      added: this.added,
      removed: this.removed,
      binary: this.binary,
    };
  }
}
