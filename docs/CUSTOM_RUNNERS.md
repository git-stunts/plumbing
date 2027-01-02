# Custom Runners

`@git-stunts/plumbing` is built on a Hexagonal Architecture, which means the core logic is decoupled from the infrastructure that actually executes Git commands. This allows you to provide a custom runner for non-standard environments.

A runner can throw a Plumbing error for a specific failure. `execute()` and
`executeStream()` pass recognized Plumbing errors from the runner through
and wrap other thrown errors in `GitPlumbingError`. `executeWithStatus()`
wraps a thrown runner error in its own `GitPlumbingError`, with the caught
error in `details.originalError`. Use the [error catalog](ERROR_CATALOG.md)
for the meaning and retry behavior of each class. Report Git's ordinary
completion through the result contract below.

## The CommandRunner Contract

A custom runner is a class that implements a `run` method. This method is the primary port for shell execution.

### The `run` Method

```typescript
async run(options: RunnerOptions): Promise<RunnerResult>
```

#### `RunnerOptions`

The `options` object contains:

- `command`: The binary to execute (always "git" for this library).
- `args`: An array of string arguments.
- `cwd`: The working directory for the process.
- `input`: Optional `string` or `Uint8Array` to be piped to `stdin`.
- `timeout`: Maximum execution time in milliseconds: the caller's `timeout` option of `execute()` or `executeStream()`, or 120,000. It is always an integer from 1 to 2,147,483,647. Each retry is a new `run()` call with the same value.
- `env`: An object containing environment variable overrides.

#### `RunnerResult`

The method must return a promise that resolves to an object containing:

- `stdoutStream`: A `ReadableStream` (Web API) or `Readable` (Node.js) representing the stdout of the process.
- `exitPromise`: A promise that resolves when the process completes.

The `exitPromise` must resolve to:

```typescript
{
  code: number | null;           // The exit code of the process; null when it gave none
  stderr: string;                // Captured stderr content
  timedOut: boolean;             // Whether the call was stopped at its deadline
  signal?: string | null;        // The signal the leader died of, whoever sent it
  error?: Error;                 // Why no exit was observed, such as a failed start
  groupSignalError?: Error;      // Set when a signal to the process group was refused
}
```

