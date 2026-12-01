import CommandSanitizer from '../../../src/domain/services/CommandSanitizer.js';
import ValidationError from '../../../src/domain/errors/ValidationError.js';
import ProhibitedFlagError from '../../../src/domain/errors/ProhibitedFlagError.js';

// Oracle: the static command allowlist released in v3.3.3, plus 'repack',
// the only command added for geometric pack maintenance.
const EXPECTED_ALLOWED_COMMANDS = [
  'cat-file', 'check-attr', 'check-ignore', 'commit-tree', 'config',
  'diff-files', 'diff-index', 'diff-tree', 'fast-import', 'for-each-ref',
  'hash-object', 'init', 'log', 'ls-files', 'ls-tree', 'merge-base',
  'merge-tree', 'mktree', 'prune', 'read-tree', 'repack', 'rev-list', 'rev-parse', 'show', 'show-ref',
  'symbolic-ref', 'unpack-objects', 'update-ref', 'write-tree'
];

// Captured at module load, before any test calls CommandSanitizer.allow().
const ALLOWED_COMMANDS_AT_LOAD = [...CommandSanitizer._ALLOWED_COMMANDS].sort();

// Every repack form except `repack --geometric=2 -d` (in either flag order).
const REFUSED_REPACK_FORMS = [
  ['without -d', ['repack', '--geometric=2']],
  ['without --geometric=2', ['repack', '-d']],
  ['without arguments', ['repack']],
  ['with an extra flag', ['repack', '--geometric=2', '-d', '--write-bitmap-index']],
  ['with a positional argument', ['repack', '--geometric=2', '-d', 'HEAD']],
  ['with a trailing end-of-options marker', ['repack', '--geometric=2', '-d', '--']],
  ['with a leading end-of-options marker', ['repack', '--', '--geometric=2', '-d']],
  ['with a non-numeric geometric factor', ['repack', '--geometric=abc', '-d']],
  ['with geometric factor 3', ['repack', '--geometric=3', '-d']],
  ['with geometric factor 02', ['repack', '--geometric=02', '-d']],
  ['with a bare --geometric', ['repack', '--geometric', '-d']],
  ['with the geometric factor as a separate argument', ['repack', '--geometric', '2', '-d']],
  ['with the short geometric form', ['repack', '-g2', '-d']],
  ['with a duplicate -d', ['repack', '--geometric=2', '-d', '-d']],
  ['with a duplicate --geometric=2 and no -d', ['repack', '--geometric=2', '--geometric=2']],
  ['with -a -d', ['repack', '-a', '-d']],
  ['with -a added to the allowed form', ['repack', '-a', '--geometric=2', '-d']],
  ['with -A', ['repack', '--geometric=2', '-d', '-A']],
  ['with combined short flags', ['repack', '--geometric=2', '-ad']],
  ['with --cruft', ['repack', '--geometric=2', '-d', '--cruft']],
  ['with --unpack-unreachable', ['repack', '--geometric=2', '-d', '--unpack-unreachable=now']],
  ['with -f', ['repack', '--geometric=2', '-d', '-f']],
  ['with --window', ['repack', '--geometric=2', '-d', '--window=250']],
  ['with --max-pack-size', ['repack', '--geometric=2', '-d', '--max-pack-size=1m']],
  ['with an uppercase -D', ['repack', '--geometric=2', '-D']],
  ['with a global option before the command', ['--bare', 'repack', '--geometric=2', '-d']],
  ['with -d before the command', ['-d', 'repack', '--geometric=2']]
];

