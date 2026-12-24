/**
 * @fileoverview PlumbingErrorClassCode - where a plumbing error class keeps its code
 */

/**
 * The static key under which each plumbing error class declares its
 * `PlumbingErrorCode`. `GitPlumbingError` reads it from the class being
 * constructed, so a subclass inherits the code of the class it extends. It is
 * private to this copy of plumbing: only the brand is shared across copies.
 */
const PlumbingErrorClassCode = Symbol('@git-stunts/plumbing/error-class-code');

export default PlumbingErrorClassCode;
