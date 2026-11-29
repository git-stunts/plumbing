/**
 * @fileoverview A plumbing-owned git directory for sessions run with no user configuration
 */

const PREFIX = 'git-plumbing-isolated-';

/**
 * Its configuration is the only one git reads in an isolated session: no
 * global or system file, and `core.attributesFile` pinned to the null device so
 * git's default (`$XDG_CONFIG_HOME/git/attributes`) is not read either.
 */
const CONFIG = '[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tattributesFile = /dev/null\n';

/**
 * A minimal bare git directory in the system temporary directory.
 *
 * An isolated session points `GIT_DIR` here and `GIT_OBJECT_DIRECTORY` at the
 * repository's objects, so git reads this directory's configuration and
 * (absent) `info/attributes` instead of the repository's, and still reads and
 * writes the repository's objects. It holds no objects and no refs, and is
 * written by hand rather than by `git init`, so no template directory reaches
 * it. Only SHA-1 repositories are supported, as everywhere in plumbing.
 */
export default class IsolatedGitDirectory {
  /**
   * @param {string} path
   * @param {function(string): Promise<void>} remove
   * @private
   */
  constructor(path, remove) {
    /** @type {string} */
    this.path = path;
    this._remove = remove;
    this._disposed = null;
  }

  /**
   * @returns {Promise<IsolatedGitDirectory>}
   */
  static async create() {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = await mkdtemp(join(tmpdir(), PREFIX));
    const remove = async (target) => await rm(target, { recursive: true, force: true });
    try {
      await mkdir(join(path, 'objects'));
      await mkdir(join(path, 'refs'));
      await writeFile(join(path, 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(join(path, 'config'), CONFIG);
    } catch (error) {
      await remove(path);
      throw error;
    }
    return new IsolatedGitDirectory(path, remove);
  }

  /**
   * Removes the directory. Repeated calls are harmless.
   * @returns {Promise<void>}
   */
  async dispose() {
    this._disposed ??= this._remove(this.path).catch(() => {
      // A temporary directory that cannot be removed is left to the system.
    });
    await this._disposed;
  }
}
