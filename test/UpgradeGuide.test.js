import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import GitPlumbing, { GitObjectMissingError } from '../index.js';
import { loadErrorsCopy } from './support/load-errors-copy.js';

const guide = readFileSync(new URL('../UPGRADING.md', import.meta.url), 'utf8');
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

const sections = new Map(
  guide
    .split(/^## /mu)
    .slice(1)
    .map((section) => {
      const lineEnd = section.indexOf('\n');
      return [section.slice(0, lineEnd), section.slice(lineEnd + 1)];
    })
);

const breakingChanges = [
  ['SHA-256 object ids.', 'Accept both object ID formats'],
  ['A command or session is complete', 'Wait for the exit and both output pipes'],
  ['More than 10 MiB of stdout', 'Start streams on the first read'],
  ['Timeout codes.', 'Handle timeouts and signals by their fields'],
  ['On Bun and Deno, `run()` stderr', 'Read real stderr on Bun and Deno'],
];

const FACTORY_SECTION = 'From 2.x, await `createDefault()`';
const STREAM_SECTION = 'Start streams on the first read';
const STREAM_READERS_SECTION = 'Stream readers';
const ERROR_SECTION = 'Recognise errors across copies';

function example(heading, language = 'javascript') {
  const source = sections.get(heading)?.match(new RegExp('```' + language + '\\n([\\s\\S]*?)```', 'u'))?.[1];
  if (source === undefined) {
    throw new Error(`Missing ${language} example in "${heading}"`);
  }
  return source;
}

describe('the 4.x upgrade guide', () => {
  it('has one migration section for each breaking entry in 4.0.0-rc.1', () => {
    const rc1 = changelog.split(/^### \[4\.0\.0-rc\.1\]/mu)[1].split(/^## /mu)[0];
    const entries = [...rc1.matchAll(/^- \*\*BREAKING\*\*: (.+)/gmu)].map(([, entry]) => entry);
    expect(entries).toHaveLength(breakingChanges.length);
    for (const [prefix, heading] of breakingChanges) {
      expect(entries.some((entry) => entry.startsWith(prefix))).toBe(true);
      expect(sections.has(heading)).toBe(true);
    }
  });

  it('points from installation to the guide and from the guide to the installed scanner', () => {
    const installation = readme.split('## 📦 Installation')[1].split(/^## /mu)[0];
    expect(installation).toContain('(UPGRADING.md)');
    expect(example('Before you start', 'sh').trim()).toBe(
      'node node_modules/@git-stunts/plumbing/scripts/check-upgrade-4.js .'
    );
  });

  it('updates the return type of a 2.x declaration shim', () => {
    expect(example(FACTORY_SECTION, 'typescript')).toContain('Promise<GitPlumbing>');
  });

  let repo;
  let modules;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'plumbing-upgrade-example-'));
    modules = mkdtempSync(fileURLToPath(new URL('./.upgrade-examples-', import.meta.url)));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(modules, { recursive: true, force: true });
  });

  async function load(heading, ...exports) {
    const module = join(modules, 'example.mjs');
    writeFileSync(module, example(heading) + `\nexport { ${exports.join(', ')} };\n`);
    return import(/* @vite-ignore */ pathToFileURL(module).href);
  }

  it('opens plumbing from the awaited 2.x migration example', async () => {
    const { openPlumbing } = await load(FACTORY_SECTION, 'openPlumbing');
    const promise = GitPlumbing.createDefault({ cwd: repo });
    expect(promise.execute).toBeUndefined();
    await promise;
    expect(await (await openPlumbing(repo)).execute({ args: ['--version'] })).toMatch(/^git version /u);
  });

  it('uses the object format for both supported ID widths', async () => {
    const { emptyTreeFor } = await load(breakingChanges[0][1], 'emptyTreeFor');
    expect(emptyTreeFor('a'.repeat(40)).format).toBe('sha1');
    expect(emptyTreeFor('b'.repeat(64)).format).toBe('sha256');
  });

  it('collects a real blob and rejects a failed command', async () => {
    const { readCompleteBlob } = await load(STREAM_READERS_SECTION, 'readCompleteBlob');
    const plumbing = await openRepo(repo);
    const oid = await plumbing.execute({ args: ['hash-object', '-w', '--stdin'], input: 'complete' });
    expect(new TextDecoder().decode(await readCompleteBlob(plumbing, oid))).toBe('complete');
    await expect(readCompleteBlob(plumbing, '0'.repeat(40))).rejects.toThrow('Git did not finish reading the blob');
  });

  it('starts the Git command on first demand and reads a blob larger than the unread limit', async () => {
    const { readBlobChunks } = await load(STREAM_SECTION, 'readBlobChunks');
    const plumbing = await openRepo(repo);
    const size = 11 * 1024 * 1024;
    const oid = await plumbing.execute({ args: ['hash-object', '-w', '--stdin'], input: 'x'.repeat(size) });
    const calls = [];
    const injected = {
      executeStream(options) {
        calls.push(options.args);
        return plumbing.executeStream(options);
      },
    };

    const chunks = readBlobChunks(injected, oid);
    expect(calls).toEqual([]);

    let received = 0;
    for await (const chunk of chunks) {
      received += chunk.byteLength;
    }
    expect(calls).toEqual([['cat-file', 'blob', oid]]);
    expect(received).toBe(size);

    await expect(readBlobChunks(injected, '0'.repeat(40)).next()).rejects.toThrow('Git did not finish reading the blob');
  });

  // A 3.x custom runner can close stdout normally and report a signal or start error beside zero.
  for (const ending of [{ signal: 'SIGTERM' }, { error: new Error('start failed') }, { timedOut: true }]) {
    const legacy = new GitPlumbing({
      runner: async () => ({
        stdoutStream: new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.of(1));
            controller.close();
          },
        }),
        exitPromise: Promise.resolve({ code: 0, timedOut: false, stderr: '', ...ending }),
      }),
    });
    const reason = Object.keys(ending)[0];
    it(`rejects a collected blob when a custom runner reports zero with ${reason}`, async () => {
      const { readCompleteBlob } = await load(STREAM_READERS_SECTION, 'readCompleteBlob');
      await expect(readCompleteBlob(legacy, '0'.repeat(40))).rejects.toThrow('Git did not finish reading the blob');
    });
    it(`rejects a streamed blob when a custom runner reports zero with ${reason}`, async () => {
      const { readBlobChunks } = await load(STREAM_SECTION, 'readBlobChunks');
      const chunks = readBlobChunks(legacy, '0'.repeat(40));
      expect((await chunks.next()).value).toEqual(Uint8Array.of(1));
      await expect(chunks.next()).rejects.toThrow('Git did not finish reading the blob');
    });
  }

  it('recognises a missing object from a library with its own copy of plumbing', async () => {
    const { readIfPresent } = await load(ERROR_SECTION, 'readIfPresent');
    const ownCopy = await loadErrorsCopy();
    const missing = new ownCopy.GitObjectMissingError('missing object', 'read');
    const other = new Error('other failure');
    expect(missing instanceof GitObjectMissingError).toBe(false);
    expect(await readIfPresent(() => Promise.reject(missing))).toBe(null);
    await expect(readIfPresent(() => Promise.reject(other))).rejects.toBe(other);
  });
});

async function openRepo(cwd) {
  const plumbing = await GitPlumbing.createDefault({ cwd });
  await plumbing.execute({ args: ['init', '-q', '--object-format=sha1'] });
  return plumbing;
}
