/**
 * @fileoverview A plumbing-owned git directory for sessions run with no user configuration
 */

import LiveResourceRegistry from './LiveResourceRegistry.js';

const PREFIX = 'git-plumbing-isolated-';

/**
 * Its configuration is the only one git reads in an isolated session: no
 * global or system file, `core.attributesFile` pinned to the null device so
 * git's default (`$XDG_CONFIG_HOME/git/attributes`) is not read either, and
 * `core.bigFileThreshold` pinned to git's default (512 MiB), above which a
 * diff treats a file as binary.
 */
const CONFIG =
  '[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tattributesFile = /dev/null\n\tbigFileThreshold = 512m\n';

/**
 * A minimal bare git directory in the system temporary directory.
 *
 * An isolated session points `GIT_DIR` here and `GIT_OBJECT_DIRECTORY` at the
 * repository's objects, so git reads this directory's configuration and
 * (absent) `info/attributes` instead of the repository's, and still reads and
 * writes the repository's objects. It holds no objects and no refs, and is
 * written by hand rather than by `git init`, so no template directory reaches
 * it. Only SHA-1 repositories are supported, as everywhere in plumbing.
 *
 * It is held in the LiveResourceRegistry until disposed, so a process that
 * exits or is ended by SIGINT, SIGTERM or SIGHUP with a session still open
 * removes it synchronously on the way out.
 */
export default class IsolatedGitDirectory {
  /**
   * @param {string} path
   * @param {function(string): Promise<void>} remove
   * @param {function(string): void} removeNow - Synchronous, for process exit.
   * @param {LiveResourceRegistry} registry
   * @private
   */
  constructor(path, remove, removeNow, registry) {
    /** @type {string} */
    this.path = path;
    this._remove = remove;
    this._disposed = null;
    this._unregister = registry.add({
      release: () => {
        try {
          removeNow(path);
        } catch {
          // A temporary directory that cannot be removed is left to the system.
        }
      },
    });
  }

  /**
   * @param {Object} [options]
   * @param {LiveResourceRegistry} [options.registry=LiveResourceRegistry.shared()]
   * @returns {Promise<IsolatedGitDirectory>}
   */
  static async create({ registry = LiveResourceRegistry.shared() } = {}) {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { basename, join } = await import('node:path');
    const path = await mkdtemp(join(tmpdir(), PREFIX));
    const remove = async (target) => await rm(target, { recursive: true, force: true });
    const removeNow = (target) => {
      // Only ever a directory this class created.
      if (basename(target).startsWith(PREFIX)) {
        rmSync(target, { recursive: true, force: true });
      }
    };
    try {
      await mkdir(join(path, 'objects'));
      await mkdir(join(path, 'refs'));
      await writeFile(join(path, 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(join(path, 'config'), CONFIG);
    } catch (error) {
      await remove(path);
      throw error;
    }
    return new IsolatedGitDirectory(path, remove, removeNow, registry);
  }

  /**
   * Removes the directory. Repeated calls are harmless.
   * @returns {Promise<void>}
   */
  async dispose() {
    this._unregister();
    this._disposed ??= this._remove(this.path).catch(() => {
      // A temporary directory that cannot be removed is left to the system.
    });
    await this._disposed;
  }
}
