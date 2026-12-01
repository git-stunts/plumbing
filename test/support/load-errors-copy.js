import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Loads a second, independent copy of plumbing's `errors.js` subpath, the way
 * a process does when an application and one of its libraries resolve
 * plumbing to different installed copies. The files are copied to a fresh
 * directory, so every module in the copy is a separate module instance with
 * its own class objects.
 * @returns {Promise<Record<string, unknown>>} the copy's `errors.js` namespace
 */
export async function loadErrorsCopy() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-plumbing-errors-copy-'));
  fs.copyFileSync(path.join(REPO_ROOT, 'errors.js'), path.join(root, 'errors.js'));
  fs.cpSync(path.join(REPO_ROOT, 'src/domain/errors'), path.join(root, 'src/domain/errors'), {
    recursive: true,
  });
  return await import(pathToFileURL(path.join(root, 'errors.js')).href);
}
