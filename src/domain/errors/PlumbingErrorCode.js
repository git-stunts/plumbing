/**
 * @fileoverview PlumbingErrorCode - the stable code of every plumbing error class
 */

/**
 * The stable `code` of every plumbing error class, in one place. Each error
 * carries its class's code as `err.code`; match it with
 * `isPlumbingError(err, PlumbingErrorCode.GIT_OBJECT_MISSING)` rather than a
 * string literal.
 *
 * Codes are part of the public contract from 4.0.0 on: a code is never
 * renamed or reused. Adding a class means adding its code here.
 *
 * @readonly
 * @enum {string}
 */
const PlumbingErrorCode = Object.freeze({
  /** `GitPlumbingError`: a Git operation failed; `details` says how. */
  GIT_PLUMBING_ERROR: 'GIT_PLUMBING_ERROR',
  /** `GitObjectMissingError`: a requested object does not exist. */
  GIT_OBJECT_MISSING: 'GIT_OBJECT_MISSING',
  /** `GitRepositoryLockedError`: another process holds a repository lock. */
  GIT_REPOSITORY_LOCKED: 'GIT_REPOSITORY_LOCKED',
  /** `GitProtocolError`: a long-lived Git process broke its protocol. */
  GIT_PROTOCOL_ERROR: 'GIT_PROTOCOL_ERROR',
  /** `InvalidArgumentError`: an argument was rejected before Git ran. */
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  /** `InvalidGitObjectTypeError`: a value is not a Git object type. */
  INVALID_GIT_OBJECT_TYPE: 'INVALID_GIT_OBJECT_TYPE',
  /** `ProhibitedFlagError`: a Git flag plumbing forbids was passed. */
  PROHIBITED_FLAG: 'PROHIBITED_FLAG',
  /** `ValidationError`: a value failed validation. */
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  /** `UnsupportedCapabilityError`: an injected adapter lacks a capability. */
  UNSUPPORTED_CAPABILITY: 'UNSUPPORTED_CAPABILITY',
  /** `UnreadOutputLimitError`: unread command output passed its limit. */
  UNREAD_OUTPUT_LIMIT_EXCEEDED: 'UNREAD_OUTPUT_LIMIT_EXCEEDED',
  /** `SessionTerminatedError`: the session's `terminate()` abandoned the call. */
  SESSION_TERMINATED: 'SESSION_TERMINATED',
});

export default PlumbingErrorCode;
