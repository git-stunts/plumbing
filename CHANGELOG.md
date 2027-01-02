# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.0.0] - 2027-01-02

Start with the [upgrade guide](UPGRADING.md). Run the included scanner before changing a 2.x or 3.x application. The final release includes both candidates below and the following fixes and additions since rc.2.

### Added

- Export `GitCommit` and `GitTreeEntry` from `@git-stunts/plumbing` so callers can pass instances to `writeCommit()` and `GitTree.addEntry()` (git-stunts/plumbing#113).
- The [4.x upgrade guide](UPGRADING.md) walks 2.x and 3.x consumers through the scanner findings and 4.0.0 behavior changes, with a lazy stream example and dependency resolution guidance (#74).
- `scripts/check-upgrade-4.js` reports likely 4.x upgrade hazards in a consumer checkout, with file, line and remedy. Pass `--json` for one JSON object per finding (#73).
- The [error catalog](docs/ERROR_CATALOG.md) documents every exported error class, with recovery and retry guidance. The test suite checks the catalog against the package exports (#64).

### Fixed

- `createCommitFromFiles()` now rejects missing or empty `files` with a `ValidationError` before running Git. An empty collection used to fail at `git mktree`, and `null` or `undefined` produced a `TypeError` (git-stunts/plumbing#96).
- **BREAKING** A deadline that interrupts stdout now fails the read with `GitPlumbingError` and `details.timedOut: true`. A command or session used to give a reader only the bytes received so far and report a clean end. Stderr still ends cleanly. Await `finished` and check `code` and `timedOut` even after a successful read (git-stunts/plumbing#93).
- **BREAKING** When a Node stream is destroyed before its end, `GitStream.getReader().read()` now rejects with the stream error or with `GitPlumbingError` and `details.code: 'OUTPUT_CLOSED_EARLY'`. It used to report `done`. Async iteration and `collect()` now report the same typed error for an unexplained close. This includes a subprocess pipe that closes before it reaches its end. A pending read also rejects if the source was destroyed with `emitClose: false`, which previously left the read waiting indefinitely. Intentional cancellation is unchanged (git-stunts/plumbing#97).
- **BREAKING** **A name that contains `lock` is no longer a locked repository**: git puts the names of paths and refs in its messages, and exit code 128 with the text `lock` anywhere gave `GitRepositoryLockedError`. So `git cat-file blob HEAD:docs/lock.md` for a missing path ran three times and reported a lock. plumbing now reads only what git itself says about a lock: a lock file that exists, or a ref that git cannot lock (git-stunts/plumbing#112). What changes for a caller:
  - A failure that only has the text, such as a missing `blocks.txt`, a ref with a bad name or a locked working tree, is a `GitPlumbingError` with git's exit code in `details.code`, and runs one time. So is a lock file that git could not create for another reason than its existence, such as `Permission denied`.
  - A lock file that exists is now `GIT_REPOSITORY_LOCKED`, and is retried, for each exit code. `git update-ref -d` and `git symbolic-ref` give 1 for it, and `git config` gives 255; these were a plain `GitPlumbingError` before.
  - A failed compare-and-swap of `update-ref` does not change: git says `cannot lock ref`, so it stays `GIT_REPOSITORY_LOCKED`.
- **BREAKING** **A command that gave no exit code no longer reports one**: when a deadline or a signal ended git, or git did not start, the error of `execute()` carried a number that git never gave: 1 on Node, 137 on Bun and Deno. Several git commands use exit code 1 for "no", so a caller read a killed `git symbolic-ref --quiet` as "not a symbolic ref" and could replace the ref. `details.code` is now `null` in these cases on every runtime, and `details.signal`, `details.timedOut` or `details.originalError` gives the reason. An exit code that git gave does not change (git-stunts/plumbing#115, git-stunts/plumbing#109, git-stunts/plumbing#110). What changes for a caller:
  - `details.code`, and `code` in the result of `executeStream()`, of a session and of the built-in runners, can be `null`. Compare with `=== 0` or `!== 0`. `code ?? 0` and `code || 0` read `null` as success.
  - The messages are `Git command timed out (SIGKILL)`, `Git command was killed by SIGTERM` and `Git command gave no exit code: <cause>`. `Git command timed out (code …)` no longer exists. The errors of the typed sessions name the same endings.
  - `executeWithStatus()` rejects when a signal ended the command, when it did not start on Node, and when a custom runner reports no code. It returned a status of 1, 137 or 0. Its error has `details.code: null`, also when the program did not start.
  - The error of `changedFiles()` for a `git diff-tree` that a signal ended has the signal in `details.signal`.
  - A custom runner that reports a number together with `timedOut: true`, a `signal` or an `error` gets the same treatment, also for 0 and for 128 with lock text in stderr. It should report `null`.
  - A custom rule of `GitErrorClassifier` receives `null` as the code of such a command, so a rule that matched 137 no longer matches. `test(code, stderr, signal)` now receives the signal, and `create()` too. Which built-in failures are retried does not change.
- **BREAKING** **A session whose process did not exit is never a success**: when a custom session runner reported `code: 0` together with a `signal`, `changedFiles()` returned an empty or partial list as a complete one, a merge-tree batch returned its answers, and `close()` of a mktree, cat-file, update-ref or fast-import session resolved. Each one now rejects and names the signal. `finished` of a `CommandSession` has `code: null` when the runner reports a `signal` or `timedOut: true`, whatever number it reports. `terminate()` and `abort()` still resolve. The built-in runners already report `null`, so nothing changes for them (git-stunts/plumbing#116).

### Security

- `writeTree()` reads and validates each entry's mode and object id once when it builds `git mktree` input. An invalid mode or malformed id set after construction raises `ValidationError` before any Git process starts. The same id is checked against the repository's object format before `git mktree` runs. The entry type comes from the validated mode, including `commit` for gitlinks (git-stunts/plumbing#95).

### [4.0.0-rc.2] - 2026-12-29

The second release candidate for 4.0.0, published under the npm `next` tag (`npm install @git-stunts/plumbing@next`). The entries marked **BREAKING** change what a timeout and the retry budget do to a command's outcome, what `execute()` and `executeStream()` do with a `timeout` key, how an error from another copy of plumbing is handled, and how an empty object-format answer is read. The open issues of the `v4.0.0` milestone land before 4.0.0 final.

#### Added

- **Stable error codes, recognised across package copies**: every plumbing error now carries a stable string `code` naming its class (`GIT_PLUMBING_ERROR`, `GIT_OBJECT_MISSING`, `GIT_REPOSITORY_LOCKED`, `GIT_PROTOCOL_ERROR`, `INVALID_ARGUMENT`, `INVALID_GIT_OBJECT_TYPE`, `PROHIBITED_FLAG`, `VALIDATION_ERROR`, `UNSUPPORTED_CAPABILITY`, `UNREAD_OUTPUT_LIMIT_EXCEEDED`, `SESSION_TERMINATED`), listed in the frozen `PlumbingErrorCode` map, and a brand under `Symbol.for('@git-stunts/plumbing/error')`. The new `isPlumbingError(err, code?)` checks the brand and the code, never the prototype chain, so it recognises an error from a different installed copy of plumbing 4.0.0 or later, where `instanceof` fails; copies before 4.0.0 set no brand. A code argument that is not a string matches nothing, and it never throws. A consumer subclass keeps a `code` it defines on its prototype. Both are exported from `@git-stunts/plumbing` and `@git-stunts/plumbing/errors`. Codes are part of the public contract and are never renamed or reused. `details.code` keeps its current value, and `instanceof` still works within one copy (git-stunts/plumbing#70).
- **The object-format read, for runner authors**: `docs/CUSTOM_RUNNERS.md` explains the `git rev-parse --show-object-format` calls a custom runner receives from `updateRef()`, `writeTree()`, `writeCommit()`, `changedFiles()` and merge-tree sessions, which answers are accepted, read as `sha1` or refused, and that a refused answer is not remembered (git-stunts/plumbing#89).
- **A deadline per call**: `execute()` and `executeStream()` accept `timeout`, the deadline of the git process in milliseconds. `execute()` gives it to every attempt, and it is separate from `retryPolicy.totalTimeout`, which decides only whether another attempt may start. Without it the deadline stays 120,000 ms. A value that is not an integer from 1 to 2,147,483,647, the longest a JavaScript timer can wait, is an `InvalidArgumentError`, and no process starts. A long command such as `git repack` can now have more time without a custom runner (git-stunts/plumbing#103).

#### Changed

- The GitHub issue templates match the current canonical Taskalisk text. The fixed `# <Type>` heading, the execution prompt and the numbered sections are gone: each card now opens with Outcome, Scope, Out of scope, Prerequisites, Safe intermediate state and Acceptance, and ends with Risks and Definition of Done. The Bug, Feature and Task cards also have Contracts touched and Docs and changelog before Risks. The `issue-dag/2` frontmatter block and the template labels are unchanged; the Bug template's `about` text now says "No Approach" instead of "No Proposed Solution". Only `.id` is local. This doesn't affect the published package.

- **BREAKING** **plumbing passes on errors from another copy of plumbing**: `execute()`, `executeStream()` and `openSession()` pass a plumbing error raised by a runner built against another copy (4.0.0 or later) through unchanged instead of wrapping it in a new `GitPlumbingError`; another copy's `GitRepositoryLockedError` is retried when a custom classifier rule returns it, though not when a runner throws it; and an mktree session recognises another copy's closed-input error as a closed pipe. Within one copy nothing changes, and `instanceof` still works there. Such an error used to reach the caller wrapped, so `instanceof GitPlumbingError` held for it; it now reaches the caller as the other copy raised it, and `instanceof` against this copy fails. Match it with `isPlumbingError(err, code)` instead (git-stunts/plumbing#70).
- **BREAKING**: An empty or whitespace-only answer to `git rev-parse --show-object-format` is no longer read as a SHA-1 repository. No git prints nothing: git 2.29 and later print `sha1` or `sha256`, and older git prints the option back, which is still read as `sha1`. An empty answer comes from a custom runner or `plumbing` object that returns `''` for calls it does not handle, and reading it as `sha1` and remembering it let a 40-digit id through to git in a SHA-256 repository, where git expands it as an abbreviation. `updateRef()`, and `writeTree()` and `writeCommit()` given object ids, now refuse it with an `UnsupportedCapabilityError`, run no write, and read the format again on the next call. A custom runner that relied on `''` meaning SHA-1 must answer the repository's format, `sha1` or `sha256`, or let git answer (git-stunts/plumbing#47).
- **BREAKING** **The retry budget no longer overrides a command's outcome**: `retryPolicy.totalTimeout` (default 30,000 ms) now decides only whether another attempt may start. A command that ends after it returns its output if it succeeded, or rejects with its own classified error if it failed; both used to reject with `Total operation timeout exceeded after …ms`, so a 31-second `git repack` that had succeeded was reported as a failure. No retry starts at or after the cutoff, including when the backoff reaches it or its timer wakes late, and the call then rejects with the last attempt's error. The `Total operation timeout exceeded` error, with its `details.elapsedTotal` and `details.totalTimeout`, no longer exists. This affects every method that runs git through `execute()`. A caller that matched that error, or used `totalTimeout` as the deadline of one long command, loses that effect; the budget never stopped the process, it only discarded the result once the process had ended. Use the new `timeout` option for a deadline (git-stunts/plumbing#104).
- **BREAKING** **`execute()` and `executeStream()` no longer ignore a `timeout` key**: before the option existed they dropped it, and every command ran with the 120,000 ms deadline. A caller that already passes one now gets what it says: a valid value is the deadline of each attempt, and `0`, `null`, a string or any other value that is not an integer from 1 to 2,147,483,647 is an `InvalidArgumentError` before git runs. `undefined` still means the default (git-stunts/plumbing#103).
- **`changedFiles()` refuses a `timeout` above 2,147,483,647 before it runs git**: the refusal is now an `InvalidArgumentError` (`timeout must be at most 2147483647`), the same rule as the new option of `execute()` and `executeStream()`. It used to come from the session's option schema, as a plain `GitPlumbingError`, after `changedFiles()` had already run several git commands (git-stunts/plumbing#103).
- **BREAKING** **`executeWithStatus()` rejects when the command timed out**: it returned the partial output, with status 0 when a custom runner reported `code: 0`, or with the kill's exit code (1 on Node, 137 on Bun and Deno) from the built-in runners, and nothing said that the command had been stopped. It now rejects with the error `execute()` raises: `Git command timed out (code …)`, `details.timedOut: true`, and the partial output in `details.stdout`. A command that completes still returns its output and its status, zero or not. A caller that read a nonzero status as an answer now gets an error for a timeout, so handle `details.timedOut`. `changedFiles()` therefore no longer reports an object as missing (`GIT_OBJECT_MISSING`) when the check for it timed out, and `openMergeTreeSession()` no longer takes a repository for a full clone when that check timed out (git-stunts/plumbing#105).

#### Fixed

- **Gitlink entries in written trees**: `GitTree.toMktreeFormat()` takes each entry's type from its mode, so a mode-`160000` gitlink (a submodule commit) is written as `160000 commit <id>\t<path>`, not `blob`. `GitPersistenceService.writeTree()` can now write a tree that holds a gitlink entry, in SHA-1 and SHA-256 repositories; before, `git mktree` refused it with `object type (blob) doesn't match mode type (commit)`. This writes the tree entry only: plumbing does not write `.gitmodules`, and it does not clone, fetch or update submodules. Every other tree is written as before (git-stunts/plumbing#46).
- The `UnsupportedCapabilityError` that refuses an object format plumbing does not know now names git's answer, quoted, as in `The repository's object format is "sha3"; updateRef supports sha1 and sha256 repositories`, and says `The repository's object format answer was empty` for an empty answer, where it used to read `object format is ;`. The error's `details.objectFormat` still holds the format value used for the refusal (git-stunts/plumbing#88).
- **Prepended `data` readers resume a Node output view paused for nobody**: after the last reader of a flowing Node output view detached, a reader that attached with `prependListener('data', fn)` or `prependOnceListener('data', fn)` received nothing, because only `on`, `addListener`, `once` and `pipe` resumed the paused view. Both prepend methods now resume it: a `prependListener` reader gets the rest of the output, every byte once and in order, and a `prependOnceListener` reader gets the next chunk, after which the view waits, paused, for the next reader, which gets the remaining bytes. A reader that detaches with `removeAllListeners()` and no argument still loses the rest of the output, whichever way the next reader attaches; that bug predates this fix and is tracked in git-stunts/plumbing#91. A view nobody has read yet still does not start flowing on `prependListener('data')`, matching Node (git-stunts/plumbing#48).
- **A timeout reported with exit code 0 is a timeout**: when a custom runner resolved with `timedOut: true` and `code: 0`, `execute()` returned the partial output as success. It now rejects with `Git command timed out (code 0)` and `details.timedOut: true`, whatever the exit code, and keeps the partial output in `details.stdout`. The built-in Node, Bun and Deno runners already report a nonzero code with a timeout, so nothing changes for them (git-stunts/plumbing#98).
- **Documented examples use what the package has**: the README quick start and eight more examples in `GUIDE.md` and `ADVANCED_GUIDE.md` called `execute()`, `executeStream()` or a session method on the result of `createRepository()`, or on an object the guide had not made. That result is a `GitRepositoryService`, which has none of them, so a copied example failed with `TypeError: git.execute is not a function`. They now use the instance from `createDefault()`. The examples in `docs/RECIPES.md` and `docs/COMMIT_LIFECYCLE.md` called the async factories without `await` and imported `GitCommit` and `GitTreeEntry`, which the package does not export; they now await the factories, give `GitTree` plain entries and write the commit with `git commit-tree`. The streaming examples in `ADVANCED_GUIDE.md` and `docs/RECIPES.md` check `timedOut`. A test reads the README, both guides and three documents in `docs/` as text. It checks that names imported from the package are exported, and that exported names are imported somewhere earlier in the same document; that the factories, and async calls whose result is assigned, are awaited; that methods exist on the objects the examples make with a factory or `new`; and that options written in a call are ones a destructured first parameter accepts. It does not run the examples, and does not check values, factory options, or an unawaited call whose result is dropped (git-stunts/plumbing#106).

#### Security

- **Tree entry paths can no longer add, cut or unquote `git mktree` entries**: `git mktree` reads one entry per line, so a newline in a caller-supplied path such as `"a\n160000 commit <id>\tsmuggled"` ended its line early and wrote an entry the caller never supplied, and a NUL byte cut the name git kept. A tree entry path holding a newline or a NUL byte is now a `ValidationError`, from `GitTreeEntry`, `GitTree`, `GitTreeBuilder` and `createCommitFromFiles()`, before any git runs. `writeTree()` reads and checks every path once more as it serializes the tree and writes the value it checked, so a path changed in an entry after it was built is refused too, and `createCommitFromFiles()` checks every file path before it writes any blob. git also C-unquoted a path that starts with `"` and dropped anything after the closing quote, so `"x"` was stored as `x`, `"\056git"` as `.git`, `"same"` beside `same` as a duplicate entry, and a lone `"` was refused; such a path is now written C-quoted, so git stores it byte for byte. Every path that was accepted before and holds neither byte is still accepted. A path holding an unpaired UTF-16 surrogate is still written as U+FFFD, as before. Releases v2.7.0 through 4.0.0-rc.1 are affected; to check trees already written from untrusted names, compare `git ls-tree -z` with the names supplied, or run `git fsck --strict`, which reports `.git` entries and duplicate entries (git-stunts/plumbing#84).

### [4.0.0-rc.1] - 2026-12-01

The first release candidate for 4.0.0, published under the npm `next` tag (`npm install @git-stunts/plumbing@next`). The entries marked **BREAKING** change how a command or session completes, what a timeout reports, and which object ids are accepted. Before 4.0.0 final, the `v4.0.0` milestone also lands git-stunts/plumbing#46, #47, #48 and #64.

#### Added

- **Declaring a signal handler plumbing cannot see**: `declareSignalHandler(signal)` declares that the application handles `SIGINT`, `SIGTERM` or `SIGHUP` itself, for a listener plumbing cannot see, such as one a Deno application added before plumbing was loaded. While the declaration stands, plumbing passes the signal on to running commands but neither raises it again nor, on Deno, exits the process. It returns a function that withdraws the declaration; withdrawing twice is harmless. Any other signal throws `InvalidArgumentError`. Declarations are shared by every copy of plumbing in the process (git-stunts/plumbing#35).
- **Typed changed-files read**: `changedFiles({ base, head, renames, attributesFrom })`
  returns one validated `GitChangedFile` per file changed between two
  commits, from one isolated
  `git --attr-source=<attributesFrom> diff-tree -r -z --raw --numstat --no-abbrev`:
  its status (`A`, `M`, `D`, `R`, `C`, `T`), rename or copy score, both modes
  and object ids, and its line counts. A rename is one entry with
  `previousPath`; a binary file is `binary: true` with `null` counts;
  `pathBytes` and `previousPathBytes` keep paths that are not UTF-8 exact and
  return copies. The answer depends only on the commits: git runs with the
  merge-tree session's isolation (no global, system or repository
  configuration or attributes, no working tree) with `core.bigFileThreshold`
  pinned and `-l0`, and attributes come from `attributesFrom` (default
  `head`). git's own configuration does reach plumbing commands such as
  `diff-tree` (`diff.renameLimit`, `diff.<driver>.binary`, `core.*`); the
  isolation, not the choice of plumbing command, is what keeps it out.
  `RENAME_DETECTION_SKIPPED`, `GIT_STDERR_WARNING`, `GIT_OBJECT_MISSING`,
  `GIT_DIFF_TREE_FAILED` and `OUTPUT_LIMIT_EXCEEDED` name the failures.
  Needs git 2.41 or later (git-stunts/plumbing#28).
- **Batched, isolated merge answers**: `openMergeTreeSession({ attributesFrom })`
  answers each `mergeMany()` batch with one
  `git merge-tree --write-tree --stdin -z --name-only` process and returns
  typed `GitMergeResult` values (`clean` with a tree,
  `conflicted` with a tree and its paths, possibly none). Plumbing runs it with
  no user configuration: no global or system configuration or attributes,
  `core.attributesFile=/dev/null`, and a plumbing-owned git directory in place
  of the repository's, so the clone's configuration and `info/attributes` do
  not reach a merge, while the committed `.gitattributes` at `attributesFrom`
  do (`--attr-source`). Replace refs and `info/grafts` are therefore ignored,
  and `core.sharedRepository` is not honoured. It needs git 2.43 or later
  (`merge-tree --stdin` arrived in 2.39 and `--attr-source` in 2.41, but 2.41
  and 2.42 crash on the two together; git commit e95bafc52f). An older git, a
  shallow clone, a partial clone, or a session runner without the new
  `isolation` capability is an `UnsupportedCapabilityError` at open
  (git-stunts/plumbing#27).
- **SHA-256 repositories in the typed APIs**: `GitSha` holds a SHA-256 id
  (64 hex digits) as well as a SHA-1 one (40), and its new `format` getter
  reports `sha1` or `sha256` from the length. `GitSha.emptyTree(format)` names
  the empty tree of either format. `changedFiles()` and
  `openMergeTreeSession()` answer in SHA-256 repositories exactly as
  `git diff-tree` and `git merge-tree` do there, instead of refusing them with
  `UnsupportedCapabilityError`: they read the repository's format once
  (`rev-parse --show-object-format`) and refuse an id of the other format, in
  any argument or `mergeMany()` pair, with an `InvalidArgumentError` naming
  both formats before git sees it; ids of two formats in one call are refused
  before any git runs. `GitChangedFile` and `GitMergeResult` hold ids of
  either format; a changed file's two ids are of one format, and its null id
  is that format's. The plumbing-owned git directory of an isolated session
  takes the repository's object format. `GitSha.EMPTY_TREE`,
  `GitSha.EMPTY_TREE_VALUE`, `GitSha.LENGTH` and `plumbing.emptyTree` stay
  SHA-1. Repositories with `compatObjectFormat` are not supported
  (git-stunts/plumbing#34).
- **One object format per call and per value**: `updateRef()`, `writeTree()`
  and `writeCommit()` refuse an id of the other format than the repository's
  with an `InvalidArgumentError` naming both formats, before the git that
  would receive it runs: in a SHA-1 repository a 64-digit id no longer reaches
  git, and in a SHA-256 repository `update-ref` no longer expands a 40-digit
  id as an abbreviation. Those three read the repository's format once per
  `GitPlumbing` whose `cwd` is an absolute path and remember it; on a relative
  `cwd` (`.`, the default), which follows the process from one repository to
  another, they read it on every call, and run the read and the write in the
  directory that was current when the call started, so a `process.chdir()`
  meanwhile cannot send the write to another repository. `changedFiles()` and
  `openMergeTreeSession()` read the format on every call, in the `rev-parse`
  that finds the objects directory, so it costs them no extra git, and on an
  absolute `cwd` they remember it for the other three. `writeTree()` and
  `writeCommit()` take every id they send before the format read, so git
  receives exactly the ids they checked.
  `GitCommit` and `GitTree` refuse ids of two formats with a
  `ValidationError`. `GitTree.empty(format)` names the empty tree of either
  format; without a format it is the SHA-1 empty tree, as before. An object
  format other than `sha1` or `sha256` is an `UnsupportedCapabilityError`
  whose message names the repository's format, and is not remembered. git
  before 2.29 does not know `--show-object-format` and prints it back (or
  nothing); `updateRef()`, `writeTree()` and `writeCommit()` read exactly
  those two answers as a SHA-1 repository, since SHA-256 repositories need
  git 2.29 or later. `changedFiles()` (git 2.41 or later) and merge-tree
  sessions (git 2.43 or later) accept `sha1` and `sha256` alone
  (git-stunts/plumbing#34).
- `terminate()` on a merge-tree session rejects the running and every queued
  call with the new `SessionTerminatedError` (`SESSION_TERMINATED`). A failure
  plumbing raised itself (`OUTPUT_LIMIT_EXCEEDED`, `GIT_PROTOCOL_ERROR`) keeps
  its code when git also wrote to stderr; git dying of a signal is
  `MERGE_TREE_FAILED`.
- The plumbing-owned git directory is held in the live-resource registry, so
  it is removed when the process exits or is signalled with a session open.
- `CommandSanitizer` allows `merge-tree` with the session's flags only.
- Session runners accept an optional `isolation` option and declare it through
  `sessionRunner.capabilities`; `ByteReader.readUntil()` reads NUL-terminated
  fields.
- **Geometric Repack**: The command sanitizer now accepts exactly one `repack`
  form, `repack --geometric=2 -d`, with the two flags in either order. It
  refuses every other form: positional arguments, `--`, global options before
  the command, other flags such as `-a`, `-A`, `--cruft`, or
  `--unpack-unreachable`, other geometric factors, and repeated flags.
  `repack` is in the static allowlist, so callers do not need
  `CommandSanitizer.allow()` (git-stunts/plumbing#26).

#### Fixed

- **Deadlines stop the whole process group**: The Node, Bun, and Deno runners
  start each command as the leader of a new process group. At the deadline of
  `run()` or of a session opened with a `timeout`, they send `SIGKILL` to the
  group, so helpers git started (remote helpers, hooks, pagers, credential
  helpers) stop with it, and they end both output pipes, so a pipe held open
  by any process no longer holds the caller past the deadline
  (git-stunts/plumbing#29). `terminate()` sends `SIGTERM` to the group.
- **Git does not outlive its parent**: Because each command leads its own
  group, a terminal's Ctrl-C no longer reaches it directly. While any command
  or session runs, plumbing listens for `SIGINT`, `SIGTERM` and `SIGHUP`
  (`Deno.addSignalListener` on Deno), first among the process's listeners. It
  sends the same signal to every live group, and the groups stay tracked, so a
  group that survives that signal still receives a later one. With no other
  listener for the signal, plumbing then removes its listeners and raises the
  signal again on the current process, so the process ends as it would have
  without plumbing. If the application has its own listener, `once()` ones
  included, plumbing does not raise it again (on Deno, see the next entry).
  On process exit (`unload` on Deno) plumbing sends `SIGTERM` to every live
  group synchronously; a helper that ignores `SIGTERM` can keep running. The
  listeners are removed when the last command completes.
- **Deno sees the application's own signal listeners**: Deno has no way to count signal listeners, so plumbing wraps `Deno.addSignalListener` and `Deno.removeSignalListener` when it is loaded and records the listeners the application adds through them; it registers no listener of its own with Deno for this. A listener removed through the wrapper still counts until the next microtask checkpoint, so one that removes itself as it runs, as `once()` would, still counts for that delivery. Because Deno can complete several async operations before it runs microtasks, a signal that arrives in the same batch as the removal of the application's last listener still sees that listener: plumbing passes the signal on but does not end the process for it, erring towards not ending the process. With such a listener, plumbing forwards the signal to its groups but does not raise it again, so the application's listener no longer sees it twice, and under a scoped `--allow-run` an application that handles `SIGINT` is no longer exited with status 130. Deno still holds the application's own function, so a `removeSignalListener` saved before plumbing loaded removes it and leaves nothing of plumbing's registered; plumbing does not see that removal, and keeps counting the listener while it runs a command, so from then on, for as long as a command runs, that signal is passed on to the command but does not end the process. Removing a listener through a saved `removeSignalListener` is therefore not supported; calling `Deno.removeSignalListener` with the same function as well clears plumbing's record. A frozen or read-only Deno namespace is left unchanged and loading plumbing does not throw; plumbing then sees no listeners on it, so when Deno refuses the self-signal it exits with `128 + signal number` (130 for `SIGINT`) unless the application has declared its handler. If something later replaces plumbing's wrapper, plumbing never exits the process for a self-signal Deno refuses, and keeps tracking the commands that survive the signal, so a later signal or the process's `unload` still reaches them, including an `unload` that another listener for the same signal causes with `Deno.exit()`; a command that such a listener starts is not sent that same signal. Listeners added before plumbing is loaded cannot be seen; declare them with `declareSignalHandler()`. On every runtime, the signal listeners of another copy of plumbing in the process no longer count as the application's. On Deno, a copy that exits the process for a refused self-signal does so once the signal's delivery is over, so every other copy has passed the signal on to its own commands first (git-stunts/plumbing#35).
- **A Node reader that detaches mid-read no longer stalls the child**: If a reader removed its `data` or `readable` listener while the pipe was paused for it, the pipe stayed paused and the child stalled on a full pipe until its deadline, or forever without one. A flowing reader that removed its last `data` listener left the view flowing, so the rest of the output was emitted to nobody and lost. When the last reader leaves, the view now stops flowing and the pipe resumes, and the rest of the output goes to the bounded buffer for a later reader. `removeAllListeners()` on the view keeps plumbing's own listeners, so passing the bound fails the view with `UnreadOutputLimitError` instead of an uncaught error (git-stunts/plumbing#35).
- **Completion never waits on output nobody reads**: Both output pipes are
  drained continuously. While nobody reads stdout, the runner keeps up to
  10 MiB (`DEFAULT_MAX_BUFFER_SIZE`) for a later reader; a reader that reads
  sets the pace itself, with a bounded read-ahead whose size depends on the
  runtime. A terminated session whose
  output was never read, a Bun session that exits with output unread, and a
  `run()` whose caller awaits `exitPromise` before reading no longer hang or
  wait for the deadline. `terminate()` releases stdout at once and stderr once
  git has exited.
- **stderr is complete when a command completes**: The Node runner used to resolve `exitPromise` on the child's `exit` event, which Node emits before the stdio pipes close, so a short git failure under concurrency could report exit 128 with empty stderr, and a compare-and-swap race classified as a generic `GitPlumbingError` instead of `GitRepositoryLockedError`. Completion on every runtime now waits for both pipes to end after the exit (since the process-group work above), and the stderr returned is everything git wrote up to the stderr bound. After a deadline, `exitPromise` and `finished` also wait for both released pipes to close before reporting `timedOut: true`; releasing a pipe closes it, so a helper that holds the other end still cannot hold the caller. Tests cover stderr that arrives after the exit event, settlement once across `error`, `exit` and `close`, the shared completion contract on Node and Web streams, and many concurrent short failures on Node, Bun and Deno (git-stunts/plumbing#9).
- **Input a command never reads**: A `run()` whose child exits without reading
  its `input` reports the child's exit status. Node no longer crashes on an
  unhandled `EPIPE`, Bun no longer leaves an unhandled rejection, and Deno no
  longer writes the input before arming the deadline.
- **Timeouts say so**: An `execute()` stopped at its deadline fails with
  `Git command timed out (code …)` and `details.timedOut: true`, and is not
  retried, instead of presenting the kill's exit code as git's own failure.
- **No group id is signalled twice**: After `SIGKILL` reached a group, or
  after the command completed, its id is never signalled again, so a reused
  pid is never signalled; `terminate()` after a deadline does nothing.

#### Changed

- Prerelease versions (any version with a `-`) publish to npm under the `next` dist-tag and as GitHub prereleases, so `npm install @git-stunts/plumbing` keeps resolving to the latest stable release.
- The repository's GitHub issue forms are the Taskalisk templates (Bug, Feature, Task, Decision, Research, Investigation, Spike), each opening with an `issue-dag/2` frontmatter block. This doesn't affect the published package.
- **BREAKING**: SHA-256 object ids. `GitSha.from()` accepts 64 hex digits as
  well as 40, so a 64-digit string it used to reject as invalid is now a
  valid `GitSha`; so do `GitShaSchema` and every value built on it
  (`GitCommit`, `GitTree`, `GitTreeEntry`, `GitBlob`, `GitMergeResult`) and
  `GitChangedFile`. Code that assumed a `GitSha` is 40 digits should read its
  `format`. The message of an invalid id is now
  `Invalid SHA-1 hash or SHA-256 hash: …`. A 64-digit id given to
  `updateRef()`, `writeTree()` or `writeCommit()` in a SHA-1 repository is an
  `InvalidArgumentError` where it was a `ValidationError`, and those calls
  read the repository's format: once per `GitPlumbing` on an absolute `cwd`,
  on every call on a relative one. A custom `plumbing`
  object (a stub or wrapper with `execute`) given to `GitRepositoryService` or
  `GitPersistenceService` therefore receives one
  `execute({ args: ['rev-parse', '--show-object-format'] })` call per instance
  before its first `updateRef()`, `writeTree()` or `writeCommit()` with ids
  (one per call if its `cwd` is a relative path),
  and must answer `sha1` or `sha256`, lowercase, as git does. An empty answer
  or exactly `--show-object-format`, which git before 2.29 gives, is read as
  `sha1`; any other answer is an `UnsupportedCapabilityError`
  (git-stunts/plumbing#34).
- **BREAKING**: A command or session is complete when it has exited and both
  of its pipes have ended, not at exit alone. A helper that outlives git and
  holds a pipe now makes the call time out at its deadline, with
  `timedOut: true` and a nonzero `code`, instead of hanging. A session without
  a `timeout` waits for such a helper until `terminate()`.
- **BREAKING**: More than 10 MiB of stdout arriving while nobody reads it fails
  the stream with `UnreadOutputLimitError` (`UNREAD_OUTPUT_LIMIT_EXCEEDED`);
  the rest is discarded so the command still finishes. On Bun the runner used
  to buffer without bound; on Node the call used to wait for its deadline.
- **BREAKING**: Timeout codes. A deadline that kills git now reports the
  runtime's code for a `SIGKILL`ed process: `137` on Bun and Deno (it was `1`
  with stderr `Command timed out`), still `1` on Node. `signal` is the signal
  the leader died of, whoever sent it: a deadline that kills git reports
  `timedOut: true` with `signal: "SIGKILL"`; a deadline that fires after git
  had exited, while a helper held a pipe, reports `timedOut: true` with git's
  own exit and `signal: null`, and a nonzero `code`. A process killed by a
  signal of its own reports `timedOut: false` and that `signal` from every
  runner and from sessions on Bun.
- **BREAKING**: On Bun and Deno, `run()` stderr is the bounded text the
  process wrote (no longer the literal `Command timed out` on a timeout).
- A result whose group signal was refused carries `groupSignalError`, and the
  leader alone was signalled. Deno needs unscoped `--allow-run` to signal a
  group (`Deno.kill(-pid)`); with a scoped one (`--allow-run=git`) every
  deadline and `terminate()` reports it.
- On Windows there are no process groups: the runners signal git alone, as
  before, and helpers git started are not stopped.
- The Node test image is `node:20-trixie-slim` (git 2.47.3), like the Bun and
  Deno images; `node:20-slim` installed git 2.39.5.
- The tests that start a support script build its path with `fileURLToPath`,
  so they pass in a checkout whose path contains a space or other
  percent-encoded character.

#### Security

- Developer-tool dependencies are updated so a complete `npm audit` (all
  dependency groups, default threshold, no ignore list) reports no findings:
  Vitest 3 to 4 (`^4.1.12`, which runs on Vite 8 and no longer uses
  tinypool), ESLint and `@eslint/js` 9 to 10, and `globals` (`^17.14.0`),
  which `eslint.config.js` imports and ESLint 9 used to supply, is now a
  declared development dependency. `package-lock.json` and `bun.lock` resolve
  the same versions. This clears every finding a complete `npm audit`
  reported: 16 affected packages (3 critical, 10 high, 3 moderate), all
  development dependencies, including `cross-spawn` 7.0.6 from ESLint 9, now
  7.1.2. Developing Plumbing now needs
  Node `^20.19.0 || ^22.13.0 || >=24`; runtime `dependencies` and the
  published `engines` floor are unchanged (git-stunts/plumbing#23).

## [3.3.3] - 2026-11-01

### Changed

- Upgrade `zod` from 3 to 4 (`^4.6.7`) to clear GHSA-mrhx-c7xc-m3w5. Validation
  error contexts keep their `errors` key, now filled from zod 4 `issues`. Where
  a schema sets no custom message, messages use zod 4 wording. Session results
  keep zod 3's promise semantics: a non-promise `finished` is rejected at once,
  and a malformed completion rejects when it settles.

## [3.3.2] - 2026-10-02

### Fixed

- Classify broken-pipe and already-closed mktree input as protocol failures so
  callers can invalidate stale sessions after external Git repacking. Preserve
  the original cause; unrelated transport and producer errors remain unchanged.


## [3.3.1] - 2026-09-07

### Fixed

- **Node Session Shutdown**: Input closure now settles when a child closes stdin
  without a `finish` event, including process completion before the stdin close
  notification, preventing persistent Git protocol shutdown and
  downstream session retirement from hanging. Reported input errors and process
  exit failures remain visible.

## [3.3.0] - 2026-08-23

### Added

- **Bounded Protocol Batches**: Added ordered `infoMany()`, `writeBlobs()`, and
  `writeMany()` operations for persistent cat-file, fast-import, and mktree
  sessions.
- **Persistent Ref Transactions**: Added `openUpdateRefSession()` for repeated,
  explicit update-ref transactions through one Git process, with unconditional,
  create-only, and compare-and-swap modes.
- **Reproducible Protocol Benchmark**: Added a Docker-only SHA-256 benchmark for
  latency, process topology, stdin writes, and exact object identity.

### Changed

- **Single-Write Batch Framing**: Bounded object and tree groups now enter Git
  through one backpressure-aware write after complete preflight validation.

### Fixed

- **Trusted Git Executable**: Shell runners inherit the operator's `PATH`, but
  per-call environment overrides can no longer select an arbitrary executable
  named `git`.

- **Trusted Git Configuration Discovery**: Shell runners continue to inherit an
  operator's `HOME`, `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL`, and `USERPROFILE`,
  but per-call environment overrides can no longer redirect those paths to
  caller-selected configuration.

- **Benchmark Output Paths**: Protocol benchmark option parsing now preserves
  equals signs in values.

- **Deterministic Formatting**: Prettier configuration now lives in the
  repository instead of depending on configuration in a checkout's parent
  directories.

- **Strict Cat-File Transcripts**: Metadata responses with non-protocol leading
  or trailing whitespace now poison the session instead of being normalized.

- **Exact Git Reference Validation**: Reference values now reject leading or
  trailing slashes and `.lock` path components before reaching Git protocol
  state.

- **User Git Configuration Reaches Git**: `EnvironmentPolicy` filtered out every
  variable git uses to locate the operator's configuration, so the spawned
  process could not read `~/.gitconfig`. Git fell back to inventing an identity
  from the system account and hostname, and commits were attributed to addresses
  such as `user@laptop.local` that exist nowhere and verify against nothing,
  while the operator's configured identity sat unread on disk. `HOME`,
  `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL` and `USERPROFILE` now pass through from
  the shell runner's inherited environment.

  Locating configuration is not the same as injecting it: per-call overrides
  for those discovery paths, `GIT_CONFIG_PARAMETERS`, `GIT_EXEC_PATH` and
  `GIT_TEMPLATE_DIR` remain blocked, so a caller still cannot push settings into
  the process directly.

  Callers that relied on git being unable to see user configuration — expecting a
  fixed synthetic author, or an environment where `core.*` settings could not
  apply — will observe different behavior and should pass `GIT_AUTHOR_*` /
  `GIT_COMMITTER_*` explicitly, which continue to take precedence.

## [3.2.0] - 2026-07-19

### Added

- **Persistent Git Protocol Sessions**: Added bounded, backpressured sessions
  for `git cat-file --batch`, `git mktree --batch -z`, and `git fast-import`.
- **Cross-Runtime Duplex Port**: Added an optional session runner contract for
  Node.js, Bun, Deno, and custom runners while preserving one-shot execution.

### Fixed

- **Session Contract Validation**: Normalized validation and process failures,
  bounded stderr collection, and hardened close, timeout, and poison behavior.

## [3.1.0] - 2026-07-13

### Added

- **Safe Prune Inspection**: Added `inspectPrunableObjects()` for streaming the
  loose unreachable objects Git would prune before a canonical UTC cutoff.

### Fixed

- **Sanitizer Memoization**: Replaced the lossy command-cache key so commands
  with different safety properties cannot collide.

## [3.0.3] - 2026-05-06

### Fixed

- **CI/CD Reliability**: Restored environment-based OIDC claim to match npm Trusted Publisher configuration.

## [3.0.2] - 2026-05-06

### Fixed

- **CI/CD Reliability**: Further modernization of the publishing workflow to align with npm trusted publishing requirements (Node 24, simplified OIDC trust).

## [3.0.1] - 2026-05-06

### Fixed

- **CI Publishing**: Repaired the automated publishing workflow to use OIDC trusted publishing and ensure the publish job depends strictly on successful pre-flight tests.

## [3.0.0] - 2026-05-06

### Added

- **Asynchronous Initialization**: Refactored `GitPlumbing` and `GitRepositoryService` factories to be `async`, ensuring non-blocking environment validation and path resolution.
- **Async CWD Validation**: `ShellRunnerFactory.validateCwd` now uses asynchronous filesystem operations (`stat` vs `statSync`).
- **Industrial Documentation**: Rewrote `README.md` and added `GUIDE.md` and `ADVANCED_GUIDE.md` to provide comprehensive pedagogical and technical coverage.

### Changed

- **Breaking: Constructor Signature**: Removed `fsAdapter` and synchronous path resolution from the `GitPlumbing` constructor. Path resolution must now be handled via `createDefault` or `createRepository`.
- **Breaking: Factory Return Types**: `GitPlumbing.createDefault`, `GitPlumbing.createRepository`, and `ShellRunnerFactory.validateCwd` now return `Promise` instances.

### Removed

- **Synchronous Path Resolution**: Eliminated `fs.existsSync` and `fs.statSync` from the core initialization path to ensure event-loop friendliness across all runtimes.

## [2.8.0] - 2026-01-07

### Added

- **DockerGuard**: Introduced a critical safety service (`src/infrastructure/DockerGuard.js`) that prevents execution on the host machine to protect against unintended system modifications.
- **Dockerized Workflow**: Added `Dockerfile.node`, `Dockerfile.bun`, `Dockerfile.deno`, and `docker-compose.yml` to standardize isolated testing environments.
- **Shared Docker Guard**: Added `@git-stunts/docker-guard` with
  `isDockerEnvironment`/`ensureDocker`, exported banner text, and injectable
  logger/exit hooks so every repo can reuse the same safety net.

### Changed

- **Command Whitelist Expansion**: Added `log` to the `CommandSanitizer` allowed list to support high-performance graph traversals.
- **Strict Host Enforcement**: Updated `package.json` with a `pretest` script that enforces the `GIT_STUNTS_DOCKER` environment variable.
- **Plumbing Guard Wiring**: `@git-stunts/plumbing` now imports the shared guard
  via `test/support/ensure-docker.js`, `vitest.config.js`, and
  `test/deno_entry.js`, removing the in-repo Minecraft
  `src/infrastructure/DockerGuard.js`.

## [2.7.0] - 2026-01-07

### Added

- **GitRepositoryService.save()**: Introduced a polymorphic persistence method that automatically delegates to the appropriate low-level operation based on the entity type (Blob, Tree, or Commit).
- **Commit Lifecycle Guide**: Created `docs/COMMIT_LIFECYCLE.md`, a step-by-step tutorial covering manual graph construction and persistence.
- **Root Barrel Files**: Added `sha.js`, `ref.js`, `mode.js`, `signature.js`, and `errors.js` at the package root to provide a clean and stable public API.
- **Security Documentation**: Created `SECURITY.md` to document the library's security model and process isolation rationale.

### Changed

- **Documentation Overhaul**: Updated `README.md` with enhanced security details, design principles, and prominent links to the new lifecycle guide.
- **Process Isolation**: Hardened shell runners with strict environment variable whitelisting and support for per-call overrides.
- **GitStream Resource Management**: Made `destroy()` idempotent and optimized `collect()` to reuse a module-level `TextEncoder`.
- **CommandSanitizer Optimization**: Implemented a memory-efficient cache key and unified prohibited flag management.
- **Improved Validation**: Enhanced `GitRefSchema` to strictly follow Git's naming rules, including better handling of control characters and '@' symbol sequences.
- **Refined Exports**: Updated `package.json` to use root barrel files for all subpath exports, ensuring a consistent public API surface.

### Fixed

- **Node.js Shell Stability**: Resolved a critical bug in `NodeShellRunner` where processes were killed immediately if no timeout was specified.
- **Backoff Logic**: Fixed an off-by-one error in `ExecutionOrchestrator` that caused incorrect delay calculations during retries.
- **Type Safety**: Added type validation to `CommandSanitizer` to prevent `TypeError` when receiving non-string arguments.
- **Object Mapping**: Fixed a bug in `GitObjectType` where delta types were incorrectly mapped to strings instead of integers.
- **CI/CD Reliability**: Fixed GitHub Actions workflow by adding missing Node.js setup and dependency installation steps to the multi-runtime test job.
- **Persistence Accuracy**: Fixed incorrect tree entry type detection in `GitPersistenceService` and updated `commit-tree` to use `stdin` for messages.
- **Environment Reproducibility**: Pinned Deno to 2.6.3 in the Docker test environment.

## [2.6.0] - 2026-01-07

### Added

- **GitPersistenceService**: New domain service for persisting Git entities (Blobs, Trees, Commits) to the object database using plumbing commands.
- **GitPlumbing.commit()**: High-level orchestration method that handles the full sequence from content creation to reference update in a single atomic-like operation.
- **Environment Overrides**: `GitPlumbing.execute()` now supports per-call environment variable overrides, enabling precise control over identity (`GIT_AUTHOR_*`) during execution.

### Changed

- **GitRepositoryService Enhancement**: Added `writeBlob`, `writeTree`, and `writeCommit` methods, delegating to the persistence layer.
- **Runner Schema Evolution**: Updated `RunnerOptionsSchema` to include an optional `env` record for cross-runtime environment injection.

## [2.5.0] - 2026-01-07

### Added

- **GitCommandBuilder Fluent API**: Added static factory methods for all whitelisted Git commands (e.g., `.hashObject()`, `.catFile()`, `.writeTree()`) and fluent flag methods (e.g., `.stdin()`, `.write()`, `.pretty()`) for a more expressive command building experience.

### Changed

- **GitPlumbing DI Support**: Updated the constructor to accept optional `sanitizer` and `orchestrator` instances, enabling full Dependency Injection for easier testing and customization of core logic.

## [2.4.0] - 2026-01-07

### Added

- **GitErrorClassifier**: Extracted error categorization logic from the orchestrator into a dedicated domain service. Uses regex and exit codes (e.g., 128) to identify lock contention and state issues.
- **ProhibitedFlagError**: New specialized error thrown when restricted Git flags (like `--work-tree`) are detected, providing remediation guidance and documentation links.
- **Dynamic Command Registration**: Added `CommandSanitizer.allow(commandName)` to permit runtime extension of the allowed plumbing command list.

### Changed

- **Dependency Injection (DI)**: Refactored `CommandSanitizer` and `ExecutionOrchestrator` into injectable class instances, improving testability and modularity of the `GitPlumbing` core.
- **Sanitizer Memoization**: Implemented an internal LRU-ish cache in `CommandSanitizer` to skip re-validation of identical repetitive commands, improving performance for high-frequency operations.
- **Enhanced Deno Shim**: Updated the test shim to include `beforeEach`, `afterEach`, and other lifecycle hooks for full parity with Vitest.

## [2.3.0] - 2026-01-07

### Changed

- **Validation Unification**: Completed the migration from `ajv` to `zod` for the entire library, reducing bundle size and unifying the type-safety engine.
- **Security Hardening**: Expanded the `EnvironmentPolicy` whitelist to include `GIT_AUTHOR_TZ`, `GIT_COMMITTER_TZ`, and localization variables (`LANG`, `LC_ALL`, etc.) to ensure identity and encoding consistency.
- **Universal Testing**: Updated the multi-runtime test suite to ensure 100% test parity across Node.js, Bun, and Deno, specifically adding missing builder and environment tests.

### Added

- **EnvironmentPolicy**: Extracted environment variable whitelisting into a dedicated domain service used by all shell runners.

## [2.2.0] - 2026-01-07

### Added

- **ExecutionOrchestrator**: Extracted command execution lifecycle (retry, backoff, lock detection) into a dedicated domain service to improve SRP compliance.
- **Binary Stream Support**: Refactored `GitStream.collect()` to support raw `Uint8Array` accumulation, preventing corruption of non-UTF8 binary data (e.g., blobs, compressed trees).
- **GitRepositoryLockedError**: Introduced a specialized error for repository lock contention with remediation guidance.
- **CommandRetryPolicy**: Added a new value object to encapsulate configurable retry strategies and backoff logic.
- **Custom Runner Registration**: Added `ShellRunnerFactory.register()` to allow developers to inject custom shell execution logic (e.g., SSH, WASM).
- **Environment Overrides**: `GitPlumbing.createDefault()` and `ShellRunnerFactory.create()` now support explicit environment overrides.
- **Repository Factory**: Added `GitPlumbing.createRepository()` for single-line high-level service instantiation.
- **Workflow Recipes**: Created `docs/RECIPES.md` providing step-by-step guides for low-level Git workflows (e.g., 'Commit from Scratch').

### Changed

- **Memory Optimization**: Enhanced `GitStream.collect()` to use chunk-based accumulation with `Uint8Array.set()`, reducing redundant string allocations during collection.
- **Runtime Performance**: Optimized `ByteMeasurer` to use `Buffer.byteLength()` in Node.js and Bun, significantly improving performance for large string measurements.
- **Development Tooling**: Upgraded `vitest` to version 3.0.0 for improved testing capabilities and performance.

## [2.1.0] - 2026-01-07

### Added

- **GitRepositoryService**: Extracted high-level repository operations (`revParse`, `updateRef`, `deleteRef`) into a dedicated domain service.
- **Resilience Layer**: Implemented exponential backoff retry logic for Git lock contention (`index.lock`) in `GitPlumbing.execute`.
- **Telemetric Trace IDs**: Added automatic and manual `traceId` correlation across command execution for production traceability.
- **Performance Monitoring**: Integrated latency tracking for all Git command executions.
- **Secure Runtime Adapters**: Implemented "Clean Environment" isolation in Node, Bun, and Deno runners, preventing sensitive env var leakage.
- **Resource Lifecycle Management**: Enhanced `GitStream` with `FinalizationRegistry` and `destroy()` for deterministic cleanup of shell processes.

### Changed

- **Entity Unification**: Refactored `GitTreeEntry` to use object-based constructors, standardizing the entire domain entity API.
- **Hardened Sanitizer**: Strengthened `CommandSanitizer` to block configuration overrides (`-c`, `--config`) globally and expanded the plumbing command whitelist.
- **Enhanced Verification**: `GitPlumbing.verifyInstallation` now validates both the Git binary and the repository integrity of the current working directory.

### Fixed

- **Deno Resource Leaks**: Resolved process leaks in Deno by ensuring proper stream consumption across all test cases.
- **Node.js Stream Performance**: Optimized async iteration in `GitStream` using native protocols.

## [2.0.0] - 2026-01-07

### Added

- **Unified Streaming Architecture**: Refactored all shell runners (Node, Bun, Deno) to use a single "Streaming Only" pattern, simplifying the adapter layer and port interface.
- **Exhaustive Zod Schemas**: Centralized validation in `src/domain/schemas` using Zod for all Entities and Value Objects.
- **Safety Buffering**: Added `GitStream.collect({ maxBytes })` with default 10MB limit to prevent OOM during large command execution.
- **Runtime Factory**: Added `GitPlumbing.createDefault()` for zero-config instantiation in Node, Bun, and Deno.

### Changed

- **Strict Hexagonal Architecture**: Enforced strict dependency inversion by passing the runner port to domain services.
- **1 Class per File**: Reorganized the codebase to strictly adhere to the "one class per file" mandate.
- **Magic Number Elimination**: Replaced all hardcoded literals (timeouts, buffer sizes, SHA constants) with named exports in the ports layer.
- **Bound Context**: Ensured `ShellRunnerFactory` returns bound methods to prevent `this` context loss in production.

### Fixed

- **Performance**: Optimized `GitStream` for Node.js by using native `Symbol.asyncIterator` instead of high-frequency listener attachments.
- **Validation**: Fixed incomplete Git reference validation by implementing the full `git-check-ref-format` specification via Zod.

## [1.1.0] - 2026-01-07

### Added

- **Stream Completion Tracking**: Introduced `exitPromise` to `CommandRunnerPort` and `GitStream.finished` to track command success/failure after stream consumption.
- **Resource Limits**: Implemented `MAX_ARGS`, `MAX_ARG_LENGTH`, and `MAX_TOTAL_LENGTH` in `CommandSanitizer` to prevent resource exhaustion attacks.

### Changed

- **Security Hardening**: Restricted `CommandSanitizer` to Git-only commands (removed `sh`, `cat`) and added 12+ prohibited Git flags (e.g., `--exec-path`, `--config`, `--work-tree`).
- **Universal Timeout**: Applied execution timeouts to streaming mode across all adapters (Node, Bun, Deno).

### Fixed

- **Test Integrity**: Corrected critical race conditions in the test suite by ensuring all async Git operations are properly awaited.
- **Streaming Reliability**: Fixed Deno streaming adapter to capture stderr without conflicting with stdout consumption.

## [1.0.0] - 2025-10-15

### Added
