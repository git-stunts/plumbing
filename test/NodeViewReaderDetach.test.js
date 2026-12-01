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
});
