import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const script = 'scripts/check-upgrade-4.js';

function project(sources) {
  const dir = mkdtempSync(join(tmpdir(), 'plumbing-upgrade-'));
  for (const [file, content] of Object.entries(sources)) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    timeout: 10000,
  });
}

function findings(dir) {
  const result = run('--json', dir);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(1);
  return result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

const cases = [
  [
    'unawaited-default',
    'src/start.ts',
    'const git = Plumbing.createDefault<Opts>({ cwd }) satisfies API;',
    'const git = await\n Plumbing.createDefault<Opts>({ cwd });',
  ],
  [
    'sync-declaration',
    'types/api.d.ts',
    'static createDefault(opts: { cwd: string }): GitPlumbing;',
    'static createDefault(opts: Options): Promise<GitPlumbing>;',
  ],
  [
    'missing-runner',
    'runner.mjs',
    'new GitPlumbing({ cwd });',
    'new GitPlumbing({ cwd, runner });',
  ],
  [
    'fixed-id-width',
    'src/hash.cjs',
    'const isSha = /^[0-9a-f]{40}$/i;',
    'if (title.length === 40) print(title);',
  ],
  [
    'timeout-retry',
    'retry.tsx',
    'try { await git.execute(cmd) } catch (e) { if (e.details.timedOut) return git.execute(cmd); }',
    'try { await git.execute(cmd) } catch (e) { if (e.details.timedOut) report(e); }',
  ],
  [
    'unread-stream',
    'read.mts',
    'async function lazy() { const output = await git.executeStream(cmd); return output; }',
    'async function read() { const output = await git.executeStream(cmd); return output.collect(); }',
  ],
  [
    'error-instanceof',
    'errors.cts',
    'if (err instanceof GitPlumbingError) throw err;',
    'if (isPlumbingError(err, code) || err instanceof TypeError) throw err;',
  ],
];
const manifest = (range, extra = {}) =>
  JSON.stringify(
    {
      dependencies: {
        '@git-stunts/plumbing': range,
        ...extra,
      },
    },
    null,
    2
  );

describe('the read-only 4.x upgrade check', () => {
  for (const [hazard, file, positive, negative] of cases) {
    it('reports only ' + hazard + ' at the source line', () => {
      const source = '\uFEFF// first line\r\n' + positive + '\r\n' + negative;
      const dir = project({ [file]: source });
      const result = findings(dir);
      expect(result).toEqual([
        { file, line: 2, hazard, message: expect.stringContaining('README') },
      ]);
      expect(readFileSync(join(dir, file), 'utf8')).toBe(source);
    });
  }

  it('checks what receives the member access before treating a promise as handled', () => {
    const dir = project({
      'use.ts': [
        'async function load() { return GitPlumbing.createDefault().execute(cmd); }',
        'await GitPlumbing.createDefault().execute(cmd);',
        'const run = () => GitPlumbing.createDefault()?.execute(cmd);',
        'const git = flag ? GitPlumbing.createDefault() : fallback;',
        'await (GitPlumbing.createDefault())["execute"](cmd);',
        '(await GitPlumbing.createDefault()).execute(cmd);',
        'const later = () => GitPlumbing.createDefault();',
        'await GitPlumbing.createDefault().then(use);',
        'const ready = GitPlumbing.createDefault().then<GitPlumbing>(use);',
        'class Factory { static createDefault(): Promise<GitPlumbing> { return load(); } }',
      ].join('\n'),
    });
    expect(findings(dir).map(({ line, hazard }) => [line, hazard])).toEqual(
      [1, 2, 3, 4, 5].map((line) => [line, 'unawaited-default'])
    );
  });

  it('scans template substitutions, including nested ones, but skips raw and escaped text', () => {
    const dir = project({
      'templates.js': [
        'const text = `${GitPlumbing.createDefault().execute(cmd)}`;',
        'const sample = `GitPlumbing.createDefault() \\${new GitPlumbing()}',
        '${format({ label: `nested ${GitPlumbing.createDefault()?.execute(cmd)}` })}',
        '${(await GitPlumbing.createDefault()).execute(cmd)} GitPlumbing.createDefault()`;',
        'const id = `0123456789abcdef0123456789abcdef01234567`;',
        'const label = `${prefix}0123456789abcdef0123456789abcdef01234567`;',
      ].join('\r\n'),
    });
    expect(findings(dir).map(({ line, hazard }) => [line, hazard])).toEqual([
      [1, 'unawaited-default'],
      [3, 'unawaited-default'],
      [5, 'fixed-id-width'],
    ]);
  });

  it('keeps regex contents apart from code and comments without hiding id widths or division', () => {
    const dir = project({
      'regex.js': [
        'const matcher = /[/*]/;',
        'const git = GitPlumbing.createDefault();',
        'new GitPlumbing();',
        'const sha = /refs\\/[0-9a-f]{40}/i;',
        'const sample = /GitPlumbing.createDefault()|[{40}]/;',
        'const ratio = total / GitPlumbing.createDefault().count / count;',
      ].join('\n'),
    });
    expect(findings(dir).map(({ line, hazard }) => [line, hazard])).toEqual([
      [2, 'unawaited-default'],
      [3, 'missing-runner'],
      [4, 'fixed-id-width'],
      [6, 'unawaited-default'],
    ]);
  });

  it('checks constructors without parentheses but leaves member constructors alone', () => {
    const dir = project({
      'constructor.ts': [
        'new GitPlumbing;',
        'new GitPlumbing.Factory();',
        'new GitPlumbing["Factory"]();',
        'new GitPlumbing({ runner });',
        'const instance = new GitPlumbing',
      ].join('\n'),
    });
    expect(findings(dir).map(({ line, hazard }) => [line, hazard])).toEqual([
      [1, 'missing-runner'],
      [5, 'missing-runner'],
    ]);
  });

  it('bounds stream readers to their own typed function, including nested methods', () => {
    const dir = project({
      'streams.ts': [
        'async function lazy(): Promise<GitStream> {',
        '  const output = await git.executeStream(cmd);',
        '  return output;',
        '}',
        'function unrelated(output: GitStream): void { output.collect(); }',
        'const saved = session.stdout;',
        'class Reader { read(saved: GitStream): void { saved.collect(); } }',
        'async function read(): Promise<string> {',
        '  const result = await git.executeStream(cmd);',
        '  return result.text();',
        '}',
        'async function wrapped(): Promise<{ streams: GitStream[] }> {',
        '  const local = await git.executeStream(cmd);',
        '  return { streams: [local] };',
        '}',
        'const local = otherStream; local.read();',
      ].join('\n'),
    });
    expect(findings(dir).map(({ line, hazard }) => [line, hazard])).toEqual([
      [2, 'unread-stream'],
      [6, 'unread-stream'],
      [13, 'unread-stream'],
    ]);
  });

  it('reports a 3.x range beside a consumer and leaves 4.x alone', () => {
    const dir = project({
      'package.json': manifest('^3.1.0', { '@git-stunts/git-cas': '^8' }),
      'lib/package.json': manifest('^4.0.0', { '@git-stunts/git-warp': '^21' }),
    });
    expect(findings(dir)).toEqual([
      {
        file: 'package.json',
        line: 3,
        hazard: 'plumbing-range',
        message: expect.stringContaining('4.x'),
      },
    ]);
  });

  it('finds disjoint ranges across manifests even within one major', () => {
    const dir = project({
      'package.json': manifest('~4.1.0'),
      'app/package.json': manifest('>=4.2.0 <5'),
    });
    const result = findings(dir);
    expect(result).toHaveLength(1);
    expect(result[0].hazard).toBe('plumbing-range');
    expect(result[0].line).toBe(3);
  });

  it('does not report comments, strings, awaited, chained or returned calls, output, or symlinks', () => {
    const bad = 'GitPlumbing.createDefault();';
    const dir = project({
      'package.json': manifest('^3 || ^4.1.0'),
      'pkgs/ui/package.json': manifest('4.x'),
      'src/client.js': [
        '// ' + bad,
        '/* ' + bad + ' */',
        'const help = "' + bad + '";',
        'const sample = ' + String.fromCharCode(96) + bad + String.fromCharCode(96),
        'async function load() { return GitPlumbing.createDefault(); }',
        'const git = await\n  GitPlumbing.createDefault();',
        'GitPlumbing.createDefault()\n.then(use);',
        'const data = session.stdout; for await (const chunk of data) consume(chunk);',
      ].join('\n'),
      'node_modules/lib/bad.js': bad,
      'dist/bundle.js': bad,
      'build/api.d.ts': 'createDefault(): GitPlumbing;',
      '.git/head.js': bad,
    });
    symlinkSync(dir, join(dir, 'loop'), 'dir');
    const { status, stdout, stderr } = run(dir);
    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it('finds exact widths, a test id, a timeout message retry and a returned stdout', () => {
    const dir = project({
      'x.js': [
        'if (sha.length !== 40) reject();',
        'if (objectId.length === 40) accept();',
        "const fixture = '0123456789abcdef0123456789abcdef01234567';",
        "try { await send() } catch (err) { if (err.message.includes('timed out')) send() }",
        'function later(session) { return session.stdout; }',
        'function elsewhere(session) { return session.stdout.getReader(); }',
      ].join('\n'),
    });
    expect(findings(dir).map(({ line, hazard }) => [line, hazard])).toEqual([
      [1, 'fixed-id-width'],
      [2, 'fixed-id-width'],
      [3, 'fixed-id-width'],
      [4, 'timeout-retry'],
      [5, 'unread-stream'],
    ]);
  });

  it('distinguishes sessions from process output and only counts readers in the same function', () => {
    const dir = project({
      'output.ts': [
        'const stdout = options.stdout ?? process.stdout;',
        'function result(child) { return child.stdout; }',
        'const channel = await git.openSession(opts);',
        'const unread = channel.stdout;',
        'function late() { return unread.collect(); }',
        'async function read() { const good: GitStream = await git.executeStream(args); return good.collect(); }',
        'async function open() { return await git.executeStream(args); }',
        'async function lazy() { const session = await git.openSession(opts); return session.stdout; }',
      ].join('\n'),
    });
    expect(findings(dir).map(({ line, hazard }) => [line, hazard])).toEqual([
      [4, 'unread-stream'],
      [7, 'unread-stream'],
      [8, 'unread-stream'],
    ]);
  });

  it('checks consumers in another dependency section and ignores non-registry ranges', () => {
    const dir = project({
      'package.json': JSON.stringify({
        devDependencies: { '@git-stunts/plumbing': '~2.8.0' },
        dependencies: { '@git-stunts/git-warp': '^21' },
      }),
      'other/package.json': manifest('file:../local'),
    });
    expect(findings(dir).map(({ file, hazard }) => [file, hazard])).toEqual([
      ['package.json', 'plumbing-range'],
    ]);
  });

  it('prints a human-readable remedy for each finding', () => {
    const result = run(project({ 'a.js': 'err instanceof GitProtocolError;' }));
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /^a\.js:1: error-instanceof: .*isPlumbingError\(err, code\).*\n$/
    );
  });

  it('returns 2 on bad arguments, absent paths, or invalid manifests', () => {
    const dir = project({ 'package.json': '{' });
    for (const args of [[], ['--bad', dir], [dir, dir], [join(dir, 'missing')], [dir]]) {
      const result = run(...args);
      expect(result.status).toBe(2);
      expect(result.stderr.length).toBeGreaterThan(0);
      expect(result.stdout).toBe('');
    }
  });
});
