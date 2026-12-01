/**
 * @fileoverview Domain service for sanitizing git command arguments
 */

import ValidationError from '../errors/ValidationError.js';
import ProhibitedFlagError from '../errors/ProhibitedFlagError.js';

/**
 * Sanitizes and validates git command arguments.
 * Implements a defense-in-depth strategy by whitelisting commands,
 * blocking dangerous flags, and preventing global flag escapes.
 */
export default class CommandSanitizer {
  static MAX_ARGS = 1000;
  static MAX_ARG_LENGTH = 8192;
  static MAX_TOTAL_LENGTH = 65536;

  /**
   * Comprehensive whitelist of allowed git plumbing and essential porcelain commands.
   * @private
   */
  static _ALLOWED_COMMANDS = new Set([
    'rev-parse',
    'update-ref',
    'cat-file',
    'hash-object',
    'ls-tree',
    'commit-tree',
    'write-tree',
    'read-tree',
    'rev-list',
    'mktree',
    'unpack-objects',
    'symbolic-ref',
    'for-each-ref',
    'show-ref',
    'diff-tree',
    'diff-index',
    'diff-files',
    'merge-base',
    'ls-files',
    'check-ignore',
    'check-attr',
    'init',
    'config',
    'fast-import',
    'merge-tree',
    'log',
    'show',
    'prune',
    'repack'
  ]);

  /**
   * The only arguments `repack` accepts: a geometric roll-up that deletes the
   * packs it makes redundant. Each appears exactly once, in either order, and
   * nothing else may appear before or after the command.
   * @private
   */
  static _REPACK_ARGS = Object.freeze(['--geometric=2', '-d']);

  /**
   * Global git flags that are strictly prohibited.
   */
  static PROHIBITED_GLOBAL_FLAGS = [
    '--exec-path',
    '--html-path',
    '--man-path',
    '--info-path',
    '--work-tree',
    '--git-dir',
    '--namespace',
    '--template',
    '-c',
    '--config',
    '-C'
  ];

  /**
   * Command-specific flags that are prohibited due to security risks.
   */
  static PROHIBITED_COMMAND_FLAGS = [
    '--upload-pack',
    '--receive-pack',
    '--ext-cmd'
  ];

  /**
   * Per-command flag allowlists for commands with restricted flag sets.
   * Only flags listed here are permitted for these commands.
   * Commands not in this map have no additional restrictions beyond global prohibitions.
   * @private
   */
  static _COMMAND_FLAG_ALLOWLISTS = {
    'show': new Set([
      '--format', '--pretty', '-s', '--no-patch', '--quiet', '-q',
      '--name-only', '--name-status', '--stat', '--numstat', '--shortstat',
      '--oneline', '--abbrev-commit', '--no-abbrev-commit', '--date', '--no-notes'
    ]),
    'log': new Set([
      '--format', '--pretty', '-z', '--oneline',
      '-n', '--max-count', '-1', '-2', '-3', '-4', '-5', '-10', '-20', '-50', '-100',
      '--skip', '--since', '--until', '--after', '--before',
      '--author', '--committer', '--grep', '--all-match', '--invert-grep',
      '--regexp-ignore-case', '-i', '-E', '-F', '-P',
      '--ancestry-path', '--first-parent', '--no-merges', '--merges',
      '--reverse', '--date-order', '--author-date-order', '--topo-order',
      '--abbrev-commit', '--no-abbrev-commit', '--abbrev', '--date',
      '--relative-date', '--parents', '--children', '--left-right',
      '--graph', '--decorate', '--no-decorate', '--source',
      '--no-walk', '--stdin', '--cherry', '--cherry-pick', '--cherry-mark',
      '--boundary', '--simplify-by-decoration'
    ]),
    'prune': new Set([
      '--dry-run', '-n', '--verbose', '-v', '--no-progress', '--expire'
    ]),
    'fast-import': new Set([
      '--quiet', '--done'
    ]),
    'merge-tree': new Set([
      '--write-tree', '--stdin', '-z', '--name-only', '--no-messages',
      '--allow-unrelated-histories'
    ])
  };

