// A parent process for test/GitMergeTreeSession.test.js. It opens a merge-tree
// session in the repository and exits without closing it, printing the
// private directories that exist while the session is open.
import fs from 'node:fs';
import os from 'node:os';
import GitPlumbing from '../../index.js';

const [repoPath, base] = typeof Deno !== 'undefined' ? Deno.args : process.argv.slice(2);
const git = await GitPlumbing.createDefault({ cwd: repoPath });
await git.openMergeTreeSession({ attributesFrom: base });
const whileOpen = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('git-plumbing-isolated-'));
console.log(JSON.stringify({ whileOpen }));

if (typeof Deno !== 'undefined') {
  Deno.exit(0);
}
process.exit(0);