`code` is a number only when the process itself exited with it. Report `null` for a process that a deadline or a signal ended, or that did not start, and give the reason in `timedOut`, `signal` or `error`. Do not invent a number: several git commands use exit code 1 for "no" (`git symbolic-ref --quiet` for "not a symbolic ref"), so a caller reads an invented 1 as an answer of git (git-stunts/plumbing#115). When a runner reports a number together with `timedOut: true`, a `signal` or an `error`, `execute()` and `executeWithStatus()` drop the number: they reject with `details.code: null`, and do not read a lock from it. A result with neither a code nor a reason rejects too.

A session follows the same rule for `timedOut: true` and for a `signal`: `finished` of a `CommandSession` has `code: null`, whatever number the session runner reports. So `changedFiles()`, a merge-tree batch and `close()` of the other typed sessions reject and name the ending, also for a reported 0 (git-stunts/plumbing#116). An `error` beside a number does not drop the number of a session: it can be an input error of a process that did exit.

A caller of `executeStream()` or of a session reads the result itself. Compare with `code === 0` or `code !== 0`. Do not write `code ?? 0` or `code || 0`: they read `null` as success.

`timedOut` outranks `code`. Only the boolean `true` counts: any other value, such as `1` or `'yes'`, is read as no timeout. When a runner reports `timedOut: true`, `execute()` rejects with its timeout error (`Git command timed out`, with the signal if there was one, and `details.timedOut: true`) and does not retry, even if `code` is 0: a command stopped at its deadline did not finish, so its output may be only a prefix, and `execute()` keeps it in `details.stdout` instead of returning it (git-stunts/plumbing#98). `executeWithStatus()` rejects with the same error instead of returning a status (git-stunts/plumbing#105). Never report 0 with a timeout: a caller of `executeStream()` that checks `code` alone reads it as success.

A process is complete when it has exited **and** both of its output pipes have
ended. Git starts helpers of its own (remote helpers, hooks, pagers, credential
helpers), and a helper that outlives git keeps the pipe open, so exit alone is
not completion.

`stderr` must be complete when `exitPromise` resolves: every byte the process wrote before its pipe ended, up to the stderr bound. A runtime can report the exit before the last stderr arrives (Node emits `exit` before `close`), and the error classifier reads `stderr`, so a runner that resolves on exit can turn a lock race into a generic failure with empty diagnostics. The Node, Bun and Deno runners all wait for the pipe to end before they resolve (git-stunts/plumbing#9).

The built-in runners keep to these rules:

- **Process groups.** Each command starts as the leader of a new process group.
  At the deadline the runner sends `SIGKILL` to the whole group. A read of unfinished stdout fails with a `GitPlumbingError` with `details.timedOut: true` and `details.code: null`. Use `destroy(error)` on Node or `controller.error(error)` for a Web stream. Handle the Node error event even if no reader is attached. Leave stdout alone if it has already ended. End stderr cleanly to keep the diagnostics. Resolve `exitPromise` with `timedOut: true` once the leader exits and both released pipes close. A consumer must still await `finished` and check both `code` and `timedOut`. After a `SIGKILL`, or once the command has completed, the
  group id is never signalled again: the leader may have been reaped and its
  id reused.
- **`signal` and `code`.** `signal` is the signal the leader died of, whoever
  sent it. `code` is `null` in each of these cases, on every runtime. A deadline
  that kills git reports `timedOut: true` and `signal: "SIGKILL"`. A deadline
  that fires after git has exited, while a helper holds a pipe, reports
  `timedOut: true` and `signal: null`. A process killed by a signal of its own
  reports `timedOut: false` and that `signal`.
- **A failed start.** On Node, `exitPromise` resolves with `code: null` and the
  `error`. On Bun and Deno `run()` throws. `execute()` rejects in both cases,
  with `details.code: null` and the cause in `details.originalError`.
- **Unread output.** Both pipes are drained continuously, so completion never
  waits on output nobody reads. While nobody reads `stdoutStream`, the runner
  keeps up to 10 MiB (`DEFAULT_MAX_BUFFER_SIZE`) for a later reader; past that
  the stream fails with `UnreadOutputLimitError`
  (`UNREAD_OUTPUT_LIMIT_EXCEEDED`) and the rest is discarded, so the command
  still finishes. A reader that is reading sets the pace, as a pipe would,
  with a bounded read-ahead whose size depends on the runtime. A reader that stops reading and detaches hands the rest of the output back to the bounded buffer. Awaiting `exitPromise` before reading is safe
  for outputs up to the bound; for larger outputs, read the stream to its end
  (or destroy it) first, as `GitStream.collect()` does.
- **The parent.** Because each command leads its own group, a terminal's
  Ctrl-C does not reach it directly. While any command runs, plumbing listens
  for `SIGINT`, `SIGTERM` and `SIGHUP`. Each one sends the same signal to every
  live group, removes plumbing's listeners, and raises the signal again on the
  current process, so the process ends exactly as it would have. It does not raise the signal again when the application has a listener of its own, or has declared one with `declareSignalHandler(signal)`. Listeners of any copy of plumbing loaded in the same process do not count as the application's. On Deno, plumbing sees the listeners the application adds with `Deno.addSignalListener` after plumbing is loaded: it wraps that function and `Deno.removeSignalListener` when it loads, calling through to the originals, and Deno still holds the application's own function. Remove a listener through `Deno.removeSignalListener`, not a copy saved before plumbing loaded: plumbing cannot see a removal through the saved copy, and keeps counting the listener, so while a command runs that signal is passed on but no longer ends the process. Calling `Deno.removeSignalListener` with the same function as well clears plumbing's record. A listener added before plumbing loaded, or through a function that bypasses the wrapper, cannot be seen; declare it with `declareSignalHandler()`. If the Deno namespace is frozen or its signal functions are read-only, plumbing leaves them unchanged and sees no listeners. If something replaces plumbing's wrapper later, plumbing can no longer see new listeners, and never exits the process for a self-signal Deno refuses (below); it then keeps tracking the commands that survive the signal, so a later signal or the process's exit still reaches them. On exit (`unload` on Deno) plumbing sends `SIGTERM` to every live group.
- **Windows** has no process groups: the runners signal the leader alone, and
  helpers git started are not stopped.
- **Deno permissions.** Signalling a group (`Deno.kill(-pid)`) needs unscoped
  `--allow-run`. With a scoped one, such as `--allow-run=git`, Deno refuses it:
  the leader alone is signalled and the result carries `groupSignalError` (a
  `NotCapable` error), so helpers can outlive a deadline. Re-raising a signal
  needs it too; without it plumbing exits with `128 + signal number` instead, once the signal's delivery is over, so every copy of plumbing in the process has passed the signal on first. It does not do so when the application has a listener plumbing can see, or has declared one. A listener plumbing cannot see does not stop it: one added before plumbing was loaded, or any listener on a frozen or read-only Deno namespace. Declare such a listener with `declareSignalHandler(signal)`.

## Example: Implementing an SSH Runner

If you need to execute Git commands on a remote server via SSH, you can implement a custom runner:

```javascript
import GitPlumbing, { ShellRunnerFactory } from '@git-stunts/plumbing';
import { Client } from 'ssh2'; // Hypothetical SSH library

class SshRunner {
  async run({ command, args, cwd, input, timeout, env }) {
    const conn = new Client();
    await conn.connect({ /* ... */ });

    // Implementation logic to spawn remote process, 
    // stream stdout, and capture exit code/stderr...
    
    return {
      stdoutStream, // Must be a stream!
      exitPromise: Promise.resolve({ code: 0, stderr: '', timedOut: false })
    };
  }
}

// Register your runner with a unique name
ShellRunnerFactory.register('remote-ssh', SshRunner);

// Use it when creating your plumbing instance
const git = await GitPlumbing.createDefault({ env: 'remote-ssh' });
```

## The object-format read

Plumbing 4 reads the repository's object format, `sha1` or `sha256`, in the five operations of Table 1, before they hand git an object id, because git in a SHA-256 repository expands a 40-digit id as an abbreviation instead of refusing it (git-stunts/plumbing#34). `revParse()` and the cat-file, mktree and update-ref sessions (`openCatFileSession()`, `openMktreeSession()`, `openUpdateRefSession()`) pass ids to git without reading it. The read reaches a custom runner as an ordinary `run()` call with `command: "git"`, like any other command, so a runner that runs git as asked answers it correctly. The rules below are those of [`src/domain/services/GitObjectFormat.js`](../src/domain/services/GitObjectFormat.js) and, for the combined reads, `combinedAnswer()` in [`index.js`](../index.js). Plumbing trims the whole answer before it reads it.

| Caller | `args` the runner receives | Format answers accepted |
| --- | --- | --- |
| `updateRef()`, `writeCommit()`, and `writeTree()` of a tree with entries | `rev-parse --show-object-format` | `sha1`, `sha256`, or `--show-object-format` (read as `sha1`) |
| `changedFiles()` (git 2.41 or later) | `rev-parse --path-format=absolute --git-path objects --show-object-format` | `sha1` or `sha256`, on the line after the objects path |
| `openMergeTreeSession()` (git 2.43 or later) | `rev-parse --path-format=absolute --git-path objects --show-object-format --is-shallow-repository` | `sha1` or `sha256`, on the line after the objects path |

_Table 1. The object-format reads a custom runner receives. `--path-format=absolute` prints nothing of its own, so git normally answers `changedFiles()` on 2 lines (the objects path, then the format) and merge-tree sessions on 3 (then `true` or `false` for `--is-shallow-repository`). The table covers only the format line._

`changedFiles()` and `openMergeTreeSession()` first require a session runner with the isolation capability described below, then check `git --version`. A runner that has only `run()`, like the SSH example above, is refused with an `UnsupportedCapabilityError` before it receives the combined read.

If the objects directory path contains a newline, Git emits it as part of the path. The combined answer then has too many lines, so both operations refuse it even when the runner forwards Git's output unchanged. The plain read does not include the path.

- **Accepted.** git 2.29 and later print `sha1` or `sha256`. git before 2.29 does not know `--show-object-format` and prints the option back, so the plain read, and only it, takes an answer of exactly `--show-object-format` as `sha1`: SHA-256 repositories need git 2.29 or later. The combined reads run only on git 2.41 or later, so they accept `sha1` and `sha256` alone.
- **Refused.** Every other format answer is refused with an `UnsupportedCapabilityError` whose `details.objectFormat` holds it, and the operation goes no further: no `update-ref`, `mktree`, `commit-tree`, `diff-tree` or merge-tree session runs. That includes an empty answer (no git prints nothing; a runner that returns `''` for calls it does not handle does), another spelling such as `SHA256`, extra lines, and an error message on stdout. In 4.0.0-rc.1 the plain read took an empty answer as `sha1`; git-stunts/plumbing#47 refuses it. A read that fails, with a nonzero exit or a thrown error, fails the operation as any other command does: plumbing classifies a nonzero exit as it would for any git command, retrying an exit it classifies as a locked repository up to 3 attempts by default, and passes on an error the runner throws, wrapped in a `GitPlumbingError` with the original in `details.originalError` unless it already is a plumbing error, from this copy of plumbing or another one that `isPlumbingError()` recognises.
- **Remembered.** An accepted format is remembered for the plumbing instance, so a later operation can reuse it. A refused or failed plain read is retried when the format is requested again. A combined read runs every time because it also needs the objects path. A successful combined read can supply the format for a later plain operation. A refused or failed combined read leaves any previously accepted format in place. A plumbing whose `cwd` is relative (`.`, the default) reads the format on every call because the process may have moved to another repository.
- **No read.** `writeTree()` of an empty tree checks no object id and reads nothing.

## The Optional CommandSessionRunner Contract

A custom runner may also implement `open()` to support long-lived duplex Git
protocols. This capability is additive: a class with only `run()` remains fully
compatible with one-shot APIs.

```typescript
async open(options: SessionRunnerOptions): Promise<SessionRunnerResult>
```

`SessionRunnerOptions` contains `command`, `args`, `cwd`, and `env` overrides,
plus two session-specific controls:

- `maxStderrBytes`: Maximum stderr bytes retained in the completion record.
- `timeout`: Optional total session lifetime in milliseconds. There is no default.

The result contract is:

```typescript
interface SessionRunnerResult {
  stdoutStream: ReadableStream<Uint8Array> | NodeJS.ReadableStream;
  finished: Promise<{
    code: number | null;
    error?: Error;
    stderr: string;
    signal?: string | null;
    terminated?: boolean;
    timedOut: boolean;
    groupSignalError?: Error;
  }>;
  write(bytes: Uint8Array): Promise<void>;
  closeInput(): Promise<void>;
  terminate(): void;
}
```

`write()` must honor runtime backpressure. `closeInput()` and `terminate()` must
be idempotent. `finished` must settle exactly once after success, timeout,
termination, or early process exit, and stderr collection must stay bounded.
The built-in session runners keep the same rules as `run()`: at the session's
`timeout` they stop the whole group, fail unfinished stdout with the timeout error and end stderr cleanly. `terminate()` sends
`SIGTERM` to the whole group and does not escalate. It ends stdout at once, and
stderr once git has exited, so `finished` settles once git exits after that
`SIGTERM`, even when the output was never read. A session without a `timeout`
whose git ignores `SIGTERM` keeps `finished` pending, and so does one waiting on
a helper that holds a pipe, until `terminate()`.
`code` follows the rule of `run()`: it is `null` after a timeout, after a signal,
and after a failed start. Spawn failures are represented by a completed session
with `code: null` and an `error`; they do not bypass the `finished` contract. An
`error` beside a number is a failure of the input, and the number stays git's
exit code.

### Isolated sessions

`SessionRunnerOptions` may also carry `isolation: { gitDir, objectDirectory }`.
Plumbing sets it only for its own sessions that must not read user
configuration (`openMergeTreeSession()`); `openSession()` never passes it. A
runner that honours it sets these variables last, after the inherited
environment and the caller's overrides, and removes `XDG_CONFIG_HOME`:

| Variable | Value |
| --- | --- |
| `GIT_DIR` | `isolation.gitDir`, a plumbing-owned directory whose configuration is the only one git reads |
| `GIT_OBJECT_DIRECTORY` | `isolation.objectDirectory`, the repository's object store |
| `GIT_CONFIG_GLOBAL` | `/dev/null` |
| `GIT_CONFIG_NOSYSTEM` | `1` |
| `GIT_ATTR_NOSYSTEM` | `1` |

_Table 2. The environment of an isolated session. The built-in runners apply it with `EnvironmentPolicy.isolate()`._

It then declares the capability on its session port:

```javascript
import { SESSION_ISOLATION } from '@git-stunts/plumbing';

class SshRunner {
  static capabilities = [SESSION_ISOLATION]; // read by ShellRunnerFactory.createPorts()
  // ...
}

// Or, for an injected function:
openSession.capabilities = [SESSION_ISOLATION];
```

A session port without the capability makes an isolated session an
`UnsupportedCapabilityError`, so a runner that would ignore the option never
runs it unisolated.

Registering a class that implements both methods makes both ports available:

```javascript
class SshRunner {
  async run(options) {
    // Return the existing one-shot RunnerResult.
  }

  async open(options) {
    // Return a SessionRunnerResult backed by one remote process.
  }
}

ShellRunnerFactory.register('remote-ssh', SshRunner);
const git = await GitPlumbing.createDefault({
  cwd: '/remote/path',
  env: 'remote-ssh'
});
```

Functional ports can be injected directly as well:

```javascript
const git = new GitPlumbing({
  cwd: '/remote/path',
  runner: runOnce,
  sessionRunner: openSession
});
```

When `runner` is custom and `sessionRunner` is omitted, session methods fail
with `UnsupportedCapabilityError`. Plumbing does not silently mix the custom
one-shot authority with a built-in local process authority.

Session adapters own process and stream mechanics only. They must not add
pooling, cache, retention, lease, or eviction policy; those belong to the
storage layer using the adapter.

## Why Streaming?

The library enforces a streaming-only interface to ensure memory efficiency. Even for small commands, the runner must provide a stream. The `GitStream` wrapper in the core library will handle collecting this stream if a buffered result is needed, providing safety limits to prevent Out-Of-Memory (OOM) errors.
