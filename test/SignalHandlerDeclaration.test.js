// Medium: the live-resource registry over a stand-in process, so no real
// signal is sent. No assertion reads a clock.
// Oracle: git-stunts/plumbing#35. An application can declare that it handles a
// signal itself; plumbing then treats it as it treats a listener it can see.
import { EventEmitter } from 'node:events';
import * as plumbing from '../index.js';
import LiveResourceRegistry from '../src/infrastructure/LiveResourceRegistry.js';
import ProcessSignalHost from '../src/infrastructure/ProcessSignalHost.js';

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
  return { release: () => {} };
}

describe('declareSignalHandler', () => {
  it('stops plumbing raising a signal again on Node and Bun, as a listener would, until withdrawn', () => {
    const proc = standInProcess();
    const registry = new LiveResourceRegistry(new ProcessSignalHost(proc));
    registry.add(resource());
    const withdraw = plumbing.declareSignalHandler('SIGTERM');
    try {
      proc.emit('SIGTERM');
      expect(proc.raised).toEqual([]);
    } finally {
      withdraw();
    }

    proc.emit('SIGTERM');

    expect(proc.raised).toEqual([[4242, 'SIGTERM']]);
  });

  it('applies only to the signal declared', () => {
    const proc = standInProcess();
    const registry = new LiveResourceRegistry(new ProcessSignalHost(proc));
    registry.add(resource());
    const withdraw = plumbing.declareSignalHandler('SIGINT');
    try {
      proc.emit('SIGHUP');
    } finally {
      withdraw();
    }

    expect(proc.raised).toEqual([[4242, 'SIGHUP']]);
  });

  it('withdraws harmlessly twice, and one withdrawal leaves another declaration in force', () => {
    const proc = standInProcess();
    const registry = new LiveResourceRegistry(new ProcessSignalHost(proc));
    registry.add(resource());
    const first = plumbing.declareSignalHandler('SIGINT');
    const second = plumbing.declareSignalHandler('SIGINT');
    first();
    first();
    try {
      proc.emit('SIGINT');
      expect(proc.raised).toEqual([]);
    } finally {
      second();
    }
    second();

    proc.emit('SIGINT');

    expect(proc.raised).toEqual([[4242, 'SIGINT']]);
  });

  it('rejects any signal but SIGINT, SIGTERM and SIGHUP with InvalidArgumentError', () => {
    for (const signal of ['SIGUSR1', 'INT', 'sigint', '', undefined, 2]) {
      expect(() => plumbing.declareSignalHandler(signal)).toThrow(plumbing.InvalidArgumentError);
    }
  });

  it('does not count another copy of plumbing as the application on Node and Bun', () => {
    const proc = standInProcess();
    const otherCopy = () => {};
    otherCopy[Symbol.for('@git-stunts/plumbing/signal-listener')] = true;
    proc.on('SIGTERM', otherCopy);
    const registry = new LiveResourceRegistry(new ProcessSignalHost(proc));
    registry.add(resource());

    proc.emit('SIGTERM');

    expect(proc.raised).toEqual([[4242, 'SIGTERM']]);
  });
});
