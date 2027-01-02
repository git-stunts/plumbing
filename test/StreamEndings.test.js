import { mkdtempSync, rmSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import GitPlumbing from '../index.js';
import GitStream from '../src/infrastructure/GitStream.js';
import ShellRunnerFactory from '../src/infrastructure/factories/ShellRunnerFactory.js';

// Oracle: git-stunts/plumbing#93 and git-stunts/plumbing#97. Output that is
// only a part of the answer never looks complete: the stream fails. A reader
// that stops on purpose gets no error.
const DECODER = new TextDecoder();
const CLOSED_EARLY = { name: 'GitPlumbingError', details: { code: 'OUTPUT_CLOSED_EARLY' } };
const TIMED_OUT = { name: 'GitPlumbingError', message: 'Git command timed out', details: { code: null, timedOut: true } };

const rejectionOf = (promise) =>
  promise.then(
    (answer) => {
      throw new Error(`expected a rejection, got ${JSON.stringify(answer)?.slice(0, 80)}`);
    },
    (error) => error
  );

async function readerText(stream) {
  const reader = stream.getReader();
  let text = '';
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    text += DECODER.decode(next.value);
  }
  return text;
}

async function loopText(stream) {
  let text = '';
  for await (const chunk of stream) {
    text += DECODER.decode(chunk);
  }
  return text;
}

const READS = [
  ['getReader()', readerText],
  ['for await', loopText],
  ['collect()', (stream) => stream.collect({ asString: true })],
];

describe('a Node stream that is destroyed before its end', () => {
  for (const [name, read] of READS) {
    it(`fails ${name} with a typed error when it gave none`, async () => {
      const source = new PassThrough();
      source.write('part');
      source.once('data', () => setImmediate(() => source.destroy()));
      source.pause();

      expect(await rejectionOf(read(new GitStream(source)))).toMatchObject(CLOSED_EARLY);
    });

    it(`fails ${name} with its own error`, async () => {
      const source = new PassThrough();
      source.write('part');
      const cause = new Error('pipe broke');
      source.once('data', () => setImmediate(() => source.destroy(cause)));
      source.pause();

      expect(await rejectionOf(read(new GitStream(source)))).toBe(cause);
    });

    it(`fails ${name} when it was destroyed before the first read`, async () => {
      const source = new PassThrough();
      source.write('part');
      source.destroy();

      expect(await rejectionOf(read(new GitStream(source)))).toMatchObject(CLOSED_EARLY);
    });

    it(`gives ${name} all the data of a normal end`, async () => {
      const source = new PassThrough();
      source.write('whole ');
      source.end('answer');

      expect(await read(new GitStream(source))).toBe('whole answer');
    });
  }

  it('is a normal end when the destroy comes after the end', async () => {
    const source = new PassThrough();
    source.end('whole');
    const reader = new GitStream(source).getReader();

    expect(DECODER.decode((await reader.read()).value)).toBe('whole');
    expect((await reader.read()).done).toBe(true);
    source.destroy();
    expect((await reader.read()).done).toBe(true);
  });
});

describe('a Web stream that does not reach its end', () => {
  for (const [name, read] of READS) {
    it(`fails ${name} with its own error`, async () => {
      const cause = new Error('pipe broke');
      const source = new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode('part')),
        pull: (controller) => controller.error(cause),
      }, { highWaterMark: 0 });

      expect((await rejectionOf(read(new GitStream(source)))).message).toBe('pipe broke');
    });
  }
});

describe('a reader that stops on purpose', () => {
  const sources = [
    ['Node', () => {
      const source = new PassThrough();
      source.write('part');
      return source;
    }],
    ['Web', () => new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('part')) })],
  ];
  for (const [name, open] of sources) {
    it(`gets no error when it leaves the loop on a ${name} stream`, async () => {
      let text = '';
      for await (const chunk of new GitStream(open())) {
        text += DECODER.decode(chunk);
        break;
      }
      expect(text).toBe('part');
    });
  }

  it('gets no error from a read that waits when it destroys the stream', async () => {
    const stream = new GitStream(sources[0][1]());
    const reader = stream.getReader();
    await reader.read();
    const waiting = reader.read();
    await stream.destroy();

    expect((await waiting).done).toBe(true);
    expect((await reader.read()).done).toBe(true);
  });
});

