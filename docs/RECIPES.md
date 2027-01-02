# Git Plumbing Recipes

This guide provides step-by-step instructions for common low-level Git workflows using `@git-stunts/plumbing`.

## 🏗️ Commit from Scratch

Creating a commit without using high-level porcelain commands (`git add`, `git commit`) involves four primary steps: hashing the content, building the tree, creating the commit object, and updating the reference.

While `GitRepositoryService.createCommitFromFiles` handles this automatically, understanding the underlying plumbing is essential for complex graph manipulations.

### 1. Hash the Content (Blob)
First, turn your files into Git blobs. Use the `GitPersistenceService` or raw execution.

```javascript
import GitPlumbing, { GitBlob, GitSha } from '@git-stunts/plumbing';

const plumbing = await GitPlumbing.createDefault({ cwd: '.' });
const repo = await GitPlumbing.createRepository({ cwd: '.' });

// High-level way:
const blobSha = await repo.writeBlob(GitBlob.fromContent('Hello, Git!'));

// Low-level way:
const shaStr = await plumbing.execute({
  args: ['hash-object', '-w', '--stdin'],
  input: 'Hello, Git!'
});
const lowLevelSha = GitSha.from(shaStr.trim());
```

### 2. Build the Tree
Create a tree object that maps filenames to the blobs created in step 1.
To build the tree incrementally, import `GitTreeEntry` from
`@git-stunts/plumbing` and pass an instance to `GitTree.addEntry()`.
The method returns the resulting tree.

```javascript
import { GitTree } from '@git-stunts/plumbing';

const tree = new GitTree(null, [
  { path: 'hello.txt', sha: blobSha.toString(), mode: '100644' }
]);
const treeSha = await repo.writeTree(tree);
```

### 3. Create the Commit
Create a commit object that points to your tree. To write it through the
repository service, import `GitCommit` from `@git-stunts/plumbing`, construct
the commit with the id from `writeTree()`, and pass it to `repo.writeCommit()`.
The method returns the new commit id as a `GitSha`.

When calling `git commit-tree` directly, pass the message as input and add
`-p <parent>` to `args` for each parent.

```javascript
const commitSha = await plumbing.execute({
  args: ['commit-tree', treeSha.toString()], // No parent: a root commit
  input: 'Initial plumbing commit\n',
  env: {
    GIT_AUTHOR_NAME: 'James',
    GIT_AUTHOR_EMAIL: 'james@test.com',
    GIT_COMMITTER_NAME: 'James',
    GIT_COMMITTER_EMAIL: 'james@test.com'
  }
});
```

### 4. Update the Reference
Point your branch (e.g., `main`) to the new commit.

```javascript
await repo.updateRef({ ref: 'refs/heads/main', newSha: commitSha });
```

---

## 🌊 Streaming Large Blobs

For large files, avoid buffering the entire content into memory by using the streaming API.

```javascript
import GitPlumbing from '@git-stunts/plumbing';

const plumbing = await GitPlumbing.createDefault({ cwd: '.' });
const stream = await plumbing.executeStream({
  args: ['cat-file', '-p', 'HEAD:large-asset.bin']
});

// Process chunks as they arrive
for await (const chunk of stream) {
  // chunk is a Uint8Array
  doSomethingWithChunk(chunk);
}

const { code, timedOut } = await stream.finished;
if (timedOut || code !== 0) {
  throw new Error('git did not finish, so the chunks are not the whole file');
}
```

## 🛠️ Handling Repository Locks

If a command fails because the repository is locked, use a custom retry policy.

```javascript
import GitPlumbing, { CommandRetryPolicy, isPlumbingError, PlumbingErrorCode } from '@git-stunts/plumbing';

const plumbing = await GitPlumbing.createDefault({ cwd: '.' });
const policy = new CommandRetryPolicy({
  maxAttempts: 5,
  initialDelayMs: 200,
  totalTimeout: 5000 // start no retry once 5 seconds have passed
});

try {
  await plumbing.execute({
    args: ['update-ref', 'refs/heads/main', newSha],
    retryPolicy: policy
  });
} catch (err) {
  if (isPlumbingError(err, PlumbingErrorCode.GIT_REPOSITORY_LOCKED)) {
    console.error('Repository is locked. Remediation: ' + err.details.remediation);
  }
}
```
