# Git Commit Lifecycle Tutorial

This guide walks you through the low-level construction of a Git commit using the `@git-stunts/plumbing` domain entities and services. Run the examples in order: each one uses what the earlier ones made.

To do all of this in one call, use `createCommitFromFiles()` on the repository service, as the [README](../README.md#atomic-commit-flow) shows.

## 🧱 1. Constructing GitBlobs

The foundation of every Git repository is the blob (binary large object). Blobs store file content without filenames or metadata. The `GitPersistenceService` writes a blob to the Git object database and returns its id.

```javascript
import GitPlumbing, { GitBlob, GitPersistenceService } from '@git-stunts/plumbing';

const plumbing = await GitPlumbing.createDefault({ cwd: '.' });
const persistence = new GitPersistenceService({ plumbing });

// Create a blob from string content
const blob = GitBlob.fromContent('Hello, Git Plumbing!');

// Or from a Uint8Array
const binaryBlob = GitBlob.fromContent(new Uint8Array([1, 2, 3]));

const blobSha = await persistence.writeBlob(blob);
```

## 🌳 2. Building GitTrees

Trees map filenames to blobs (or other trees) and assign file modes.
To add an entry one at a time, import `GitTreeEntry` from
`@git-stunts/plumbing`, construct it with `{ path, sha, mode }`, and pass it to
`tree.addEntry(entry)`. Use the tree that the method returns.

```javascript
import { GitTree } from '@git-stunts/plumbing';

// Create the tree from its entries
const tree = new GitTree(null, [
  { path: 'hello.txt', sha: blobSha.toString(), mode: '100644' }
]);

const treeSha = await persistence.writeTree(tree);
```

## 📝 3. Creating GitCommits

Commits wrap trees with metadata like author, committer, and message.
To write one through the persistence service, import `GitCommit` from
`@git-stunts/plumbing` and construct it with `sha: null`, the `treeSha`,
`author`, `committer`, and `message`. Supply `parents` as an array of commit
ids when the commit has parents. `persistence.writeCommit(commit)` returns the
new commit id as a `GitSha`.

This example uses `git commit-tree`, which reads the message from its input.

```javascript
import { GitSignature } from '@git-stunts/plumbing';

const author = new GitSignature({
  name: 'James Ross',
  email: 'james@flyingrobots.dev'
});

const commitSha = await plumbing.execute({
  args: ['commit-tree', treeSha.toString()], // Add '-p', <parent> for each parent
  input: 'Feat: my first plumbing commit\n',
  env: {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email
  }
});
```

## 🔗 4. Updating References

Finally, point a branch to your new commit.

```javascript
const repo = await GitPlumbing.createRepository({ cwd: '.' });
await repo.updateRef({
  ref: 'refs/heads/main',
  newSha: commitSha
});
```