// Medium: real processes on the runtime that runs the test. Only the deadline
// can end a process that sleeps, and each test waits for `finished`, not for a time.
describe('the stdout of a command at its deadline', () => {
  const DEADLINE_MS = 1000;
  const MIB = 1024 * 1024;
  const SIZE = 4 * MIB;
  const NEVER = 'exec sleep 100000';
  let directory;
  let git;
  let blob;

  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'plumbing-stream-endings-'));
    git = await GitPlumbing.createDefault({ cwd: directory });
    await git.execute({ args: ['init', '-q'] });
    blob = await git.execute({ args: ['hash-object', '-w', '--stdin'], input: 'x'.repeat(SIZE) });
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** A plumbing that runs `script` where the call would run git. */
  function standIn(script) {
    const { runner, sessionRunner } = ShellRunnerFactory.createPorts();
    const shell = (run) => (options) =>
      run(options.args.includes('--version') || options.args.includes('rev-parse') || options.args.includes('-e')
        ? options
        : { ...options, command: 'sh', args: ['-c', script] });
    const session = shell(sessionRunner);
    session.capabilities = sessionRunner.capabilities;
    return new GitPlumbing({ cwd: directory, runner: shell(runner), sessionRunner: session });
  }

  // The reproduction of git-stunts/plumbing#71.
  const holds = {
    'getReader()': async (stream) => {
      const reader = stream.getReader();
      let bytes = (await reader.read()).value.length;
      const ending = await stream.finished;
      const error = await rejectionOf((async () => {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          bytes += next.value.length;
        }
        return bytes;
      })());
      return { ending, error };
    },
    'for await': async (stream) => {
      let ending = null;
      const error = await rejectionOf((async () => {
        for await (const chunk of stream) {
          ending ??= chunk.length > 0 ? await stream.finished : null;
        }
        return 'a clean end';
      })());
      return { ending, error };
    },
  };
  for (const [name, hold] of Object.entries(holds)) {
    it(`fails ${name} that read one chunk and held the stream`, async () => {
      const args = ['cat-file', 'blob', blob];
      const { ending, error } = await hold(await git.executeStream({ args, timeout: DEADLINE_MS }));

      expect(ending).toMatchObject({ code: null, timedOut: true });
      expect(error).toMatchObject(TIMED_OUT);
      expect(error.details.args).toEqual(args);
    });

    it(`fails ${name} of a session that read one chunk and held the stream`, async () => {
      const session = await git.openSession({ args: ['cat-file', '--batch'], timeout: DEADLINE_MS });
      await session.write(`${blob}\n`);

      const { ending, error } = await hold(session.stdout);

      expect(ending).toMatchObject({ code: null, timedOut: true });
      expect(error).toMatchObject(TIMED_OUT);
    });
  }

  it('fails a read that waits, and a first read after the deadline', async () => {
    const waiting = await standIn(`printf PART; ${NEVER}`).executeStream({ args: ['log'], timeout: DEADLINE_MS });
    expect(await rejectionOf(readerText(waiting))).toMatchObject(TIMED_OUT);

    const late = await standIn(`printf PART; ${NEVER}`).executeStream({ args: ['log'], timeout: DEADLINE_MS });
    await late.finished;
    expect(await rejectionOf(loopText(late))).toMatchObject(TIMED_OUT);
  });

  it('ends stderr without an error, and keeps it', async () => {
    const stream = await standIn(`echo diagnostics >&2; ${NEVER}`).executeStream({ args: ['log'], timeout: DEADLINE_MS });

    await rejectionOf(loopText(stream));

    expect(await stream.finished).toMatchObject({ timedOut: true, stderr: 'diagnostics\n' });
  });

  it('keeps the clean end of a stdout that ended before the deadline', async () => {
    const script = `printf WHOLE; exec >&-; ${NEVER}`;
    const stream = await standIn(script).executeStream({ args: ['log'], timeout: DEADLINE_MS });
    const session = await standIn(script).openSession({ args: ['log'], timeout: DEADLINE_MS });

    for (const { stdout, finished } of [{ stdout: stream, finished: stream.finished }, session]) {
      expect((await finished).timedOut).toBe(true);
      expect(await loopText(stdout)).toBe('WHOLE');
    }
  });

  it('raises nothing outside the stream when the reader has left', async () => {
    const left = await standIn(`printf PART; ${NEVER}`).executeStream({ args: ['log'], timeout: DEADLINE_MS });
    const reader = left.getReader();
    await reader.read();
    reader.releaseLock();
    const never = await standIn(NEVER).executeStream({ args: ['log'], timeout: DEADLINE_MS });

    // The test runner fails on an unhandled error or rejection.
    expect((await left.finished).timedOut).toBe(true);
    expect((await never.finished).timedOut).toBe(true);
  });

  it('gives no error to the reader of a session that its owner terminated', async () => {
    const session = await standIn(`printf PART; ${NEVER}`).openSession({ args: ['log'] });
    const reader = session.stdout.getReader();
    expect(DECODER.decode((await reader.read()).value)).toBe('PART');
    const waiting = reader.read();

    session.terminate();

    expect((await waiting).done).toBe(true);
    expect((await session.finished).terminated).toBe(true);
  });

  it('keeps the errors of the calls that read the output themselves', async () => {
    const slow = standIn(`printf PART; ${NEVER}`);
    for (const method of ['execute', 'executeStream']) {
      const call = slow[method]({ args: ['log'], timeout: DEADLINE_MS });
      const error = await rejectionOf(method === 'execute' ? call : call.then(loopText));
      expect(error.message).toMatch(/^Git command timed out/u);
    }

    const changed = await rejectionOf(slow.changedFiles({ base: blob, head: blob, timeout: DEADLINE_MS }));
    expect(changed).toMatchObject({ message: 'git diff-tree timed out', details: { code: 'COMMAND_TIMED_OUT', timedOut: true } });

    const objects = await standIn(NEVER).openCatFileSession({ timeout: DEADLINE_MS });
    expect(await rejectionOf(objects.info(blob))).toMatchObject(TIMED_OUT);
  });
});
