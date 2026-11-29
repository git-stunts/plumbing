import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import NodeShellRunner from '../src/infrastructure/adapters/node/NodeShellRunner.js';

// Medium: real Node streams and timers, a controlled child at the process
// boundary, no subprocess. No assertion reads a clock.
// Oracle: git-stunts/plumbing#30 review. Once the leader has been killed and
// reaped, its pid, and so the group id, can belong to an unrelated group;
// plumbing must never signal that id again.
//
// The pid is above Linux's largest pid_max (2^22), so even a stray real signal
// could reach nothing.
const UNUSED_PID = 4194305;

class ControlledChild extends EventEmitter {
  constructor() {
    super();
    this.pid = UNUSED_PID;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new Writable({
      write(_bytes, _encoding, done) {
        done();
      },
    });
    this.leaderSignals = [];
  }

  kill(signal) {
    this.leaderSignals.push(signal);
    return true;
  }

  die(signal) {
    this.emit('exit', null, signal);
  }
}

/** Waits on the condition, never on a duration. */
async function until(condition) {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe('Node process-group signals', () => {
  it('does not signal the group id again when terminated after a deadline killed the group', async () => {
    const child = new ControlledChild();
    const signals = [];
    const runner = new NodeShellRunner({
      spawnProcess: () => child,
      signalProcess: (pid, signal) => signals.push([pid, signal]),
    });
    const session = await runner.open({ command: 'git', args: [], timeout: 1, maxStderrBytes: 1024 });
    await until(() => signals.length > 0);
    child.die('SIGKILL');
    const completion = await session.finished;

    session.terminate();

    expect(completion.timedOut).toBe(true);
    expect(signals).toEqual([[-UNUSED_PID, 'SIGKILL']]);
    expect(child.leaderSignals).toEqual([]);
  });
});
