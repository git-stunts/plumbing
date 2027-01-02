# Error catalog

Import the classes, `PlumbingErrorCode`, and `isPlumbingError` from
`@git-stunts/plumbing/errors`. The package root also exports some of these
names. Each error carries a stable `code`; use
`isPlumbingError(error, PlumbingErrorCode.GIT_REPOSITORY_LOCKED)`, for example,
to recognize an error from another copy of Plumbing 4.x. Within one copy,
`instanceof` works too. Read `operation` and `details` for diagnostics.

## Class hierarchy

`GitPlumbingError` extends JavaScript's `Error` and can be raised directly.
Every other class below extends `GitPlumbingError` directly.

## `GitObjectMissingError`

### Meaning

`GIT_OBJECT_MISSING`. The requested object was unavailable in the repository
when Git checked for it. See `details.objectName`.

### When it occurs

- A cat-file batch response reports a missing object.
  `src/infrastructure/protocols/GitCatFileSession.js#L217-L221@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
- After a diff failure, `changedFiles()` checks the named object or the input
  commits and reports an object whose existence check returns nonzero.
  `index.js#L815-L821@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The object name identifies what Git could not resolve in that repository.
A rejected batch returns no complete result. Results from earlier successful
calls remain valid as observations from those calls.

### Recommended response

Retrying the same lookup can succeed once the object is available. Check the
object name and repository, fetch the missing object where appropriate, or
report it as missing. Repeating the lookup against the same repository state
does not help.

### Related errors

