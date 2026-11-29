/**
 * @fileoverview GitChangedFile value object - one file changed between two commits
 */

import ValidationError from '../errors/ValidationError.js';
import { GitChangedFileSchema } from '../schemas/GitChangedFileSchema.js';

const DECODER = new TextDecoder();

/**
 * One file changed between two commits, with its line counts.
 *
 * A rename is one value with a `previousPath`, never a removal and an
 * addition. A binary file is `binary: true` with `null` counts. `pathBytes`
 * holds the exact path, which `path` cannot when the path is not UTF-8.
 */
export default class GitChangedFile {
  /**
   * @param {Object} data
   * @param {Uint8Array} data.pathBytes
   * @param {Uint8Array} [data.previousPathBytes]
   * @param {number|null} data.added
   * @param {number|null} data.removed
   * @param {boolean} data.binary
   */
  constructor({ pathBytes, previousPathBytes, added, removed, binary }) {
    const data = {
      path: pathBytes instanceof Uint8Array ? DECODER.decode(pathBytes) : pathBytes,
      pathBytes,
      ...(previousPathBytes === undefined
        ? {}
        : {
            previousPath:
              previousPathBytes instanceof Uint8Array
                ? DECODER.decode(previousPathBytes)
                : previousPathBytes,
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

    /** @type {string} */
    this.path = result.data.path;
    /** @type {Uint8Array} */
    this.pathBytes = Uint8Array.from(result.data.pathBytes);
    if (result.data.previousPath !== undefined) {
      /** @type {string|undefined} */
      this.previousPath = result.data.previousPath;
      /** @type {Uint8Array|undefined} */
      this.previousPathBytes = Uint8Array.from(result.data.previousPathBytes);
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
   * Returns a JSON representation without the byte forms.
   * @returns {{path: string, previousPath?: string, added: number|null, removed: number|null, binary: boolean}}
   */
  toJSON() {
    return {
      path: this.path,
      ...(this.previousPath === undefined ? {} : { previousPath: this.previousPath }),
      added: this.added,
      removed: this.removed,
      binary: this.binary,
    };
  }
}
