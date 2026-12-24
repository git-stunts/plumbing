// Medium: real Node streams standing in for a child's output pipe, no
// subprocess. No assertion reads a clock.
// Oracle: git-stunts/plumbing#35. A reader that detaches while the view is
// full must not leave the pipe paused: the child would stall on a full pipe.
// The rest of its output goes to the bounded buffer for a later reader.
import { PassThrough } from 'node:stream';
import StoppableNodeStream from '../src/infrastructure/adapters/node/StoppableNodeStream.js';
import UnreadOutputLimitError from '../src/domain/errors/UnreadOutputLimitError.js';

const CHUNK = 4096;
const CHUNKS = 64;
const TOTAL = CHUNK * CHUNKS;

/** Lets every pending callback and stream event run; never waits on a duration. */
async function settle() {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A source with all its output written and ended, and a view a reader is attached to without reading. */
async function stalledView({ maxUnreadBytes = 1024 * 1024, event = 'readable' } = {}) {
  const source = new PassThrough();
  const view = new StoppableNodeStream(source, { maxUnreadBytes });
  const reader = () => {};
  view.stream.on(event, reader);
  if (event === 'data') {
    view.stream.pause();
  }
  for (let i = 0; i < CHUNKS; i += 1) {
    source.write(Buffer.alloc(CHUNK, i));
  }
  source.end();
  await settle();
  // The reader set the pace and is not reading, so the pipe is held.
  expect(source.isPaused()).toBe(true);
  return { source, view, reader };
}

describe('a Node output view whose reader detaches', () => {
  it('resumes the pipe when the last readable listener is removed mid-read', async () => {
    const { source, view, reader } = await stalledView();

    view.stream.off('readable', reader);
    await settle();

    expect(source.readableEnded).toBe(true);
    expect(view.stream.destroyed).toBe(false);
  });

  it('resumes the pipe when a paused data reader detaches', async () => {
    const { source, view, reader } = await stalledView({ event: 'data' });

    view.stream.off('data', reader);
    await settle();

    expect(source.readableEnded).toBe(true);
    expect(view.stream.destroyed).toBe(false);
  });

  it('resumes the pipe when a once() readable listener is removed before it fires again', async () => {
    const source = new PassThrough();
    const view = new StoppableNodeStream(source);
    const reader = () => {};
    view.stream.once('readable', reader);
    // A second listener keeps the view in paused mode after once() fires.
    const other = () => {};
    view.stream.on('readable', other);
    for (let i = 0; i < CHUNKS; i += 1) {
      source.write(Buffer.alloc(CHUNK, i));
    }
    source.end();
    await settle();
    expect(source.isPaused()).toBe(true);

    view.stream.off('readable', other);
    await settle();

    expect(source.readableEnded).toBe(true);
    expect(view.stream.destroyed).toBe(false);
  });

  it('hands every byte to a new reader that attaches after the first detached', async () => {
    const { source, view, reader } = await stalledView();

    view.stream.off('readable', reader);
    await settle();
    expect(source.readableEnded).toBe(true);
    const received = [];
    for await (const chunk of view.stream) {
      received.push(chunk);
    }

    // Every chunk once, in order: chunk i is filled with the byte i.
    const bytes = Buffer.concat(received);
    expect(bytes.length).toBe(TOTAL);
    for (let i = 0; i < CHUNKS; i += 1) {
      expect(bytes[i * CHUNK]).toBe(i);
      expect(bytes[(i + 1) * CHUNK - 1]).toBe(i);
    }
    await view.drained;
  });

  it('fails the view with UnreadOutputLimitError and drains the pipe when the unread output passes the bound', async () => {
    const { source, view, reader } = await stalledView({ maxUnreadBytes: 64 * 1024 });

    view.stream.off('readable', reader);
    await settle();

    expect(source.readableEnded).toBe(true);
    expect(view.stream.destroyed).toBe(true);
    expect(view.stream.errored).toBeInstanceOf(UnreadOutputLimitError);
    await view.drained;
  });

  it('keeps its own error listener when a reader removes every listener, so passing the bound is not an uncaught error', async () => {
    const uncaught = [];
    const onUncaught = (error) => uncaught.push(error);
    process.on('uncaughtException', onUncaught);
    try {
      const { source, view } = await stalledView({ maxUnreadBytes: 64 * 1024 });

      view.stream.removeAllListeners();
      await settle();

      expect(uncaught.map((error) => error.name)).toEqual([]);
      expect(source.readableEnded).toBe(true);
      expect(view.stream.errored).toBeInstanceOf(UnreadOutputLimitError);
      await expect(iterateAll(view.stream)).rejects.toBeInstanceOf(UnreadOutputLimitError);
      await view.drained;
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});

/** Reads a stream to its end with a data listener. */
function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.once('end', () => resolve(Buffer.concat(chunks)));
    stream.once('error', reject);
  });
}

/** Reads a stream to its end with its async iterator, which also reports an error raised earlier. */
async function iterateAll(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Expects bytes to hold chunks `from` to `to` (exclusive), each once and in order. */
function expectChunks(bytes, from, to) {
  expect(bytes.length).toBe((to - from) * CHUNK);
  for (let i = from; i < to; i += 1) {
    const at = (i - from) * CHUNK;
    expect(bytes[at]).toBe(i);
    expect(bytes[at + CHUNK - 1]).toBe(i);
  }
}

describe('a flowing Node output view whose reader detaches', () => {
  const HALF = CHUNKS / 2;

  /** A view read in flowing mode until half the output has passed, then detached. */
  async function detachedHalfway({ maxUnreadBytes = 1024 * 1024 } = {}) {
    const source = new PassThrough();
    const view = new StoppableNodeStream(source, { maxUnreadBytes });
    const first = [];
    const reader = (chunk) => first.push(chunk);
    view.stream.on('data', reader);
    for (let i = 0; i < HALF; i += 1) {
      source.write(Buffer.alloc(CHUNK, i));
    }
    await settle();
    expectChunks(Buffer.concat(first), 0, HALF);

    view.stream.off('data', reader);
    for (let i = HALF; i < CHUNKS; i += 1) {
      source.write(Buffer.alloc(CHUNK, i));
    }
    source.end();
    await settle();
    return { source, view, first };
  }

  it('keeps the rest of the output for a later reader, every byte once and in order', async () => {
    const { source, view, first } = await detachedHalfway();

    expect(source.readableEnded).toBe(true);
    // Nothing has been read since the reader detached, so the view cannot have ended.
    expect(view.stream.readableEnded).toBe(false);
    const rest = await readAll(view.stream);

    expectChunks(rest, HALF, CHUNKS);
    expect(Buffer.concat(first).length + rest.length).toBe(TOTAL);
    await view.drained;
  });

  it('fails with UnreadOutputLimitError when the rest passes the bound, and drains the pipe', async () => {
    const { source, view } = await detachedHalfway({ maxUnreadBytes: 64 * 1024 });

    expect(source.readableEnded).toBe(true);
    expect(view.stream.errored).toBeInstanceOf(UnreadOutputLimitError);
    await expect(iterateAll(view.stream)).rejects.toBeInstanceOf(UnreadOutputLimitError);
    await view.drained;
  });

  // Oracle: git-stunts/plumbing#48. A prepended data reader resumes a view
  // paused for nobody, as on('data') does; anything else Node leaves alone.
  it('hands the rest of the output to a reader added with prependListener, every byte once and in order', async () => {
    const { view, first } = await detachedHalfway();
    const rest = [];

    const returned = view.stream.prependListener('data', (chunk) => rest.push(chunk));
    await settle();

    expect(returned).toBe(view.stream);
    expectChunks(Buffer.concat(rest), HALF, CHUNKS);
    expect(Buffer.concat(first).length + Buffer.concat(rest).length).toBe(TOTAL);
    expect(view.stream.readableEnded).toBe(true);
    await view.drained;
  });

  it('hands the next chunk to a prependOnceListener reader and the remaining bytes to the reader after it', async () => {
    const { view } = await detachedHalfway();
    const once = [];

    const returned = view.stream.prependOnceListener('data', (chunk) => once.push(chunk));
    await settle();

    expect(returned).toBe(view.stream);
    expectChunks(Buffer.concat(once), HALF, HALF + 1);
    // The once reader left, so the view waits for the next reader.
    expect(view.stream.readableEnded).toBe(false);
    const rest = await readAll(view.stream);
    expectChunks(rest, HALF + 1, CHUNKS);
    await view.drained;
  });

  it('stays paused when a listener for another event is prepended, and still resumes for the next data reader', async () => {
    const { view } = await detachedHalfway();
    const ended = [];

    view.stream.prependListener('end', () => ended.push(true));
    await settle();

    expect(view.stream.readableFlowing).toBe(false);
    expect(view.stream.readableEnded).toBe(false);
    expect(ended).toEqual([]);
    const rest = await readAll(view.stream);
    expectChunks(rest, HALF, CHUNKS);
    expect(ended).toEqual([true]);
    await view.drained;
  });

  it('resumes only once: a view paused by its caller after a prepended reader resumed it stays paused when another data reader joins', async () => {
    const { view } = await detachedHalfway();
    const got = [];

    view.stream.prependListener('data', (chunk) => got.push(chunk));
    // The resume is scheduled, not yet run, so the caller's pause, made outside any listener, wins.
    view.stream.pause();
    view.stream.on('data', (chunk) => got.push(chunk));
    await settle();

    expect(view.stream.readableFlowing).toBe(false);
    expect(got).toEqual([]);
    view.stream.destroy();
    await view.drained;
  });
});

describe('a Node output view that is being read', () => {
  it('runs a data listener added with prependListener before the readers already attached', async () => {
    const source = new PassThrough();
    const view = new StoppableNodeStream(source);
    const order = [];

    view.stream.on('data', (chunk) => order.push(`first ${chunk[0]}`));
    view.stream.prependListener('data', (chunk) => order.push(`prepended ${chunk[0]}`));
    source.write(Buffer.alloc(CHUNK, 0));
    source.write(Buffer.alloc(CHUNK, 1));
    await settle();

    expect(order).toEqual(['prepended 0', 'first 0', 'prepended 1', 'first 1']);
    view.stream.destroy();
    await view.drained;
  });
});

describe('a Node output view that was not paused for nobody', () => {
  it('does not start flowing when a data listener is prepended before anyone has read it, matching Node', async () => {
    const source = new PassThrough();
    const view = new StoppableNodeStream(source);
    const got = [];

    view.stream.prependListener('data', (chunk) => got.push(chunk));
    for (let i = 0; i < 4; i += 1) {
      source.write(Buffer.alloc(CHUNK, i));
    }
    await settle();

    expect(view.stream.readableFlowing).toBe(null);
    expect(got).toEqual([]);
    view.stream.destroy();
    await view.drained;
  });

  it('stays paused when a data listener is prepended to a view its reader paused', async () => {
    const { view } = await stalledView({ event: 'data' });
    const got = [];

    view.stream.prependListener('data', (chunk) => got.push(chunk));
    await settle();

    expect(view.stream.readableFlowing).toBe(false);
    expect(got).toEqual([]);
    view.stream.destroy();
    await view.drained;
  });
});

describe("a Node output view keeps plumbing's own listeners", () => {
  it("keeps the pending drain when a reader that is still reading removes every 'drain' listener", async () => {
    const { source, view } = await stalledView();

    view.stream.removeAllListeners('drain');
    const got = [];
    while (!view.stream.readableEnded) {
      let read = 0;
      let chunk;
      while ((chunk = view.stream.read()) !== null) {
        got.push(chunk);
        read += 1;
      }
      if (read === 0 && source.isPaused()) {
        // Nothing to read and the pipe is held paused: it has stalled.
        break;
      }
      await settle();
    }

    expect(source.readableEnded).toBe(true);
    expectChunks(Buffer.concat(got), 0, CHUNKS);
  });

  it("releases the pipe when the reader destroys the view after removing every 'close' listener", async () => {
    const source = new PassThrough();
    const view = new StoppableNodeStream(source);

    view.stream.removeAllListeners('close');
    view.stream.destroy();
    await settle();

    expect(source.destroyed).toBe(true);
  });
});
