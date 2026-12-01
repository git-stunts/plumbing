// The live-resource registry's signal handling (git-stunts/plumbing#29, CodeRabbit's second
// review of #30), over a stand-in process, so no real signal is sent.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import LiveResourceRegistry from '../src/infrastructure/LiveResourceRegistry.js';
import ProcessSignalHost from '../src/infrastructure/ProcessSignalHost.js';
import StoppableNodeStream from '../src/infrastructure/adapters/node/StoppableNodeStream.js';
import StoppableWebStream from '../src/infrastructure/StoppableWebStream.js';

function standInProcess() {
  const proc = new EventEmitter();
  proc.pid = 4242;
  proc.raised = [];
  proc.kill = (pid, signal) => {
    proc.raised.push([pid, signal]);
  };
  return proc;
}

function resource() {
  const got = [];
  return { got, release: (reason) => got.push(reason) };
}

describe('LiveResourceRegistry', () => {
  it('raises the signal again when nobody else listens, and stops tracking', () => {
    const proc = standInProcess();
    const registry = new LiveResourceRegistry(new ProcessSignalHost(proc));
    const r = resource();
    registry.add(r);
    proc.emit('SIGTERM');
    expect(r.got).toEqual(['SIGTERM']);
    expect(proc.raised).toEqual([[4242, 'SIGTERM']]);
    expect(registry.size).toBe(0);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });

  it('does not raise a signal the application handles with once(), even one added before plumbing', () => {
    const proc = standInProcess();
    let handled = 0;
    proc.once('SIGTERM', () => {
      handled += 1;
    });
    const registry = new LiveResourceRegistry(new ProcessSignalHost(proc));
    registry.add(resource());
    proc.emit('SIGTERM');
    expect(handled).toBe(1);
    expect(proc.raised).toEqual([]);
  });

  it('keeps a group that survives a forwarded signal, so a later signal still reaches it', () => {
    const proc = standInProcess();
    proc.on('SIGINT', () => {});
    proc.on('SIGTERM', () => {});
    const registry = new LiveResourceRegistry(new ProcessSignalHost(proc));
    const r = resource();
    registry.add(r);
    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    expect(r.got).toEqual(['SIGINT', 'SIGTERM']);
    expect(registry.size).toBe(1);
    expect(proc.raised).toEqual([]);
  });
});

describe('output views', () => {
  it('a Node view settles drained when its source ends without emitting close', async () => {
    const source = new PassThrough({ emitClose: false });
    const view = new StoppableNodeStream(source);
    source.end('x');
    for await (const chunk of view.stream) {
      void chunk;
    }
    await view.drained;
  });

  it('a web view whose reader lets go while it is full drains the rest of the pipe', async () => {
    let produced = 0;
    const total = 200;
    const source = new ReadableStream({
      pull(controller) {
        if (produced >= total) {
          controller.close();
          return;
        }
        produced += 1;
        controller.enqueue(new Uint8Array(4096));
      },
    });
    const view = new StoppableWebStream(source);
    const reader = view.stream.getReader();
    await new Promise((resolve) => setImmediate(resolve));
    reader.releaseLock();
    await view.drained;
    expect(produced).toBe(total);
  });
});
