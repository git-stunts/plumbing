# @git-stunts/plumbing

[![GitHub stars](https://img.shields.io/github/stars/git-stunts/plumbing?style=social)](https://github.com/git-stunts/plumbing) If @git-stunts/plumbing is useful to you, a star on GitHub helps other people find it.

[![npm version](https://img.shields.io/npm/v/@git-stunts/plumbing.svg)](https://www.npmjs.com/package/@git-stunts/plumbing)
[![License](https://img.shields.io/npm/l/@git-stunts/plumbing.svg)](LICENSE)
[![CI](https://github.com/git-stunts/plumbing/actions/workflows/ci.yml/badge.svg)](https://github.com/git-stunts/plumbing/actions/workflows/ci.yml)

> **The Industrial Foundation for Git-Based Subsystems.**

`@git-stunts/plumbing` is a low-level, environment-agnostic Git plumbing library designed for the modern JavaScript ecosystem. Built on **Hexagonal Architecture** and **Domain-Driven Design (DDD)** principles, it provides a secure, streaming-first, and type-safe interface for Git operations across **Node.js, Bun, and Deno**.

<img width="420" alt="Tux Plumber" src="https://github.com/user-attachments/assets/22e0e7e3-0587-48a8-aec5-6ec51e3d7fa6" align="right" />

## 🪠 Why Plumbing?

Most Git libraries are either high-level wrappers that leak implementation details or low-level bindings that are runtime-locked. `plumbing` treats Git as a **formal subsystem**, isolating your application from the complexities of shell execution, runtime differences, and security risks.

- **Environment Agnostic**: One API for Node, Bun, and Deno.
- **Async-First Architecture**: Modernized for v3.0, every initialization and execution path is asynchronous and non-blocking.
- **Streaming by Default**: Memory-efficient data handling using unified streams for all runtimes.
- **Defensive Engineering**: Built-in OOM protection, argument sanitization, and lock-contention retries.
- **Mathematical Integrity**: Powered by **Zod** validation to ensure every SHA, Ref, and Object is structurally sound before it touches the disk.

## 🛡️ Safety: Docker Mandate

To protect your host system from accidental corruption and ensure reproducible execution, **execution on the host is strictly prohibited.** This project uses `@git-stunts/docker-guard` to enforce isolation.

```bash
# Run the industrial test suite
docker-compose run --rm node-test
```

## 📦 Installation

```bash
npm install @git-stunts/plumbing
```

Moving from 2.x or 3.x? Follow the [4.x upgrade guide](UPGRADING.md).

## Checking a 4.x upgrade

Run the read-only scanner from the root of the project you want to upgrade. The scanner ships with the 4.x package and requires Node 20 or later. To check a project before installing 4.x, use the script from a 4.x checkout and pass the path of the project in place of `.`.

```sh
node node_modules/@git-stunts/plumbing/scripts/check-upgrade-4.js .
node node_modules/@git-stunts/plumbing/scripts/check-upgrade-4.js --json .
```

Each line gives `path:line: hazard: remedy`. With `--json`, each line is an object with `file`, `line`, `hazard` and `message`. Exit status 0 means no finding, 1 means at least one finding and 2 means invalid arguments or a read error, including a malformed manifest.

| Hazard | What to check |
| --- | --- |
| `unawaited-default` | Since 3.0, `createDefault()` returns a promise. Await it, return it or use `.then()`. |
| `sync-declaration` | A handwritten declaration can hide that promise. Check the return type in your type shim. |
| `missing-runner` | The constructor needs a `runner`. Supply one or use the asynchronous factory. |
| `fixed-id-width` | Check whether a 40-digit literal, a quantifier or a length check assumes a SHA-1 Git id. SHA-256 ids are longer. |
| `timeout-retry` | The same call occurs in a timeout handler. The operation may already have taken effect. Do not retry a timeout. |
| `unread-stream` | A function returns or stores a stream without an apparent reader. Start consuming it promptly to avoid the unread output limit. |
| `error-instanceof` | Class identity differs across copies. Use `isPlumbingError(err, code)` and see [Recognising Errors](#-recognising-errors) for older versions. |
| `plumbing-range` | A range excludes 4.x alongside git-cas or git-warp, or two manifests have disjoint ranges. Check `npm ls @git-stunts/plumbing --all` before aligning versions. |

The scanner checks JavaScript, TypeScript and `package.json` files. It skips symbolic links, version-control directories, common build outputs and `node_modules`. It never runs your code. Review each suggestion. The checks use patterns, so aliases, options held in variables, readers in another function and fixtures can lead to missed or extra matches. The range check approximates common npm ranges with stable versions and skips unevaluable tags, aliases and file references. It does not resolve a lockfile.

## 🛠️ Quick Start

### Async Initialization

Modern Git plumbing requires asynchronous initialization to safely validate the environment and working directory.

```javascript
import GitPlumbing from '@git-stunts/plumbing';

// Safely open a repository (Async factory)
const plumbing = await GitPlumbing.createDefault({ cwd: './my-assets' });

// Execute a command with full telemetry and OOM protection
const status = await plumbing.execute({ args: ['rev-parse', '--is-inside-work-tree'] });
console.log(`Ready: ${status}`);
```

`createDefault()` gives the plumbing instance, which runs git commands and opens sessions. `createRepository()` gives a repository service for blobs, trees, commits and refs, as in the next example; it has no `execute()`.

### Atomic Commit Flow

Create blobs, trees, and commits programmatically without the fragility of manual shell scripts.

```javascript
import GitPlumbing, { GitSha } from '@git-stunts/plumbing';

const git = await GitPlumbing.createRepository({ cwd: './my-repo' });

const commitSha = await git.createCommitFromFiles({
  branch: 'refs/heads/main',
  message: 'Feat: immutable asset storage',
  author: { name: 'James Ross', email: 'james@flyingrobots.dev' },
  committer: { name: 'James Ross', email: 'james@flyingrobots.dev' },
  parents: [GitSha.from(await git.revParse({ revision: 'HEAD' }))],
  files: [
    { path: 'manifest.json', content: JSON.stringify({ version: '1.0' }) },
    { path: 'data.bin', content: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) },
  ],
});
```

`createCommitFromFiles()` requires at least one file. If `files` is missing,
`null` or empty (including `[]` and `{}`), it rejects with a `ValidationError`
that names `files` before any Git command runs.

A tree entry path (a `files[].path` here, or the `path` of a `GitTreeEntry`) is non-empty and holds no newline and no NUL byte. `git mktree` reads one entry per line, so either byte could make git write an entry the caller never supplied; such a path is a `ValidationError` before any git runs, and `createCommitFromFiles()` checks every path before it writes any blob. A path that starts with `"` is written C-quoted, which git reads back to the same bytes, so it is stored as given rather than unquoted.

### Writing Commit Objects

Import `GitCommit` and `GitTreeEntry` from `@git-stunts/plumbing` to build Git
objects one at a time. Pass a `GitTreeEntry` to `GitTree.addEntry()`, which returns
the resulting tree. Write that tree with `writeTree()`, then pass its id as
`treeSha` when constructing a `GitCommit`. The repository service's
`writeCommit()` takes that commit and returns its id as a `GitSha`. Use
`updateRef()` if you want a branch to point to the commit.

### Non-Mutating Prune Inspection

Stream loose unreachable objects that Git considers older than a canonical UTC
cutoff. This API always invokes Git with `--dry-run --no-progress`;
unrestricted `git prune` remains prohibited by the command sanitizer.

```javascript
const plumbing = await GitPlumbing.createDefault({ cwd: './my-repo' });
const stream = await plumbing.inspectPrunableObjects({
  expiresBefore: '2026-07-01T00:00:00.000Z',
});

for await (const chunk of stream) {
  // Parse Git's `<object-id> <type>` records incrementally.
}
const result = await stream.finished;
if (result.timedOut || result.code !== 0) {
  throw new Error('Prune inspection failed');
}
```

A deadline that cuts off stdout now rejects the read with a `GitPlumbingError` and `details.timedOut: true`. This applies to `executeStream()` and session stdout. Discard any partial records. Still await `finished` and check both `timedOut` and `code` before acting on the records. Git can close stdout before it times out or exits unsuccessfully. See [Upgrading stream readers](UPGRADING.md#stream-readers).

### Changed Files Between Two Commits

`changedFiles()` returns one typed, validated `GitChangedFile` per file changed
between two commits: its status, both modes and both object ids, and its added
and removed line counts. It runs one
`git --attr-source=<attributesFrom> diff-tree -r -z --raw --numstat` and
decodes git's `-z` records itself, so no caller parses git's text:

```javascript
const plumbing = await GitPlumbing.createDefault({ cwd: './my-repo' });
const files = await plumbing.changedFiles({ base: baseSha, head: headSha });

for (const { status, path, previousPath, mode, previousMode, added, removed, binary } of files) {
  // status is A, M, D, R, C or T. A rename is one entry with status R, a
  // similarity score and previousPath, never a removal plus an addition.
  // mode and previousMode tell a gitlink (160000), a symlink (120000) and a
  // mode change (100644 to 100755) apart. A binary file is binary: true with
  // added and removed both null.
}
```

The answer depends only on the two commits. git runs isolated as the merge-tree
session does: no global or system configuration, no system attributes, and a
plumbing-owned git directory in place of the repository's, so neither the
repository's configuration, its `info/attributes`, `core.attributesFile`, nor
the working tree's `.gitattributes` is read; `core.bigFileThreshold` is pinned
to git's default. Attributes come from the committed `.gitattributes` of
`attributesFrom`, `head` by default, which must exist (`GIT_OBJECT_MISSING`
otherwise: git itself would silently ignore it).

`renames` defaults to `true` (`-M -l0`, so no `diff.renameLimit` skips
detection); `renames: false` passes `--no-renames`. git's stderr is never
dropped: a git that says rename detection was skipped fails with
`RENAME_DETECTION_SKIPPED`, and any other warning on a successful run with
`GIT_STDERR_WARNING`. A missing commit or blob is a `GitObjectMissingError`
(`GIT_OBJECT_MISSING`); any other git failure is `GIT_DIFF_TREE_FAILED`.
`path` is the path decoded as UTF-8; `pathBytes` (and `previousPathBytes`) hold
the exact bytes git named, as a fresh copy on every read. The output is bounded
by `maxBytes` (default 10 MiB; past it, `OUTPUT_LIMIT_EXCEEDED`) and git's
process by `timeout` (default 120 s, at most 2,147,483,647 ms). It needs git 2.41 or later
(`--attr-source`) and a session runner that declares the `isolation`
capability; anything else is an `UnsupportedCapabilityError`. It answers in
SHA-1 and SHA-256 repositories alike (see
[SHA-1 and SHA-256 Repositories](#sha-1-and-sha-256-repositories)).
Working-tree diffs, patches and pathspecs are not offered.

### SHA-1 and SHA-256 Repositories

git names objects with 40 hex digits in a SHA-1 repository and 64 in a
SHA-256 one (`git init --object-format=sha256`). `GitSha` holds either, and
reports which from its length; every value built on it (`GitCommit`,
`GitTree`, `GitTreeEntry`, `GitBlob`, `GitChangedFile`, `GitMergeResult`)
holds either, and a `GitCommit` or `GitTree` naming ids of both formats is a
`ValidationError`:

```javascript
import { GitSha, GitTree } from '@git-stunts/plumbing';

const sha = GitSha.from(commitId);
sha.format; // 'sha1' or 'sha256'
GitSha.emptyTree('sha256'); // 6ef19b41…decc5321
GitTree.empty('sha256'); // the empty tree of that format
```

`changedFiles()`, `openMergeTreeSession()` (and each `mergeMany()` pair),
`updateRef()`, `writeTree()` and `writeCommit()` refuse an id of the other
format than the repository's with an `InvalidArgumentError` that names both
formats, before the git that would receive it runs; ids of two formats in one
call are refused before any git runs. In a SHA-256 repository a 40-digit id is
therefore refused, never expanded as an abbreviation. `updateRef()`,
`writeTree()` and `writeCommit()` read the repository's format
(`git rev-parse --show-object-format`) once per `GitPlumbing` whose `cwd` is
an absolute path (as `GitPlumbing.createDefault({ cwd })` makes it) and
remember it, so a call after the first runs no extra git. A `GitPlumbing` on a
relative `cwd` (`.`, the default) runs git wherever the process is, which may
be another repository by the next call, so those calls read the format each
time; each call runs its format read and its write in the directory that was
current when it started, so a `process.chdir()` while it runs cannot move the
write to another repository. `changedFiles()` and `openMergeTreeSession()` read the format on every
call, in the same `rev-parse` that finds the objects directory they need, so
they run no extra git for it; on an absolute `cwd` they remember what they
read for `updateRef()`, `writeTree()` and `writeCommit()`. git before 2.29 does
not know that option and prints it back; for `updateRef()`,
`writeTree()` and `writeCommit()` exactly that answer is read as a SHA-1
repository, since SHA-256 repositories need git 2.29 or later. Any other
answer than `sha1` or `sha256` (git prints them lowercase), including an empty
one, which no git prints, is an
`UnsupportedCapabilityError` and is not remembered; `changedFiles()` (git 2.41
or later) and merge-tree sessions (git 2.43 or later) accept `sha1` and
`sha256` alone.
`GitSha.EMPTY_TREE`, `GitSha.EMPTY_TREE_VALUE`, `GitSha.LENGTH`,
`plumbing.emptyTree` and `GitTree.empty()` without a format stay SHA-1 for
compatibility; use `GitSha.emptyTree(format)` or `GitTree.empty(format)` where
the repository may be SHA-256. Repositories
with `compatObjectFormat` (both kinds of id at once) are not supported.

### Persistent Git Protocol Sessions

Repeated object operations can share one stock Git process. The typed session
wrappers handle protocol framing while preserving explicit lifecycle ownership:

```javascript
const plumbing = await GitPlumbing.createDefault({ cwd: './my-repo' });
const objects = await plumbing.openCatFileSession();

try {
  const metadata = await objects.infoMany([firstOid, secondOid]);
  const values = await objects.readMany([firstOid, secondOid], {
    maxBytes: 8 * 1024 * 1024,
  });
  for (const { oid, type, content } of values) {
    consume(oid, type, content);
  }
} finally {
  await objects.close();
}
```

`maxBytes` is a cumulative content budget for `readMany()`. A response that
exceeds the remaining budget is drained without being retained, the operation
fails with `OBJECT_BUFFER_LIMIT_EXCEEDED`, and the session remains aligned for
later requests. The default budget is 10 MiB.

Additional typed protocols are available through `openMktreeSession()` and
`openFastImportSession()`. A single tree supplied to `write()` remains iterable
or async iterable and is streamed without constructing a second whole-tree
buffer. `writeMany()` assembles one bounded framed write for up to 256
independent trees, while `writeBlobs()` assembles one bounded protocol write for
up to 256 blobs under a caller-selectable content budget capped at 64 MiB.
`infoMany()` accepts up to 1,000 object names under a 64 KiB command budget. All
batch results preserve input order.

`openUpdateRefSession()` reuses one `git update-ref --stdin` process across
explicit update-ref transactions. Its `update()` method performs an
unconditional update when `expectedOldOid` is `undefined`; `null` means
create-only and an OID means compare-and-swap. It validates Git's ordered
start/prepare/commit acknowledgements. A rejected or malformed transaction
poisons the session.
`noDeref` is explicit; on the minimum supported Git, consumers must retain any
separate symbolic-ref safety check they require.

### Batched Merge Answers

`openMergeTreeSession()` answers many "do these two commits merge cleanly?"
questions in batches: each `mergeMany()` call runs one
`git merge-tree --write-tree --stdin` process for its whole batch, and the
answer depends on the repository, not on whoever runs it:

```javascript
const plumbing = await GitPlumbing.createDefault({ cwd: './my-repo' });
const merges = await plumbing.openMergeTreeSession({ attributesFrom: mergeBaseSha });

try {
  const results = await merges.mergeMany([
    { ours: a, theirs: b },
    { ours: a, theirs: c },
  ]);
  for (const result of results) {
    // { kind: 'clean', tree } or { kind: 'conflicted', tree, paths }
  }
} finally {
  await merges.close();
}
```

Plumbing runs the session with no user configuration: no global or system
configuration, no system attributes, `core.attributesFile` pinned to
`/dev/null`, and a plumbing-owned git directory in place of the repository's,
so neither the clone's `.git/config` (merge drivers, `merge.*`) nor its
`info/attributes` reaches a merge. Objects are still read from, and result trees
written to, the repository's object store. The committed `.gitattributes` at
`attributesFrom` (a commit, usually the merge base) do apply, through
`--attr-source`; a caller with several merge bases opens one session for each.

A conflicted merge lists its paths, which may be none: a directory-rename split
is `conflicted` with empty `paths`. `paths` are UTF-8 text and `pathBytes` the
exact bytes. git cannot answer unrelated histories (unless the session is opened
with `allowUnrelatedHistories: true`) or a missing commit; it stops, and the
call fails with `MERGE_UNRELATED_HISTORIES` or `MERGE_TREE_FAILED`; the next
call starts a new process. `timeout` is the deadline of each call's process,
which then fails with `SESSION_TIMED_OUT`. `terminate()` rejects the running
call and every queued call with `SessionTerminatedError`
(`SESSION_TERMINATED`), and no queued call starts git. A failure plumbing
raises itself keeps its own code whatever git wrote to stderr:
`OUTPUT_LIMIT_EXCEEDED` for answers past `maxBytes`, `GIT_PROTOCOL_ERROR` for
a malformed answer. A process is not kept open between calls because git
before 2.49 holds its `--stdin` answers until its input closes. `mergeMany()`
takes up to 4,096 pairs and retains at most `maxBytes` of answers (10 MiB by
default).

The session needs git 2.43 or later, read from `git --version`.
`merge-tree --stdin` arrived in git 2.39 and the global `--attr-source` option
in git 2.41, but git 2.41 and 2.42 crash when the two are combined; git 2.43.0
carries the fix (git commit e95bafc52f). It also needs a repository, SHA-1 or
SHA-256, that is neither a shallow clone nor a partial clone (a promisor remote or
`extensions.partialClone`), because the plumbing-owned git directory has no
`shallow` file and no remotes, and a session runner that declares the
`isolation` capability. Anything else is an `UnsupportedCapabilityError` at
open, never a silent fall back to the user's attributes.

Because the repository's own git directory is not read, replace refs
(`refs/replace/`) and `info/grafts` are ignored: a merge sees the commits as
written. `core.sharedRepository` is not honoured either, so result trees are
written with the default permissions of the process's umask. The plumbing-owned
directory is removed on `close()`, and also when the process exits or is ended
by SIGINT, SIGTERM or SIGHUP with a session still open.

Sessions have no implicit timeout. Their owner must call `close()` for orderly
completion or `terminate()`/`abort()` when abandoning work. Plumbing owns the
process and Git protocol mechanics only; callers such as `@git-stunts/git-cas`
own pooling, chunking, caching, retention, and eviction policy.

Each command and session runs as the leader of its own process group. A
deadline or `terminate()` stops git together with any helper it started; on
Windows, which has no process groups, it stops git alone, and a helper can
outlive it. Output nobody reads never holds completion. A running command
does not outlive the process that started it: plumbing passes `SIGINT`,
`SIGTERM` and `SIGHUP` on to it, and on exit sends it `SIGTERM`, which a
helper can ignore. On Deno, stopping the
group needs unscoped `--allow-run`. See
[Custom Runners](./docs/CUSTOM_RUNNERS.md) for the exact completion rules.

After passing a signal on, plumbing raises it again on the current process, so the process ends as it would have without plumbing, unless the application handles that signal itself. On Node and Bun plumbing counts the process's listeners for the signal. Deno has no way to count signal listeners, so on Deno importing plumbing wraps `Deno.addSignalListener` and `Deno.removeSignalListener`. The wrappers call through to Deno's own functions and record the listeners the application adds. Remove a listener through `Deno.removeSignalListener`, not a copy saved before plumbing loaded: plumbing cannot see that removal and keeps counting the listener. Without this, plumbing would raise a signal the application handles; and under a scoped `--allow-run`, where Deno refuses that self-signal, it would exit the application. A listener added before plumbing is loaded cannot be seen. Static imports are hoisted and evaluated in order, so this happens when the listener is added in a module imported ahead of plumbing. Declare such a listener instead:

```javascript
// interrupts.js
export function onInterrupt() {
  // The application's own handling of Ctrl-C.
}
Deno.addSignalListener('SIGINT', onInterrupt);
```

```javascript
// main.js
import './interrupts.js'; // evaluated before plumbing, so plumbing cannot see its listener
import { declareSignalHandler } from '@git-stunts/plumbing';

const withdraw = declareSignalHandler('SIGINT'); // SIGINT, SIGTERM or SIGHUP
// ... later, when the application stops handling SIGINT itself:
withdraw();
```

A declaration works on every runtime and in every copy of plumbing loaded in the process. Any other signal name throws `InvalidArgumentError`, and withdrawing twice is harmless.

The Docker-only microbenchmark compares one-at-a-time operations with bounded
batch windows or a persistent ref session against fresh SHA-256 repositories.
It records elapsed time, Git process topology, stdin write count, and exact
object-identity witnesses:

```bash
docker compose run --build --rm node-test npm run benchmark:protocol-sessions
```

## 🚨 Recognising Errors

Every plumbing error class gives its errors a stable string `code` that names the class, listed in one frozen map, `PlumbingErrorCode`. Match errors with `isPlumbingError(err, code?)` rather than `instanceof`:

```javascript
import { isPlumbingError, PlumbingErrorCode } from '@git-stunts/plumbing'; // or '@git-stunts/plumbing/errors'

try {
  await reader.read(oid);
} catch (err) {
  if (isPlumbingError(err, PlumbingErrorCode.GIT_OBJECT_MISSING)) {
    return null;
  }
  throw err;
}
```

`instanceof` fails when the error came from a different installed copy of plumbing, which happens whenever an application and one of its libraries resolve plumbing to different versions: each copy has its own classes. `isPlumbingError` checks a brand instead. Every plumbing error carries it under `Symbol.for('@git-stunts/plumbing/error')`, a key every copy of plumbing in the process shares. `isPlumbingError(err)` is `true` for a plumbing error from any copy of plumbing 4.0.0 or later. Copies before 4.0.0 (3.x and 4.0.0-rc.1) set no brand, so their errors are not recognised: while such a copy can still be in the process, keep your existing fallback, such as `instanceof` or `details.code`, alongside `isPlumbingError`. With a code, `isPlumbingError` is `true` only when `err.code` is that code too; a code argument that is not a string, such as a misspelt `PlumbingErrorCode` key that reads as `undefined`, matches nothing. It never throws, whatever it is given. The brand is symbol-keyed and does not survive JSON or `structuredClone`, so an error that crossed either is a plain value and `isPlumbingError` returns `false`. A few failures still have no code or brand: some inside the bundled runners and `GitStream`, such as an output buffer limit; a working directory that does not exist, when you create an instance; and invalid options to `executeStream()`. `executeWithStatus()` wraps every failure in a `GitPlumbingError`, so its code is always `GIT_PLUMBING_ERROR`; an original error, with its own code, is in `details.originalError`. Check that it is there: a command stopped at its deadline has `details.timedOut: true` and no original error, a command that a signal ended has only `details.signal`, and a custom runner that gives no code and no reason gives neither.

| Code | Class |
| --- | --- |
| `GIT_PLUMBING_ERROR` | `GitPlumbingError` |
| `GIT_OBJECT_MISSING` | `GitObjectMissingError` |
| `GIT_REPOSITORY_LOCKED` | `GitRepositoryLockedError` |
| `GIT_PROTOCOL_ERROR` | `GitProtocolError` |
| `INVALID_ARGUMENT` | `InvalidArgumentError` |
| `INVALID_GIT_OBJECT_TYPE` | `InvalidGitObjectTypeError` |
| `PROHIBITED_FLAG` | `ProhibitedFlagError` |
| `VALIDATION_ERROR` | `ValidationError` |
| `UNSUPPORTED_CAPABILITY` | `UnsupportedCapabilityError` |
| `UNREAD_OUTPUT_LIMIT_EXCEEDED` | `UnreadOutputLimitError` |
| `SESSION_TERMINATED` | `SessionTerminatedError` |

Codes are part of the public contract: a code is never renamed or reused. A subclass you define by extending a plumbing class is branded and has the code of the class it extends, unless it sets its own `code`: by assigning `this.code` in its constructor, or with a `code` getter or value on its prototype. `details.code` is unchanged: the six classes that already set it there keep the same value as `err.code`, and on a plain `GitPlumbingError` it can still hold git's exit code or a more specific reason such as `GIT_DIFF_TREE_FAILED`. For `execute()` and `executeWithStatus()` it holds a number only when git itself exited with it. When a deadline or a signal ended git, or git did not start, it is `null`, and `details.timedOut`, `details.signal` or `details.originalError` says why. Two other shapes exist. `changedFiles()` has text codes: `COMMAND_TIMED_OUT` at a deadline, `OUTPUT_LIMIT_EXCEEDED` when the output passes `maxBytes`, and `GIT_DIFF_TREE_FAILED` when `git diff-tree` failed or a signal ended it, with git's own code, or `null`, in `details.exitCode`. A typed session has the ending in `details.result`, or, for a merge-tree batch, in `details.exitCode` and `details.signal`. A merge-tree batch that was stopped at its deadline has `details.code: 'SESSION_TIMED_OUT'` and `details.exitCode`, but no `details.signal`.

## 📖 Deep Dives

- [**Standard Guide**](./GUIDE.md) - From zero to atomic commits.
- [**Advanced Guide**](./ADVANCED_GUIDE.md) - Custom runners, streaming internals, and performance tuning.
- [**Architecture**](./ARCHITECTURE.md) - Blueprints of the Hexagonal design.
- [**Recipes**](./docs/RECIPES.md) - Common patterns for Git-based applications.
- [**Custom Runners**](./docs/CUSTOM_RUNNERS.md) - One-shot and optional duplex runner contracts.
- [**Error Catalog**](./docs/ERROR_CATALOG.md) - Public error codes, what each failure leaves trustworthy, and when a retry can help.

## 📄 License

Apache-2.0
