// Medium: the live-resource registry over a stand-in Deno namespace, so no
// real signal is sent and no process exits. No assertion reads a clock.
// Oracle: git-stunts/plumbing#35. Plumbing must not re-raise a signal the
// application handles itself, and must never exit an application that handles
// it when Deno refuses the self-signal (a scoped --allow-run).
import LiveResourceRegistry from '../src/infrastructure/LiveResourceRegistry.js';
import DenoSignalHost from '../src/infrastructure/adapters/deno/DenoSignalHost.js';

/**
 * Mirrors Deno's signal listeners: a Set per signal, called synchronously in
 * the order they were added, skipping any removed during the call.
 */
function standInDeno({ killPermitted = false } = {}) {
  const listeners = new Map();
  const deno = {
    pid: 4242,
    raised: [],
    exited: [],
    addSignalListener(signal, listener) {
      if (!listeners.has(signal)) {
        listeners.set(signal, new Set());
      }
      listeners.get(signal).add(listener);
    },
    removeSignalListener(signal, listener) {
      listeners.get(signal)?.delete(listener);
    },
    kill(pid, signal) {
      if (!killPermitted) {
        throw new Error('NotCapable: Requires run access');
      }
      deno.raised.push([pid, signal]);
    },
    exit(code) {
      deno.exited.push(code);
    },
    deliver(signal) {
      for (const listener of listeners.get(signal) ?? []) {
        listener();
      }
    },
    listenerCount(signal) {
      return listeners.get(signal)?.size ?? 0;
    },
  };
  return deno;
}

function resource() {
  const got = [];
  return { got, release: (reason) => got.push(reason) };
}

function registryOver(deno) {
  return new LiveResourceRegistry(new DenoSignalHost(deno, new EventTarget()));
}

describe('Deno signal ownership', () => {
  it('does not exit an application with its own SIGINT listener when the self-signal is refused', () => {
    const deno = standInDeno();
    const registry = registryOver(deno);
    let handled = 0;
    deno.addSignalListener('SIGINT', () => {
      handled += 1;
    });
    const r = resource();
    registry.add(r);

    deno.deliver('SIGINT');

    expect(r.got).toEqual(['SIGINT']);
    expect(handled).toBe(1);
    expect(deno.exited).toEqual([]);
    expect(deno.raised).toEqual([]);
    expect(registry.size).toBe(1);
  });

  it('does not exit an application whose listener removes itself when called, as once() would', () => {
    const deno = standInDeno();
    const registry = registryOver(deno);
    let handled = 0;
    const onSigint = () => {
      handled += 1;
      deno.removeSignalListener('SIGINT', onSigint);
    };
    deno.addSignalListener('SIGINT', onSigint);
    registry.add(resource());

    deno.deliver('SIGINT');

    expect(handled).toBe(1);
    expect(deno.exited).toEqual([]);
    expect(deno.raised).toEqual([]);
  });

  it('does not exit an application that adds its listener while plumbing already listens', () => {
    const deno = standInDeno();
    const registry = registryOver(deno);
    registry.add(resource());
    let handled = 0;
    deno.addSignalListener('SIGINT', () => {
      handled += 1;
    });

    deno.deliver('SIGINT');

    expect(handled).toBe(1);
    expect(deno.exited).toEqual([]);
    expect(deno.raised).toEqual([]);
  });

  it('exits with the signal status when the application removed its listener and the self-signal is refused', () => {
    const deno = standInDeno();
    const registry = registryOver(deno);
    const onSigint = () => {};
    deno.addSignalListener('SIGINT', onSigint);
    deno.removeSignalListener('SIGINT', onSigint);
    registry.add(resource());

    deno.deliver('SIGINT');

    expect(deno.exited).toEqual([130]);
    expect(registry.size).toBe(0);
    expect(deno.listenerCount('SIGINT')).toBe(0);
  });

  it('raises the signal again when nobody else listens and Deno permits it', () => {
    const deno = standInDeno({ killPermitted: true });
    const registry = registryOver(deno);
    registry.add(resource());

    deno.deliver('SIGTERM');

    expect(deno.raised).toEqual([[4242, 'SIGTERM']]);
    expect(deno.exited).toEqual([]);
  });

  it('does not count its own listeners as the application handling the signal', () => {
    const deno = standInDeno();
    const first = registryOver(deno);
    const second = registryOver(deno);
    first.add(resource());
    second.add(resource());

    deno.deliver('SIGHUP');

    expect(deno.exited).toEqual([129, 129]);
  });
});
