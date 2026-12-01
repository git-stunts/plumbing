/**
 * @fileoverview isPlumbingError - recognises a plumbing error from any copy of plumbing
 */

import PlumbingErrorBrand from './PlumbingErrorBrand.js';

/**
 * Whether `err` is a plumbing error and, when `code` is given, whether its
 * `code` is `code`. It checks the brand every plumbing error carries, not the
 * prototype chain, so it recognises an error raised by a different installed
 * copy of plumbing, where `instanceof` fails. It never throws.
 *
 * @param {unknown} err
 * @param {string} [code] - A `PlumbingErrorCode` value, or a code a subclass sets.
 * @returns {err is import('./GitPlumbingError.js').default}
 */
export default function isPlumbingError(err, code) {
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) {
    return false;
  }
  try {
    if (err[PlumbingErrorBrand] !== true) {
      return false;
    }
    return code === undefined || err.code === code;
  } catch {
    // A proxy whose traps throw is not a plumbing error we can read.
    return false;
  }
}
