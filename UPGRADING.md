# Upgrading to @git-stunts/plumbing 4

## Stream readers

In 3.x, a reader could receive the first 128 KiB of a 4 MiB blob and then see a clean end. Treat a read failure and a failed command as separate reasons to discard the partial output.

- If a deadline cuts off a command or session, reading unfinished stdout now throws a `GitPlumbingError` with `details.timedOut: true`. This applies to `getReader().read()`, `for await` and `collect()`. Use `finished` to retrieve stderr.
- If a Node stream is destroyed before its end, the read now rejects with its error. If it gave no error, check for `details.code === 'OUTPUT_CLOSED_EARLY'`. Calling `destroy()` on the GitStream yourself is intentional cancellation.
- Even if stdout ends cleanly, await `finished` and check that `code === 0` and `timedOut` is false. Git may close stdout first and then miss its deadline. Only commit the data after both the read and the command succeed.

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
  if (result.timedOut || result.code !== 0) {
    throw new Error('Git did not finish reading the blob');
  }
  return data;
}
```

For larger data, stream into temporary storage and discard it on either failure. A deadline is not retried. Set a longer deadline or split the work if necessary.