  /**
   * Enforces command-level safety requirements that a flag allowlist cannot
   * express by itself.
   * @param {string} command
   * @param {string[]} args
   * @param {number} commandIndex
   * @throws {ProhibitedFlagError} If a command omits a required safety flag
   *   or differs from its only allowed form
   * @private
   */
  static _validateCommandSafety(command, args, commandIndex) {
    if (command === 'repack') {
      CommandSanitizer._validateRepackShape(args, commandIndex);
      return;
    }
    if (command !== 'prune') {
      return;
    }
    const commandArgs = args.slice(commandIndex + 1);
    const endOfOptions = commandArgs.indexOf('--');
    const flags = endOfOptions === -1 ? commandArgs : commandArgs.slice(0, endOfOptions);
    if (!flags.includes('--dry-run') && !flags.includes('-n')) {
      throw new ProhibitedFlagError('prune', 'CommandSanitizer.sanitize', {
        message: "The 'prune' command is allowed only with --dry-run or -n"
      });
    }
  }

  /**
   * Accepts `repack` only as `repack --geometric=2 -d`, with the two flags in
   * either order. Positional arguments, `--`, global options before the
   * command, other flags, other geometric factors, and repeated flags are
   * all refused.
   * @param {string[]} args
   * @param {number} commandIndex
   * @throws {ProhibitedFlagError} If the arguments differ from the accepted form
   * @private
   */
  static _validateRepackShape(args, commandIndex) {
    const allowedArgs = CommandSanitizer._REPACK_ARGS;
    const commandArgs = args.slice(commandIndex + 1);
    // The allowed arguments are distinct, so equal counts plus the presence of
    // each one mean each appears exactly once and nothing else appears.
    const isAllowedShape = commandIndex === 0
      && commandArgs.length === allowedArgs.length
      && allowedArgs.every((arg) => commandArgs.includes(arg));
    if (!isAllowedShape) {
      throw new ProhibitedFlagError('repack', 'CommandSanitizer.sanitize', {
        message: `The 'repack' command is allowed only as 'repack ${allowedArgs.join(' ')}'`
      });
    }
  }

  /**
   * Validates command-specific flags against the allowlist.
   * @param {string} command - The git subcommand (e.g., 'show', 'log')
   * @param {string[]} args - All arguments including flags
   * @param {number} commandIndex - Index of the command in args array
   * @throws {ProhibitedFlagError} If a flag is not in the allowlist
   * @private
   */
  static _validateCommandFlags(command, args, commandIndex) {
    const allowlist = CommandSanitizer._COMMAND_FLAG_ALLOWLISTS[command];
    if (!allowlist) {
      return; // No allowlist = no additional restrictions
    }

    for (let i = commandIndex + 1; i < args.length; i++) {
      const arg = args[i];

      // Stop flag validation at end-of-options marker
      // Everything after '--' is a pathspec or ref, not a flag
      if (arg === '--') {
        break;
      }

      // Skip non-flag arguments (refs, paths, etc.)
      if (!arg.startsWith('-')) {
        continue;
      }

      // Handle numeric short forms: -n10, -15 (equivalent to -n 10, -n 15)
      // These are valid for commands like 'log' that have -n in their allowlist
      if (/^-n?\d+$/.test(arg)) {
        if (allowlist.has('-n')) {
          continue; // Numeric form allowed if -n is in allowlist
        }
      }

      // Handle --flag=value format: extract just the flag portion
      const flagPart = arg.includes('=') ? arg.split('=')[0] : arg;

      if (!allowlist.has(flagPart)) {
        throw new ProhibitedFlagError(arg, 'CommandSanitizer.sanitize', {
          message: `Flag '${flagPart}' is not allowed for '${command}' command`
        });
      }
    }
  }

  /**
   * Dynamically allows a command.
   * @param {string} commandName
   */
  static allow(commandName) {
    CommandSanitizer._ALLOWED_COMMANDS.add(commandName.toLowerCase());
  }