[`GitProtocolError`](#gitprotocolerror) covers a malformed answer.
[`GitPlumbingError`](#gitplumbingerror) covers a failed or timed-out check.

## `GitPlumbingError`

### Meaning

`GIT_PLUMBING_ERROR`. A Git operation failed. This is the base class and also
the concrete error for failures without a more specific class.

### When it occurs

- Command execution reports a deadline, signal, failed start, or a nonzero
  exit without a more specific classification.
  `src/domain/services/GitErrorClassifier.js#L40-L85@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
- The execution layer wraps an unrecognized runner or collection error.
  `src/domain/services/ExecutionOrchestrator.js#L85-L94@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
- A merge-tree call can raise this class directly, for example when it
  reaches its deadline or Git refuses to merge unrelated histories.
  `src/infrastructure/protocols/GitMergeTreeSession.js#L188-L199@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
  `src/infrastructure/protocols/GitMergeTreeSession.js#L285-L303@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

Use the diagnostics the operation supplied, such as `details.stderr`,
`details.originalError`, or `details.timedOut`. In command execution,
`details.code: null` means Git supplied no exit status. Output from an
interrupted command may be a prefix. A failed return gives no general
guarantee that the repository was left untouched.

### Recommended response

Do not automatically retry the base error. In 4.0.0 a deadline never starts
another attempt. Check repository state before any further action on a
timed-out write because it may already have taken effect. For other failures
a new call can succeed after you identify and correct the cause, such as a
missing Git executable or a command that produces more output than allowed.

### Related errors

[`GitRepositoryLockedError`](#gitrepositorylockederror) identifies a failure
eligible for the command retry policy. [`UnreadOutputLimitError`](#unreadoutputlimiterror)
identifies a specific loss of streaming output.

## `GitProtocolError`

### Meaning

`GIT_PROTOCOL_ERROR`. Plumbing could not obtain a valid answer from Git under
the command's protocol, or the caller tried to use a closed protocol session.

### When it occurs

- Cat-file omits a terminator or returns a malformed response header, or a
  caller uses a closed cat-file session.
  `src/infrastructure/protocols/GitCatFileSession.js#L206-L245@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
- A diff response contains a malformed, truncated, or mismatched record.
  `src/domain/services/GitDiffTreeDecoder.js#L45-L70@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
  `src/domain/services/GitDiffTreeDecoder.js#L113-L124@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The rejected reply cannot be used as a complete answer. Earlier complete
replies remain observations from their own calls. The failure does not say
which effects a write completed before the failure was detected.

### Recommended response

Retrying on the same broken or closed session is unsafe. Check the Git and
runner versions and the error diagnostics. A new session and a fresh read
can succeed after the cause is fixed. Check repository state before resending
a write.

### Related errors

[`GitObjectMissingError`](#gitobjectmissingerror) is a valid missing-object
reply. [`SessionTerminatedError`](#sessionterminatederror) means an explicit
termination abandoned a call.

## `GitRepositoryLockedError`

### Meaning

`GIT_REPOSITORY_LOCKED`. Git reported a lock failure, which includes a
guarded ref update that lost a compare-and-swap race.

### When it occurs

The command classifier recognizes a lock diagnostic, such as a lock file
that already exists or Git refusing a guarded ref update.
`src/domain/services/GitErrorClassifier.js#L35-L52@02a6ab6ad3f5df84e440e91ebb41f3c54e65025c`
`src/domain/services/GitErrorClassifier.js#L103-L112@02a6ab6ad3f5df84e440e91ebb41f3c54e65025c`

### What remains trustworthy

Read `details.stderr` for Git's diagnostic. Both `error.code` and
`error.details.code` contain `GIT_REPOSITORY_LOCKED`. The error constructor
replaces the numeric Git exit status in `details.code` with that classification.
The losing guarded update did not publish its requested ref value. Another
writer may already have changed the ref again.

### Recommended response

Retrying can succeed after contention clears. `execute()` retries classified
lock failures within its attempt and time limits. If a guarded update lost
a race, read the ref again and recompute the update against its current value
before retrying. A lock error thrown directly by a custom runner reaches the
caller without an automatic retry. See the repository-lock guidance in
[Recipes](RECIPES.md).

### Related errors

[`GitPlumbingError`](#gitplumbingerror) covers a deadline or an ordinary Git
failure.

## `InvalidArgumentError`

### Meaning

`INVALID_ARGUMENT`. An option or argument violates the operation's contract.

### When it occurs

- A deadline is outside the supported range of 1 to 2,147,483,647 milliseconds.
  `index.js#L97-L113@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
- Object IDs use different formats from each other or from the repository.
  `src/domain/services/GitObjectFormat.js#L200-L215@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The argument was rejected before it could be used by the requested command.
Plumbing may already have run a read-only preflight, such as checking the
repository's object format. Earlier operations on the same session are
unaffected by this rejection.

### Recommended response

Do not retry unchanged arguments. Correct the input or use the repository it
belongs to, then try again.

### Related errors

[`ValidationError`](#validationerror) covers failures to validate a value.
[`UnsupportedCapabilityError`](#unsupportedcapabilityerror) covers an
environment that cannot perform the operation.

## `InvalidGitObjectTypeError`

### Meaning

`INVALID_GIT_OBJECT_TYPE`. Plumbing could not map a number or name to a Git
object type. See `details.type`.

### When it occurs

`GitObjectType` rejects an unrecognized value in its constructor or
`fromString()`.
`src/domain/value-objects/GitObjectType.js#L43-L64@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The type conversion runs no Git command and returns no object type.

### Recommended response

Retrying the same conversion will fail again. Correct the type at its source
and supply a supported value before trying again.

### Related errors

[`ValidationError`](#validationerror) covers other invalid domain values.
[`GitProtocolError`](#gitprotocolerror) can report an invalid type in Git's
reply.

## `ProhibitedFlagError`

### Meaning

`PROHIBITED_FLAG`. Plumbing refused a Git flag under its command policy.
See `details.flag`.

### When it occurs

The command sanitizer blocks prohibited flags such as `--git-dir` and
`--work-tree`, and rejects flags outside a command's allowlist.
`src/domain/services/CommandSanitizer.js#L301-L314@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
`src/domain/services/CommandSanitizer.js#L215-L222@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The rejected command was not sent to the runner.

### Recommended response

Retrying the same command will fail under the same policy. Remove the flag
or use an allowed API option, such as configuring `cwd` to select the
repository.

### Related errors

[`ValidationError`](#validationerror) covers a disallowed command or an
invalid argument list.

## `SessionTerminatedError`

### Meaning

`SESSION_TERMINATED`. An explicit `terminate()` on a merge-tree session
abandoned a running or queued call.

### When it occurs

The call was starting or running when the session was terminated, or it was
waiting in the queue and had yet to start.
`src/infrastructure/protocols/GitMergeTreeSession.js#L95-L105@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
`src/infrastructure/protocols/GitMergeTreeSession.js#L188-L191@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
`src/infrastructure/protocols/GitMergeTreeSession.js#L254-L265@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

A queued call never started Git. A running call returns no partial batch.
Its `details.index` gives the number of answers read before the failure.
Results returned by earlier successful calls remain usable.

### Recommended response

The terminated session cannot be retried. If the caller still needs the
result, open a new session and submit the call again.

### Related errors

[`GitProtocolError`](#gitprotocolerror) covers a new call to a closed
session. [`GitPlumbingError`](#gitplumbingerror) covers a session deadline.

## `UnreadOutputLimitError`

### Meaning

`UNREAD_OUTPUT_LIMIT_EXCEEDED`. A subprocess output stream exceeded the
amount the runner retains while the caller is not reading it. See
`details.maxUnreadBytes`.

### When it occurs

The Node and Web Stream adapters fail the caller's stream once the unread
bytes exceed their limit. The Web Stream adapter is used by Bun and Deno.
`src/infrastructure/adapters/node/StoppableNodeStream.js#L101-L121@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
`src/infrastructure/StoppableWebStream.js#L127-L137@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The failed stream cannot supply the discarded bytes. The runner keeps
draining the pipe so Git can finish. The result from `finished` reports the
command outcome independently. A zero exit code does not make the stream
complete.

### Recommended response

Reading the same stream again cannot recover the output. Read the stream
promptly on a new invocation if the command is safe to repeat. For a write,
check `finished` and verify repository state first. A separate read may
recover the information you need without running the write again.

### Related errors

[`GitPlumbingError`](#gitplumbingerror) can wrap a collection failure,
including when a one-shot call exceeds its own output limit.

## `UnsupportedCapabilityError`

### Meaning

`UNSUPPORTED_CAPABILITY`. The runner, Git installation, or repository
cannot support the requested operation. See `details.capability` and, for an
unrecognized object format, `details.objectFormat`.

### When it occurs

- A custom runner lacks duplex or isolated sessions.
  `index.js#L774-L782@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
- Git or the repository fails the capability check, for example with a
  shallow or partial clone, an older Git version, or an unknown object format.
  `index.js#L574-L585@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
  `index.js#L618-L628@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
  `src/domain/services/GitObjectFormat.js#L181-L189@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
  `src/infrastructure/protocols/GitMergeTreeSession.js#L285-L289@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The indicated capability was unavailable when checked. A refusal during
preflight prevents the requested command from starting. A probe or a Git
process that reports an unsupported option may already have run.

### Recommended response

Retrying can succeed after the environment changes. Provide a compatible
runner, upgrade Git, or use a repository that supports the operation. For an
empty or invalid object-format answer from a custom runner, fix its
`rev-parse` response before trying again.

### Related errors

[`InvalidArgumentError`](#invalidargumenterror) covers a supported operation
with invalid inputs. See [Custom Runners](CUSTOM_RUNNERS.md) for the session
and object-format contracts.

## `ValidationError`

### Meaning

`VALIDATION_ERROR`. A value failed validation for its intended use.

### When it occurs

- A domain value fails a check, such as a malformed object ID passed to
  `GitSha.from()`.
  `src/domain/value-objects/GitSha.js#L40-L52@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
- A command's argument list has an invalid shape, is too long, or names a
  disallowed command.
  `src/domain/services/CommandSanitizer.js#L252-L276@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`
  `src/domain/services/CommandSanitizer.js#L317-L322@7e82006e833452dd0f77d9c611fc6dceca3ec4ee`

### What remains trustworthy

The rejected value was never accepted as a valid domain object or command
argument list. The sanitizer raises this error before the rejected command
reaches the runner. A larger operation may already have read or changed
repository state before reaching a later validation step.

### Recommended response

Retrying unchanged input against the same rules will fail. Use `operation`
and `details` to locate and correct the failing value. If the request already
started a sequence of writes, check their results before rerunning it.

### Related errors

[`InvalidArgumentError`](#invalidargumenterror) covers operation-specific
argument rules. [`InvalidGitObjectTypeError`](#invalidgitobjecttypeerror) and
[`ProhibitedFlagError`](#prohibitedflagerror) identify specific refusals.
