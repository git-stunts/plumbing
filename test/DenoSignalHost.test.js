// Medium: the live-resource registry over a stand-in Deno namespace, so no
// real signal is sent and no process exits. No assertion reads a clock.
// Oracle: git-stunts/plumbing#35. Plumbing must not re-raise a signal the
// application handles itself, and must never exit an application that handles
// it when Deno refuses the self-signal (a scoped --allow-run).
import LiveResourceRegistry from '../src/infrastructure/LiveResourceRegistry.js';
import DenoSignalHost, { trackSignalListeners } from '../src/infrastructure/adapters/deno/DenoSignalHost.js';
import * as plumbing from '../index.js';

/**
 * Mirrors Deno's signal listeners: a Set per signal, called synchronously in
 * the order they were added, skipping any removed during the call.
 */
function standInDeno({ killPermitted = false, exitEnds = false } = {}) {
  const listeners = new Map();
  const pending = [];
  const deno = {
    pid: 4242,
    raised: [],
    exited: [],
    /** With exitEnds, set by exit(): as in Deno, nothing runs after it. */
    ended: false,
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
      if (deno.ended) {
        return;
      }
      deno.exited.push(code);
      if (exitEnds) {
        deno.ended = true;
      }
    },
    /** Work deferred until the current delivery is over. */
    afterDelivery(fn) {
      pending.push(fn);
    },
    deliver(signal) {
      for (const listener of listeners.get(signal) ?? []) {
        if (deno.ended) {
          return;
        }
        listener();
      }
      // Then the microtasks of the delivery's turn.
      for (const fn of pending.splice(0)) {
        if (deno.ended) {
          return;
        }
        fn();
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

/** Host options that defer work to the end of a stand-in delivery. */
function standInTurn(deno) {
  return { afterDelivery: (fn) => deno.afterDelivery(fn) };
}

function registryOver(deno) {
  return new LiveResourceRegistry(new DenoSignalHost(deno, new EventTarget(), standInTurn(deno)));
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

  it('exits with the signal status when the application removed its listener and the self-signal is refused', async () => {
    const deno = standInDeno();
    const registry = registryOver(deno);
    const onSigint = () => {};
    deno.addSignalListener('SIGINT', onSigint);
    deno.removeSignalListener('SIGINT', onSigint);
    registry.add(resource());
    // Deno delivers a signal after the microtasks of the removal's turn have
    // run, except in a narrow window where several async operations complete
    // in one batch; this test models the usual case.
    await Promise.resolve();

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

  it('lets every copy of plumbing pass a signal on before one of them exits the process for it', async () => {
    // Automated review of git-stunts/plumbing#36, round 4, C5: the first copy
    // exited at once, so the second never passed SIGINT on, and its command
    // got only the SIGTERM of unload.
    const deno = standInDeno({ exitEnds: true });
    const first = registryOver(deno);
    const second = registryOver(deno);
    const firstCommand = resource();
    const secondCommand = resource();
    first.add(firstCommand);
    second.add(secondCommand);

    deno.deliver('SIGINT');
    await Promise.resolve();

    expect(firstCommand.got).toEqual(['SIGINT']);
    expect(secondCommand.got).toEqual(['SIGINT']);
    expect(deno.exited).toEqual([130]);
  });
});

/** The key every copy of plumbing marks its own signal listeners with. */
const PLUMBING_LISTENER = Symbol.for('@git-stunts/plumbing/signal-listener');

describe('Deno signal tracking, hardened', () => {
  it('does not throw on a frozen Deno namespace, and treats it as one it cannot see', () => {
    const deno = Object.freeze(standInDeno());
    let registry;
    expect(() => {
      registry = registryOver(deno);
    }).not.toThrow();
    deno.addSignalListener('SIGINT', () => {});
    registry.add(resource());

    deno.deliver('SIGINT');

    expect(deno.exited).toEqual([130]);
  });

  it('does not throw on a Deno namespace whose signal functions are read-only, and leaves them as they were', () => {
    const deno = standInDeno();
    const add = deno.addSignalListener;
    const remove = deno.removeSignalListener;
    Object.defineProperty(deno, 'removeSignalListener', { value: remove, writable: false });

    expect(() => trackSignalListeners(deno)).not.toThrow();
    expect(deno.addSignalListener).toBe(add);
    expect(deno.removeSignalListener).toBe(remove);
  });

  it('keeps trackers of different versions apart, each seeing the application through the other', async () => {
    const deno = standInDeno();
    const older = trackSignalListeners(deno, { version: 1 });
    const newer = trackSignalListeners(deno, { version: 2 });
    expect(newer).not.toBe(older);
    expect(trackSignalListeners(deno, { version: 2 })).toBe(newer);

    const onSigint = () => {};
    deno.addSignalListener('SIGINT', onSigint);
    expect(older.handles('SIGINT')).toBe(true);
    expect(newer.handles('SIGINT')).toBe(true);

    deno.removeSignalListener('SIGINT', onSigint);
    // A removal counts until the next microtask checkpoint; a later signal usually comes after it.
    await Promise.resolve();
    expect(older.handles('SIGINT')).toBe(false);
    expect(newer.handles('SIGINT')).toBe(false);
  });

  it('does not count another copy of plumbing, whose listener went through the wrapped function, as the application', () => {
    const deno = standInDeno();
    const registry = registryOver(deno);
    const otherCopy = () => {};
    otherCopy[PLUMBING_LISTENER] = true;
    deno.addSignalListener('SIGINT', otherCopy);
    registry.add(resource());

    deno.deliver('SIGINT');

    expect(deno.exited).toEqual([130]);
  });

  it('never exits when something replaced the wrapped function, since it can no longer see new listeners', () => {
    const deno = standInDeno();
    const raw = deno.addSignalListener;
    const registry = registryOver(deno);
    // Another library puts back a function that bypasses plumbing.
    deno.addSignalListener = (signal, listener) => raw.call(deno, signal, listener);
    let handled = 0;
    deno.addSignalListener('SIGINT', () => {
      handled += 1;
    });
    registry.add(resource());

    deno.deliver('SIGINT');

    expect(handled).toBe(1);
    expect(deno.exited).toEqual([]);
  });

  it('keeps tracking a command that survives a signal it did not end the process for, when the wrapper was replaced', async () => {
    // Automated review of git-stunts/plumbing#36, C2: the registry dropped its
    // resources and hooks before the refused self-signal left the process running.
    const deno = standInDeno();
    const raw = deno.addSignalListener;
    const scope = new EventTarget();
    const registry = new LiveResourceRegistry(new DenoSignalHost(deno, scope, standInTurn(deno)));
    deno.addSignalListener = (signal, listener) => raw.call(deno, signal, listener);
    const command = resource();
    registry.add(command);

    deno.deliver('SIGINT');
    expect(registry.size).toBe(1);
    // Later signals arrive in later turns.
    await Promise.resolve();
    deno.deliver('SIGTERM');
    await Promise.resolve();
    scope.dispatchEvent(new Event('unload'));

    expect(deno.exited).toEqual([]);
    expect(command.got).toEqual(['SIGINT', 'SIGTERM', 'exit']);
  });

  it('still stops a surviving command when an application listener exits the process in the same delivery', () => {
    // Automated review of git-stunts/plumbing#36, round 2, C3: the unload hook
    // was restored only after the delivery, so a Deno.exit() from a later
    // listener in it fired unload with nothing of plumbing's listening.
    const deno = standInDeno();
    const raw = deno.addSignalListener;
    const scope = new EventTarget();
    const registry = new LiveResourceRegistry(new DenoSignalHost(deno, scope, standInTurn(deno)));
    deno.addSignalListener = (signal, listener) => raw.call(deno, signal, listener);
    const command = resource();
    registry.add(command);
    // Added after plumbing's listener, through the replacement; it stands in
    // for Deno.exit(0), which fires unload.
    deno.addSignalListener('SIGINT', () => scope.dispatchEvent(new Event('unload')));

    deno.deliver('SIGINT');

    expect(deno.exited).toEqual([]);
    expect(command.got).toEqual(['SIGINT', 'exit']);
  });

  it('forwards a signal once per delivery when it keeps tracking a command after a refused self-signal', async () => {
    const deno = standInDeno();
    const raw = deno.addSignalListener;
    const registry = registryOver(deno);
    deno.addSignalListener = (signal, listener) => raw.call(deno, signal, listener);
    const command = resource();
    registry.add(command);

    deno.deliver('SIGINT');
    await Promise.resolve();

    expect(command.got).toEqual(['SIGINT']);
    expect(deno.listenerCount('SIGINT')).toBe(1);
  });

  it('forwards a signal once per delivery when a later listener starts a command in the same delivery', async () => {
    // Automated review of git-stunts/plumbing#36, round 3, C4: registering a
    // command reinstalled plumbing's listener at once, and Deno called it again
    // for the same signal.
    const deno = standInDeno();
    const raw = deno.addSignalListener;
    const registry = registryOver(deno);
    deno.addSignalListener = (signal, listener) => raw.call(deno, signal, listener);
    const command = resource();
    registry.add(command);
    const cleanup = resource();
    deno.addSignalListener('SIGINT', () => registry.add(cleanup));

    deno.deliver('SIGINT');
    await Promise.resolve();

    expect(command.got).toEqual(['SIGINT']);
    expect(cleanup.got).toEqual([]);
    expect(registry.size).toBe(2);
    deno.deliver('SIGTERM');
    expect(command.got).toEqual(['SIGINT', 'SIGTERM']);
    expect(cleanup.got).toEqual(['SIGTERM']);
  });

  it('listens for nothing when the surviving command completes before plumbing listens again', async () => {
    const deno = standInDeno();
    const raw = deno.addSignalListener;
    const registry = registryOver(deno);
    deno.addSignalListener = (signal, listener) => raw.call(deno, signal, listener);
    const command = resource();
    const remove = registry.add(command);

    deno.deliver('SIGINT');
    remove();
    await Promise.resolve();

    expect(registry.size).toBe(0);
    expect(deno.listenerCount('SIGINT')).toBe(0);
  });

  it('lets the application remove its listener with a removeSignalListener saved before plumbing loaded', () => {
    const deno = standInDeno();
    const savedRemove = deno.removeSignalListener;
    registryOver(deno);
    let handled = 0;
    const onSigint = () => {
      handled += 1;
    };
    deno.addSignalListener('SIGINT', onSigint);

    savedRemove.call(deno, 'SIGINT', onSigint);
    deno.deliver('SIGINT');

    expect(handled).toBe(0);
  });
});

describe('Deno removal through a saved removeSignalListener', () => {
  // Automated review of git-stunts/plumbing#36, C1: plumbing cannot see this
  // removal, so the documented remedy is to remove through the wrapper too.
  it('ends the process again once the application also removes the listener through Deno.removeSignalListener', async () => {
    const deno = standInDeno();
    const savedRemove = deno.removeSignalListener;
    const registry = registryOver(deno);
    const onSigint = () => {};
    deno.addSignalListener('SIGINT', onSigint);
    savedRemove.call(deno, 'SIGINT', onSigint);

    deno.removeSignalListener('SIGINT', onSigint);
    await Promise.resolve();
    registry.add(resource());
    deno.deliver('SIGINT');

    expect(deno.exited).toEqual([130]);
  });
});

describe('declareSignalHandler on Deno', () => {
  it('keeps an application whose listener plumbing cannot see from being exited, until withdrawn', () => {
    const deno = standInDeno();
    // Added before plumbing loaded, so plumbing never sees it.
    deno.addSignalListener('SIGINT', () => {});
    const registry = registryOver(deno);
    const withdraw = plumbing.declareSignalHandler('SIGINT');
    try {
      registry.add(resource());
      deno.deliver('SIGINT');
      expect(deno.exited).toEqual([]);
    } finally {
      withdraw();
    }

    deno.deliver('SIGINT');

    expect(deno.exited).toEqual([130]);
  });
});

describe('Deno signal tracking leaves nothing registered', () => {
  it('leaves no listener of its own after the application removes its listener with a removeSignalListener saved before plumbing loaded', () => {
    const deno = standInDeno();
    const savedRemove = deno.removeSignalListener;
    trackSignalListeners(deno);
    const onSigint = () => {};
    deno.addSignalListener('SIGINT', onSigint);

    savedRemove.call(deno, 'SIGINT', onSigint);

    expect(deno.listenerCount('SIGINT')).toBe(0);
  });

  it('still counts a listener that removes itself as it runs when it was added after plumbing began listening', () => {
    const deno = standInDeno();
    const registry = registryOver(deno);
    registry.add(resource());
    let handled = 0;
    const onSigint = () => {
      handled += 1;
      deno.removeSignalListener('SIGINT', onSigint);
    };
    deno.addSignalListener('SIGINT', onSigint);

    deno.deliver('SIGINT');

    expect(handled).toBe(1);
    expect(deno.exited).toEqual([]);
  });
});

describe('Deno signal tracking across plumbing versions', () => {
  // A tracker of another version stands in for an older copy of plumbing
  // loaded first; the registry over the same namespace is the newer copy.
  const OLDER = 0;

  it("does not count the newer copy's listener, added through the older copy's wrapper, as the application's", () => {
    const deno = standInDeno();
    const older = trackSignalListeners(deno, { version: OLDER });
    const registry = registryOver(deno);

    registry.add(resource());

    expect(older.handles('SIGINT')).toBe(false);
  });

  it('does not make the older copy think its wrapper was replaced', () => {
    const deno = standInDeno();
    const older = trackSignalListeners(deno, { version: OLDER });

    registryOver(deno);

    expect(older.sees()).toBe(true);
  });
});