  /**
   * @param {Object} [options]
   * @param {number} [options.maxCacheSize=100]
   */
  constructor({ maxCacheSize = 100 } = {}) {
    /** @private */
    this._cache = new Map();
    /** @private */
    this._maxCacheSize = maxCacheSize;
  }

  /**
   * Validates a list of arguments for potential injection or prohibited flags.
   * Includes memoization to skip re-validation of repetitive commands.
   * @param {string[]} args - The array of git arguments to sanitize.
   * @returns {string[]} The validated arguments array.
   * @throws {ValidationError|ProhibitedFlagError} If validation fails.
   */
  sanitize(args) {
    if (!Array.isArray(args)) {
      throw new ValidationError('Arguments must be an array', 'CommandSanitizer.sanitize');
    }

    if (args.length === 0) {
      throw new ValidationError('Arguments array cannot be empty', 'CommandSanitizer.sanitize');
    }

    if (args.length > CommandSanitizer.MAX_ARGS) {
      throw new ValidationError(`Too many arguments: ${args.length}`, 'CommandSanitizer.sanitize');
    }

    let totalLength = 0;
    for (const arg of args) {
      if (typeof arg !== 'string') {
        throw new ValidationError('Each argument must be a string', 'CommandSanitizer.sanitize', { arg });
      }
      totalLength += arg.length;
      if (arg.length > CommandSanitizer.MAX_ARG_LENGTH) {
        throw new ValidationError(`Argument too long: ${arg.length}`, 'CommandSanitizer.sanitize');
      }
    }
    if (totalLength > CommandSanitizer.MAX_TOTAL_LENGTH) {
      throw new ValidationError(`Total arguments length too long: ${totalLength}`, 'CommandSanitizer.sanitize');
    }

    // The cache key must preserve every argument. A lossy structural key can
    // collide across commands with different safety properties.
    const cacheKey = JSON.stringify(args);
    if (this._cache.has(cacheKey)) {
      return args;
    }

    // Special case: allow exactly ['--version'] as a global flag check
    if (args.length === 1 && args[0] === '--version') {
      return args;
    }

    // Find the first non-flag argument to identify the subcommand
    let subcommandIndex = -1;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg.startsWith('-')) {
        subcommandIndex = i;
        break;
      }
    }

    // Block global flags anywhere, especially before the subcommand
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const lowerArg = arg.toLowerCase();
      
      // Prohibit dangerous global flags anywhere
      if (CommandSanitizer.PROHIBITED_GLOBAL_FLAGS.some(flag => lowerArg === flag || lowerArg.startsWith(`${flag}=`))) {
        throw new ProhibitedFlagError(arg, 'CommandSanitizer.sanitize');
      }

      // Prohibit dangerous command flags
      if (CommandSanitizer.PROHIBITED_COMMAND_FLAGS.some(flag => lowerArg === flag || lowerArg.startsWith(`${flag}=`))) {
        throw new ProhibitedFlagError(arg, 'CommandSanitizer.sanitize');
      }
    }

    // The base command must be in the whitelist
    const commandArg = subcommandIndex !== -1 ? args[subcommandIndex] : args[0];
    const command = commandArg.toLowerCase();
    if (!CommandSanitizer._ALLOWED_COMMANDS.has(command)) {
      throw new ValidationError(`Prohibited git command detected: ${command}`, 'CommandSanitizer.sanitize', { command });
    }

    // Validate per-command flag allowlists
    CommandSanitizer._validateCommandFlags(command, args, subcommandIndex !== -1 ? subcommandIndex : 0);
    CommandSanitizer._validateCommandSafety(command, args, subcommandIndex !== -1 ? subcommandIndex : 0);

    // Manage cache size
    if (this._cache.size >= this._maxCacheSize) {
      const firstKey = this._cache.keys().next().value;
      this._cache.delete(firstKey);
    }
    this._cache.set(cacheKey, true);

    return args;
  }
}
