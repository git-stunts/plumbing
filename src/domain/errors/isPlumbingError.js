/**
 * @fileoverview isPlumbingError - recognises a plumbing error from any copy of plumbing
 */

import PlumbingErrorBrand from './PlumbingErrorBrand.js';

/**
 * Whether `err` is a plumbing error and, when a `code` argument is passed,
 * whether `err.code` is that code. It checks the brand every plumbing error
 * carries, not the prototype chain, so it recognises an error raised by a
 * different installed copy of plumbing, where `instanceof` fails. Copies older
 * than 4.0.0 set no brand, so their errors are not recognised. A `code`
 * argument that is not a string, such as a misspelt `PlumbingErrorCode` key
 * that reads as `undefined`, matches nothing. It never throws.
 *
 * @overload
 * @param {unknown} err
 * @returns {err is import('./GitPlumbingError.js').default}
 */
/**
 * @overload
 * @param {unknown} err
 * @param {string} code - A `PlumbingErrorCode` value, or a code a subclass sets.
 * @returns {boolean}
 */
/**
 * @param {unknown} err
 * @param {string} [code]
 * @returns {boolean}
 */
export default function isPlumbingError(err, code) {
  const codeGiven = arguments.length >= 2;
  if (codeGiven && typeof code !== 'string') {
    return false;
  }
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) {
    return false;
  }
  try {
    if (err[PlumbingErrorBrand] !== true) {
      return false;
    }
    return !codeGiven || err.code === code;
  } catch {
    // A proxy whose traps throw is not a plumbing error we can read.
    return false;
  }
}
