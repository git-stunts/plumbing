/**
 * @fileoverview PlumbingErrorBrand - the key that marks a plumbing error
 */

/**
 * The property key that marks an error as a plumbing error. `Symbol.for`
 * reads the global symbol registry, so every copy of plumbing loaded in a
 * process uses the same key and recognises the others' errors.
 */
const PlumbingErrorBrand = Symbol.for('@git-stunts/plumbing/error');

export default PlumbingErrorBrand;