describe('CommandSanitizer', () => {
  let sanitizer;

  beforeEach(() => {
    sanitizer = new CommandSanitizer();
  });

  it('allows whitelisted commands', () => {
    expect(() => sanitizer.sanitize(['rev-parse', 'HEAD'])).not.toThrow();
  });

  it('allows log command for commit history traversal', () => {
    expect(() => sanitizer.sanitize(['log', '--format=%H', '-z', 'HEAD'])).not.toThrow();
  });

  it('allows show command for reading commit messages', () => {
    expect(() => sanitizer.sanitize(['show', '--format=%B', '-s', 'HEAD'])).not.toThrow();
  });

  it('allows prune only as a dry-run inspection', () => {
    expect(() => sanitizer.sanitize([
      'prune',
      '--dry-run',
      '--verbose',
      '--no-progress',
      '--expire=2026-07-01T00:00:00.000Z'
    ])).not.toThrow();
    expect(() => sanitizer.sanitize(['prune', '-n', '-v', '--expire=now'])).not.toThrow();
  });

  it('rejects destructive or unrestricted prune forms', () => {
    expect(() => sanitizer.sanitize(['prune', '--verbose'])).toThrow(ProhibitedFlagError);
    expect(() => sanitizer.sanitize(['prune', '--dry-run', '--expire=now', '--progress']))
      .toThrow(ProhibitedFlagError);
    expect(() => sanitizer.sanitize(['prune', '--', '--dry-run']))
      .toThrow(ProhibitedFlagError);
  });

  it('allows repack as the geometric roll-up form', () => {
    const args = ['repack', '--geometric=2', '-d'];
    expect(sanitizer.sanitize(args)).toBe(args);
  });

  it('allows repack as the geometric roll-up form with the flags reversed', () => {
    const args = ['repack', '-d', '--geometric=2'];
    expect(sanitizer.sanitize(args)).toBe(args);
  });

  for (const [form, args] of REFUSED_REPACK_FORMS) {
    it(`refuses repack ${form}`, () => {
      expect(() => sanitizer.sanitize(args)).toThrow(ProhibitedFlagError);
    });
  }

  it('adds only repack to the static command allowlist', () => {
    expect(ALLOWED_COMMANDS_AT_LOAD).toEqual(EXPECTED_ALLOWED_COMMANDS);
  });

  it('does not confuse safe and destructive commands in the memoization cache', () => {
    sanitizer.sanitize(['prune', '--dry-run']);
    expect(() => sanitizer.sanitize(['prune', '--verbose'])).toThrow(ProhibitedFlagError);
  });

  it('validates argument types before constructing a memoization key', () => {
    expect(() => sanitizer.sanitize(['rev-parse', 1n])).toThrow(ValidationError);
  });

  it('throws ValidationError for unlisted commands', () => {
    expect(() => sanitizer.sanitize(['push', 'origin', 'main'])).toThrow(ValidationError);
  });

  it('throws ProhibitedFlagError for banned flags', () => {
    expect(() => sanitizer.sanitize(['rev-parse', '--work-tree=/tmp', 'HEAD'])).toThrow(ProhibitedFlagError);
  });

  it('blocks global flags anywhere in the argument list', () => {
    expect(() => sanitizer.sanitize(['-C', '/tmp', 'rev-parse', 'HEAD'])).toThrow(ProhibitedFlagError);
    expect(() => sanitizer.sanitize(['rev-parse', '-c', 'user.name=attacker', 'HEAD'])).toThrow(ProhibitedFlagError);
    expect(() => sanitizer.sanitize(['--git-dir=/tmp/.git', 'rev-parse', 'HEAD'])).toThrow(ProhibitedFlagError);
  });

  it('allows exactly --version as a special case', () => {
    expect(() => sanitizer.sanitize(['--version'])).not.toThrow();
  });

  it('allows dynamic registration of commands', () => {
    const testCmd = 'test-command-' + Math.random();
    expect(() => sanitizer.sanitize([testCmd])).toThrow(ValidationError);
    CommandSanitizer.allow(testCmd);
    expect(() => sanitizer.sanitize([testCmd])).not.toThrow();
  });

  it('uses memoization to skip re-validation', () => {
    const args = ['rev-parse', 'HEAD'];
    const result = sanitizer.sanitize(args);
    expect(result).toBe(args);
  });

  it('handles cache eviction', () => {
    const smallSanitizer = new CommandSanitizer({ maxCacheSize: 2 });

    const args1 = ['rev-parse', 'HEAD'];
    const args2 = ['cat-file', '-p', '4b825dc642cb6eb9a060e54bf8d69288fbee4904'];
    const args3 = ['ls-tree', 'HEAD'];

    smallSanitizer.sanitize(args1);
    smallSanitizer.sanitize(args2);
    smallSanitizer.sanitize(args3);
  });

  describe('Per-command flag allowlists', () => {
    describe('show command', () => {
      it('allows whitelisted flags for show', () => {
        expect(() => sanitizer.sanitize(['show', '--format=%B', '-s', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['show', '--pretty=oneline', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['show', '--no-patch', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['show', '--quiet', 'HEAD'])).not.toThrow();
      });

      it('rejects non-whitelisted flags for show', () => {
        expect(() => sanitizer.sanitize(['show', '--diff-filter=A', 'HEAD'])).toThrow(ProhibitedFlagError);
        expect(() => sanitizer.sanitize(['show', '--follow', 'HEAD'])).toThrow(ProhibitedFlagError);
        expect(() => sanitizer.sanitize(['show', '-p', 'HEAD'])).toThrow(ProhibitedFlagError);
      });

      it('allows show with no ref (defaults to HEAD)', () => {
        expect(() => sanitizer.sanitize(['show'])).not.toThrow();
        expect(() => sanitizer.sanitize(['show', '--format=%B'])).not.toThrow();
      });
    });

    describe('log command', () => {
      it('allows whitelisted flags for log', () => {
        expect(() => sanitizer.sanitize(['log', '--format=%H', '-z', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['log', '-n', '10', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['log', '--max-count=50', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['log', '--oneline', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['log', '--first-parent', 'HEAD'])).not.toThrow();
      });

      it('rejects non-whitelisted flags for log', () => {
        expect(() => sanitizer.sanitize(['log', '--diff-filter=M', 'HEAD'])).toThrow(ProhibitedFlagError);
        expect(() => sanitizer.sanitize(['log', '--follow', 'HEAD'])).toThrow(ProhibitedFlagError);
        expect(() => sanitizer.sanitize(['log', '-p', 'HEAD'])).toThrow(ProhibitedFlagError);
      });

      it('allows log with no arguments', () => {
        expect(() => sanitizer.sanitize(['log'])).not.toThrow();
      });

      it('allows combined numeric short forms (-n10, -15)', () => {
        // -n10 is equivalent to -n 10
        expect(() => sanitizer.sanitize(['log', '-n10', 'HEAD'])).not.toThrow();
        // -15 is equivalent to -n 15 (git shorthand)
        expect(() => sanitizer.sanitize(['log', '-15', 'HEAD'])).not.toThrow();
        // Combined with other flags
        expect(() => sanitizer.sanitize(['log', '-n5', '--format=%H', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['log', '-3', '--oneline'])).not.toThrow();
      });
    });

    describe('fast-import command', () => {
      it('allows only the protocol flags used by the session adapter', () => {
        expect(() => sanitizer.sanitize(['fast-import', '--quiet', '--done'])).not.toThrow();
        expect(() => sanitizer.sanitize(['fast-import', '--force'])).toThrow(ProhibitedFlagError);
        expect(() => sanitizer.sanitize(['fast-import', '--export-marks=marks']))
          .toThrow(ProhibitedFlagError);
      });
    });

    describe('merge-tree command', () => {
      it('allows only the flags the merge-tree session uses', () => {
        expect(() => sanitizer.sanitize([
          '--attr-source=0123456789abcdef0123456789abcdef01234567',
          'merge-tree',
          '--write-tree',
          '--stdin',
          '-z',
          '--name-only',
          '--no-messages',
          '--allow-unrelated-histories'
        ])).not.toThrow();
      });

      it('rejects merge-tree flags the session does not use', () => {
        expect(() => sanitizer.sanitize(['merge-tree', '--write-tree', '-X', 'ours', 'a', 'b']))
          .toThrow(ProhibitedFlagError);
        expect(() => sanitizer.sanitize(['merge-tree', '--write-tree', '--merge-base=HEAD', 'a', 'b']))
          .toThrow(ProhibitedFlagError);
      });
    });

    describe('diff-tree command', () => {
      it('allows the global --attr-source before diff-tree, as changedFiles() passes it', () => {
        expect(() => sanitizer.sanitize([
          '--attr-source=0123456789abcdef0123456789abcdef01234567',
          'diff-tree',
          '-r',
          '-z',
          '--raw',
          '--numstat',
          '--no-abbrev',
          '-M',
          '-l0',
          '0123456789abcdef0123456789abcdef01234567',
          '89abcdef0123456789abcdef0123456789abcdef'
        ])).not.toThrow();
      });
    });

    describe('other commands have no additional restrictions', () => {
      it('allows any flags for rev-parse', () => {
        expect(() => sanitizer.sanitize(['rev-parse', '--show-toplevel'])).not.toThrow();
        expect(() => sanitizer.sanitize(['rev-parse', '--abbrev-ref', 'HEAD'])).not.toThrow();
      });

      it('allows any flags for cat-file', () => {
        expect(() => sanitizer.sanitize(['cat-file', '-p', 'HEAD'])).not.toThrow();
        expect(() => sanitizer.sanitize(['cat-file', '-t', 'HEAD'])).not.toThrow();
      });
    });
  });

  describe('Argument injection protection (spawn safety)', () => {
    it('safely handles shell metacharacters in flag values', () => {
      // spawn() passes args directly - no shell parsing
      expect(() => sanitizer.sanitize(['log', '--format=%; rm -rf /', 'HEAD'])).not.toThrow();
      expect(() => sanitizer.sanitize(['log', '--author=foo; cat /etc/passwd', 'HEAD'])).not.toThrow();
    });

    it('safely handles backticks in arguments', () => {
      expect(() => sanitizer.sanitize(['log', '--format=`whoami`', 'HEAD'])).not.toThrow();
    });

    it('safely handles $() command substitution in arguments', () => {
      expect(() => sanitizer.sanitize(['log', '--format=$(id)', 'HEAD'])).not.toThrow();
    });

    it('safely handles pipe characters in arguments', () => {
      expect(() => sanitizer.sanitize(['log', '--format=%s | malicious', 'HEAD'])).not.toThrow();
    });

    it('safely handles newlines in arguments', () => {
      expect(() => sanitizer.sanitize(['log', '--format=%s\n%b', 'HEAD'])).not.toThrow();
    });

    it('safely handles quotes in arguments', () => {
      expect(() => sanitizer.sanitize(['log', '--author="John Doe"', 'HEAD'])).not.toThrow();
      expect(() => sanitizer.sanitize(['log', "--author='Jane Doe'", 'HEAD'])).not.toThrow();
    });
  });

  describe('NUL-terminated output (log -z)', () => {
    it('allows log with -z flag', () => {
      expect(() => sanitizer.sanitize(['log', '-z', '--format=%H', 'HEAD'])).not.toThrow();
    });

    it('allows log with -z and multiple format specifiers', () => {
      expect(() => sanitizer.sanitize(['log', '-z', '--format=%H%x00%s%x00%b'])).not.toThrow();
    });

    it('allows log with -z combined with -n', () => {
      expect(() => sanitizer.sanitize(['log', '-z', '-n', '10', 'HEAD'])).not.toThrow();
    });

    it('allows log with -z and --max-count', () => {
      expect(() => sanitizer.sanitize(['log', '-z', '--max-count=50', 'main..HEAD'])).not.toThrow();
    });

    it('allows log with -z and ancestry path traversal', () => {
      expect(() => sanitizer.sanitize(['log', '-z', '--ancestry-path', '--format=%H', 'main..HEAD'])).not.toThrow();
    });

    it('allows log with -z and first-parent for linear history', () => {
      expect(() => sanitizer.sanitize(['log', '-z', '--first-parent', '--format=%H%x00%P', 'HEAD'])).not.toThrow();
    });

    it('allows log with -z and reverse for chronological order', () => {
      expect(() => sanitizer.sanitize(['log', '-z', '--reverse', '--format=%H', 'HEAD~10..HEAD'])).not.toThrow();
    });
  });

  describe('Edge cases', () => {
    it('throws for empty array', () => {
      expect(() => sanitizer.sanitize([])).toThrow(ValidationError);
    });

    it('allows commands with only the command name (no flags or refs)', () => {
      expect(() => sanitizer.sanitize(['show'])).not.toThrow();
      expect(() => sanitizer.sanitize(['log'])).not.toThrow();
      expect(() => sanitizer.sanitize(['rev-parse'])).not.toThrow();
    });

    it('handles flags with = values correctly', () => {
      expect(() => sanitizer.sanitize(['log', '--format=%H'])).not.toThrow();
      expect(() => sanitizer.sanitize(['log', '--max-count=10'])).not.toThrow();
    });

    it('stops flag validation at end-of-options marker (--)', () => {
      // Args after '--' are pathspecs/refs, not flags - should not be validated
      expect(() => sanitizer.sanitize(['show', '--format=%B', '--', '-weird-ref-name'])).not.toThrow();
      expect(() => sanitizer.sanitize(['log', '--oneline', '--', '--not-a-flag'])).not.toThrow();
      // Disallowed flag BEFORE '--' should still throw
      expect(() => sanitizer.sanitize(['show', '-p', '--', 'file.txt'])).toThrow(ProhibitedFlagError);
    });
  });
});
