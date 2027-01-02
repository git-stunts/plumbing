# Upgrading to @git-stunts/plumbing 4

Use this guide to move from 3.x or 2.x to 4.0.0. Start with the scanner, then review the changes to the APIs you use.

## Before you start

Run the read-only scanner from the root of the consumer project with Node 20 or later. It ships with plumbing 4.x.

```sh
node node_modules/@git-stunts/plumbing/scripts/check-upgrade-4.js .
```

If your project still has 2.x or 3.x installed, run the script from a 4.x checkout and pass the path to your project in place of `.`. If your project uses plumbing only through git-warp, use the checkout when the scanner is unavailable at the path above. Review each finding and follow its section below. See the [scanner options and exit statuses](README.md#checking-a-4x-upgrade).

| Finding | What to change |
| --- | --- |
| `unawaited-default`, `sync-declaration`, `missing-runner` | [From 2.x, await `createDefault()`](#from-2x-await-createdefault) |
| `fixed-id-width` | [Accept both object ID formats](#accept-both-object-id-formats) |
| `timeout-retry` | [Set a deadline and handle timeouts once](#set-a-deadline-and-handle-timeouts-once) |
| `unread-stream` | [Start streams on the first read](#start-streams-on-the-first-read) |
| `error-instanceof` | [Recognise errors across copies](#recognise-errors-across-copies) |
| `plumbing-range` | [Keep one copy of plumbing](#keep-one-copy-of-plumbing) |

## From 2.x, await `createDefault()`

If `execute` is undefined after `const plumbing = GitPlumbing.createDefault({ cwd })`, the factory returned a promise. It has done so since 3.0.0. Await it before calling any instance method.

```javascript
import GitPlumbing from '@git-stunts/plumbing';

async function openPlumbing(cwd) {
  const plumbing = await GitPlumbing.createDefault({ cwd });
  return plumbing;
}
```

If a handwritten `.d.ts` still declares a synchronous return, `tsc` accepts the broken call. Change the return type in that declaration from `GitPlumbing` to `Promise<GitPlumbing>`. This shim covers a project that uses `cwd` and `execute({ args })`.

```typescript
declare module '@git-stunts/plumbing' {
  export default class GitPlumbing {
    static createDefault(options?: { cwd?: string }): Promise<GitPlumbing>;
    execute(options: { args: string[] }): Promise<string>;
  }
}
```

If you construct `new GitPlumbing({ cwd })` directly, add an explicit `runner` or switch to the awaited factory, which supplies the built-in runner for your runtime.

## Accept both object ID formats

If a query returns a 64-character ID, or a validator starts accepting one, update your storage, parsers, validation and fixtures to handle both 40 hex digits for SHA-1 and 64 for SHA-256. Use `GitSha.from(id)` for validation and read its `format` (`sha1` or `sha256`) wherever behavior depends on the format. This example uses a known repository ID to get the empty tree for its format.

```javascript
import { GitSha } from '@git-stunts/plumbing';

function emptyTreeFor(repositoryOid) {
  return GitSha.emptyTree(GitSha.from(repositoryOid).format);
}
```

`GitSha.LENGTH`, `GitSha.EMPTY_TREE` and `plumbing.emptyTree` still refer to SHA-1. Use the repository's format when generating empty-tree IDs or all-zero IDs. Writes such as `updateRef()`, `writeTree()` and `writeCommit()` reject IDs in the wrong format with `InvalidArgumentError`. If you inject a stub or wrapper into the typed persistence APIs, forward `git rev-parse --show-object-format` or return the repository's format (`sha1` or `sha256`). Older Git may echo the option itself. An empty response now raises `UnsupportedCapabilityError`.

## Wait for the exit and both output pipes

If a completion promise settles later than the child process's `exit` event, a helper may still hold stdout or stderr open. Completion now waits for the process to exit and both pipes to end, so stderr includes the available diagnostics even when they arrive after exit. Consume stdout and await `stream.finished` from `executeStream()` or `session.finished` from `openSession()`. If you use a built-in runner directly, await `exitPromise`.

Set a deadline if a helper may keep a pipe open. For a session with no `timeout`, call `terminate()` when you need to stop waiting. If a deadline fires after Git exited, `timedOut` still reports the deadline and `signal` can be `null`. In a custom runner, settle completion only after both pipes and the process have settled.

## Start streams on the first read

If a delayed reader receives `UNREAD_OUTPUT_LIMIT_EXCEEDED`, more than 10 MiB of stdout arrived before the consumer started reading. The limit stays at 10 MiB. Plumbing drains and discards further output so the command can finish. A reader that starts promptly can stream blobs larger than the limit.

If your library returns an unread stream, move `executeStream()` inside an async generator. Calling the generator returns an iterable. The first `.next()` or `for await` read starts the command. The git-cas `readBlobStream()` fallback uses this pattern. [git-cas #177](https://github.com/git-stunts/git-cas/pull/177)

```javascript
async function* readBlobChunks(plumbing, oid) {
  const stream = await plumbing.executeStream({ args: ['cat-file', 'blob', oid] });
  let result;
  try {
    yield* stream;
  } finally {
    await stream.destroy();
    result = await stream.finished;
  }
  if (result.timedOut || result.signal || result.error || result.code !== 0) {
    throw new Error('Git did not finish reading the blob');
  }
}
```

The caller must consume the iterable to a clean end before treating the bytes as complete. For a consumer-facing Web stream, start the iterator in `pull()` and set `highWaterMark: 0` to avoid a pull before the consumer reads.

## Stream readers

In 3.x, a reader could receive the first 128 KiB of a 4 MiB blob and then see a clean end. Treat a read failure and a failed command as separate reasons to discard the partial output.

- If a deadline cuts off a command or session, reading unfinished stdout now throws a `GitPlumbingError` with `details.timedOut: true`. This applies to `getReader().read()`, `for await` and `collect()`. Use `finished` to retrieve stderr.
- If a Node stream is destroyed before its end, the read now rejects with its error. If it gave no error, check for `details.code === 'OUTPUT_CLOSED_EARLY'`. Calling `destroy()` on the GitStream yourself is intentional cancellation.
- Even if stdout ends cleanly, await `finished` and require zero exit status with no timeout, signal or start error. Git may close stdout first and then miss its deadline. Only commit the data after both the read and the command succeed.

For example, when reading a blob small enough to collect in memory, let the original read failure propagate after the command finishes.

```javascript
async function readCompleteBlob(plumbing, oid) {
  const stream = await plumbing.executeStream({ args: ['cat-file', 'blob', oid] });
  let data;
  let result;
  try {
    data = await stream.collect();
  } finally {
    result = await stream.finished;
  }
  if (result.timedOut || result.signal || result.error || result.code !== 0) {
    throw new Error('Git did not finish reading the blob');
  }
  return data;
}
```

For larger data, stream into temporary storage and discard it on either failure. A deadline is not retried. Set a longer deadline or split the work if necessary.

## Handle timeouts and signals by their fields

If a status check expected 1 or 137 from a killed process, it now sees `code: null`. Those numbers appeared in older runtime-specific results, including rc.1. The built-in runners return no Git exit code for a deadline, a signal or a failed start. Keep `null` distinct from zero. With `executeStream()`, `finished` passes through the custom runner’s result. An older runner can return zero alongside a signal or an error. Reject that result even when stdout ends cleanly. In thrown errors from `execute()` and `executeWithStatus()`, check `err.details.timedOut` for a deadline, `err.details.signal` for the leader's signal when one is known, and `err.details.originalError` for a start failure when available. The corresponding fields on stream and session completion results are `timedOut`, `signal` and `error`.

When Git exits, `executeWithStatus()` returns its actual exit status in `status`, including nonzero values. For a classified Git failure from `execute()`, read `details.code`. Both methods reject if Git timed out, was killed, or never gave an exit code. A timeout bypasses custom classifier rules. Custom runners and session runners should report `code: null` for a deadline or signal and report the signal if known. If you supply custom classifier rules, `test()` receives the signal as its third argument and `create()` receives it in its options. Both receive the nullable code.

## Read real stderr on Bun and Deno

If a Bun or Deno consumer looked for the literal `Command timed out` in `run()` stderr, change it to check `timedOut` on the result from `exitPromise`. The result's `stderr` contains the bounded text the process actually wrote. It may be empty. Use that text for diagnostics.

## Set a deadline and handle timeouts once

If a command takes too long, set `timeout` on `execute()` or `executeStream()` in milliseconds. Its value must be an integer from 1 to 2,147,483,647. Omit it or pass `undefined` for the 120,000 ms default. Older versions ignored this key on both methods, so review calls that already pass it.

`retryPolicy.totalTimeout` sets the budget for starting another attempt. A command can finish after that budget and will still return its own output or error. If you matched `Total operation timeout exceeded`, handle the last attempt's error instead.

Plumbing does not retry timeouts. Remove retry-on-timeout handlers. The command may already have changed repository state. For work that needs more time, raise the deadline or split the work into smaller operations.

## Recognise errors across copies

If a library throws a plumbing error and your `instanceof` check misses it, the library may resolve a different installation. Starting with rc.2, plumbing can pass errors from other branded copies through unchanged. Use `isPlumbingError(err, code)` with the public `PlumbingErrorCode` map.

```javascript
import { isPlumbingError, PlumbingErrorCode } from '@git-stunts/plumbing/errors';

async function readIfPresent(read) {
  try {
    return await read();
  } catch (err) {
    if (isPlumbingError(err, PlumbingErrorCode.GIT_OBJECT_MISSING)) {
      return null;
    }
    throw err;
  }
}
```

Use `isPlumbingError(err)` to match any branded plumbing error. The code argument matches the error's class code. `err.details.code` can describe a more specific reason or contain Git's exit code. For an older version without the brand, keep the checks supported by that version until you can upgrade it too. See error details and recovery guidance in the [error catalog](https://github.com/git-stunts/plumbing/blob/main/docs/ERROR_CATALOG.md).

## Keep one copy of plumbing

If an application and a library pass plumbing instances across their boundary, align their dependencies so they share one copy. For libraries accepting or returning these instances, put `@git-stunts/plumbing` in `peerDependencies` with a matching range in `devDependencies`. If the library owns its instance, declare a compatible range such as `^4.0.0` in `dependencies`.

If your application uses plumbing only through git-warp, check both git-warp and git-cas in the dependency graph. Prefer versions of both libraries that accept `^4`. During migration, the application can temporarily pin the resolution at its root, after checking that the downstream versions work with 4.x. For an example of coordinating the two versions, see the [git-warp single-copy fix](https://github.com/git-stunts/git-warp/pull/1242).

For npm, add `overrides` to the root `package.json`. If the application also declares plumbing directly, use the same specifier there. [npm overrides](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#overrides)

```json
{
  "overrides": {
    "@git-stunts/plumbing": "^4.0.0"
  }
}
```

For Yarn, add `resolutions` to the root `package.json`. [Yarn resolutions](https://yarnpkg.com/configuration/manifest#resolutions)

```json
{
  "resolutions": {
    "@git-stunts/plumbing": "^4.0.0"
  }
}
```

For pnpm, use `overrides` in `pnpm-workspace.yaml`. [pnpm overrides](https://pnpm.io/settings#overrides)

```yaml
overrides:
  '@git-stunts/plumbing': '^4.0.0'
```

For older pnpm installations that read settings from `package.json`, the equivalent is `pnpm.overrides` in the root manifest.

```json
{
  "pnpm": {
    "overrides": {
      "@git-stunts/plumbing": "^4.0.0"
    }
  }
}
```

Reinstall with your package manager and review the updated lockfile. For an npm installation, `npm ls @git-stunts/plumbing` should show a single 4.x version, with shared instances marked `deduped`. For Yarn or pnpm, use `yarn why @git-stunts/plumbing` or `pnpm why @git-stunts/plumbing` and confirm the same resolution. Remove the temporary setting once compatible downstream ranges resolve to one copy.

See the changelog for the [4.0.0-rc.1 changes](https://github.com/git-stunts/plumbing/blob/main/CHANGELOG.md#400-rc1---2026-12-01), [4.0.0-rc.2 changes](https://github.com/git-stunts/plumbing/blob/main/CHANGELOG.md#400-rc2---2026-12-29) and [changes since rc.2](https://github.com/git-stunts/plumbing/blob/main/CHANGELOG.md#400---2027-01-02).
