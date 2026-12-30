# The Git Plumbing Guide

Welcome to the industrial-grade way of interacting with Git. This guide covers the essential patterns for using `@git-stunts/plumbing` effectively.

## 1. Asynchronous Initialization

As of v3.0, `plumbing` requires asynchronous initialization. This allows the library to perform runtime-specific environment checks and validate your working directory without blocking the event loop.

```javascript
import GitPlumbing from '@git-stunts/plumbing';

// Recommended: High-level repository service (blobs, trees, commits, refs)
const git = await GitPlumbing.createRepository({ cwd: './path/to/repo' });

// Low-level: Access the raw plumbing instance (execute, executeStream, sessions)
const plumbing = await GitPlumbing.createDefault({ cwd: '.' });
```

## 2. Command Execution

The plumbing instance's `execute` method is the workhorse of the library. It wraps Git commands with a robust retry policy, telemetry, and memory safety.

```javascript
// A simple command
const sha = await git.revParse({ revision: 'HEAD' });

// Command with stdin input
const blobSha = await plumbing.execute({
  args: ['hash-object', '-w', '--stdin'],
  input: 'The content to hash'
});
```

### Memory Safety & OOM Protection

By default, `execute` limits the returned output to **10MB** to prevent accidental heap exhaustion. You can tune this per call:

```javascript
const largeOutput = await plumbing.execute({
  args: ['cat-file', '-p', largeBlobSha],
  maxBytes: 100 * 1024 * 1024 // Allow up to 100MB
});
```

### Deadlines

Each git process has **120 seconds** to finish. Pass `timeout`, in milliseconds, to `execute` or `executeStream` on the plumbing instance to give one call a shorter or longer deadline:

```javascript
import GitPlumbing from '@git-stunts/plumbing';

const plumbing = await GitPlumbing.createDefault({ cwd: '.' });

await plumbing.execute({
  args: ['repack', '--geometric=2', '-d'],
  timeout: 30 * 60 * 1000 // Allow each attempt 30 minutes
});
```

- The deadline is **per attempt**: a retry gets the whole `timeout` again. It is separate from `retryPolicy.totalTimeout`, which decides only whether another attempt may start; see [the retry budget](./ADVANCED_GUIDE.md#the-retry-budget).
- At the deadline plumbing stops the process. `execute` rejects with `Git command timed out`, `details.timedOut: true` and `details.code: null`, does not retry, and never returns the partial output as success. With `executeStream`, await `stream.finished` and check `timedOut`: when it is true, what you read is incomplete.
- `timeout` must be an integer from 1 to 2,147,483,647 (about 24.8 days, the longest a JavaScript timer can wait). `execute`, `executeStream` and `changedFiles` refuse any other value with an `InvalidArgumentError`, and no process starts.

## 3. Working with Entities

`plumbing` provides lightweight domain entities for core Git concepts. These are not just plain objects; they are validated via **Zod** schemas.

### GitSha

```javascript
import { GitSha } from '@git-stunts/plumbing';

// Validate a SHA-1 (40-digit) or SHA-256 (64-digit) object id (throws if invalid)
const sha = GitSha.from('4b825dc642cb6eb9a060e54bf8d69288fbee4904');

if (sha.isEmptyTree()) {
  console.log('This is the root of everything.');
}
```

### GitRef

```javascript
import { GitRef } from '@git-stunts/plumbing';

const branch = GitRef.branch('main'); // refs/heads/main
const tag = GitRef.tag('v1.0.0');      // refs/tags/v1.0.0

console.log(branch.shortName()); // "main"
```

## 4. The Commit Pipeline

One of the most powerful features of `plumbing` is the ability to create full Git commits from raw data without touching the index.

```javascript
const commitSha = await git.createCommitFromFiles({
  branch: 'refs/heads/archive', // Optional: updates this ref automatically
  message: 'Snapshot 2024-05-01',
  files: [
    { path: 'doc.txt', content: 'Archived content' },
    { path: 'assets/logo.png', content: fs.readFileSync('logo.png') }
  ],
  parents: [currentHeadSha],
  author: { name: 'Archiver', email: 'bot@example.com' },
  committer: { name: 'Archiver', email: 'bot@example.com' }
});
```

## 5. Error Handling

`plumbing` uses structured error types to help you diagnose issues precisely. Every plumbing error carries the stable `code` of its class; recognise errors with `isPlumbingError(err, code?)`, which also works when the error came from a different installed copy of plumbing 4.0.0 or later, where `instanceof` fails.

```javascript
import { isPlumbingError, PlumbingErrorCode } from '@git-stunts/plumbing';

try {
  await plumbing.execute({ args: ['rev-parse', 'HEAD'] });
} catch (err) {
  if (isPlumbingError(err, PlumbingErrorCode.GIT_REPOSITORY_LOCKED)) {
    console.error('Another git process holds the lock; try again later.');
  } else if (isPlumbingError(err)) {
    console.error(`Operation failed: ${err.operation} (${err.code})`);
    console.error(`Details: ${JSON.stringify(err.details)}`);
  }
}
```

See [Recognising Errors](./README.md#-recognising-errors) for every code.

For more complex scenarios involving custom runtimes or massive data streams, see the [Advanced Guide](./ADVANCED_GUIDE.md).
