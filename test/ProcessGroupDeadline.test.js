import fs from 'node:fs';
import ShellRunner from '../ShellRunner.js';

// Medium: real child processes on one machine, no network.
// Oracle: git-stunts/plumbing#29. A deadline stops the child and everything it
// started, and it bounds the reading of both pipes, not only process exit.
//
// Every stand-in here never answers on its own (`sleep 100000`), so a deadline
// that fails to stop it hangs the test instead of passing it. No assertion
// reads a clock: the outcomes are the reported reason and the processes being
// gone afterwards.
const DEADLINE_MS = 1000;
const NOT_THE_SUBJECT_MS = 60_000;
const NEVER = 'sleep 100000';
const DECODER = new TextDecoder();

/** Reads a Node or Web stream of output to its end as text. */
async function readText(stream) {
  let text = '';
  for await (const chunk of stream) {
    text += typeof chunk === 'string' ? chunk : DECODER.decode(chunk, { stream: true });
  }
  return text + DECODER.decode();
}

/** The process ids a stand-in printed, one per line. */
function pidsIn(text) {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(Number);
}

/**
 * Whether a process has exited. On Linux an exited process that nobody has
 * reaped yet is a zombie (state `Z`): it has exited and holds no pipe. An
 * orphan is reparented to the container's PID 1, which may never reap it.
 */
function hasExited(pid) {
  if (fs.existsSync('/proc/self/stat')) {
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      return true;
    }
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Waits on the condition, never on a duration: a process that survives hangs the test. */
async function untilExited(pid) {
  while (!hasExited(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function runStandIn(script, timeout = DEADLINE_MS) {
  const result = await ShellRunner.run({ command: 'sh', args: ['-c', script], timeout });
  const stdout = await readText(result.stdoutStream);
  return { stdout, completion: await result.exitPromise };
}

async function openStandIn(script, timeout = DEADLINE_MS) {
  const session = await ShellRunner.open({ command: 'sh', args: ['-c', script], timeout });
  const stdout = await readText(session);
  return { stdout, completion: await session.finished };
}

describe('a deadline stops the whole process group', () => {
  it('stops a command that never answers', async () => {
    const { stdout, completion } = await runStandIn(`echo $$; exec ${NEVER}`);
    const [leader] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    expect(completion.code).not.toBe(0);
    await untilExited(leader);
    expect(hasExited(leader)).toBe(true);
  });

  it('stops a grandchild that holds stdout open', async () => {
    const { stdout, completion } = await runStandIn(`${NEVER} & echo $!; echo $$; wait`);
    const [grandchild, leader] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    await untilExited(grandchild);
    await untilExited(leader);
    expect(hasExited(grandchild)).toBe(true);
    expect(hasExited(leader)).toBe(true);
  });

  it('stops a grandchild that outlives a child that exits at once', async () => {
    const { stdout, completion } = await runStandIn(`${NEVER} & echo $!`);
    const [grandchild] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    expect(completion.code).not.toBe(0);
    await untilExited(grandchild);
    expect(hasExited(grandchild)).toBe(true);
  });

  it('stops a grandchild that holds only stderr open', async () => {
    const { stdout, completion } = await runStandIn(`${NEVER} >/dev/null & echo $!`);
    const [grandchild] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    await untilExited(grandchild);
    expect(hasExited(grandchild)).toBe(true);
  });

  it('returns at the deadline when a helper that left the group holds the pipe', async () => {
    // `setsid` puts the helper beyond the group signal, so only the bounded
    // reading of the pipes can return the call. The test stops it afterwards.
    const { stdout, completion } = await runStandIn(`setsid ${NEVER} & echo $!; wait`);
    const [escaped] = pidsIn(stdout);
    try {
      expect(completion.timedOut).toBe(true);
    } finally {
      process.kill(escaped, 'SIGKILL');
    }
  });

  it('stops a session and the grandchild holding its stdout', async () => {
    const { stdout, completion } = await openStandIn(`${NEVER} & echo $!; echo $$; wait`);
    const [grandchild, leader] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    await untilExited(grandchild);
    await untilExited(leader);
    expect(hasExited(grandchild)).toBe(true);
    expect(hasExited(leader)).toBe(true);
  });

  it('reports a command killed by a signal of its own as that signal, not a deadline', async () => {
    const { completion } = await runStandIn('kill -KILL $$', NOT_THE_SUBJECT_MS);

    expect(completion).toMatchObject({ timedOut: false, signal: 'SIGKILL' });
    expect(completion.code).not.toBe(0);
  });

  it('reports a session killed by a signal of its own as that signal, not a deadline', async () => {
    const { completion } = await openStandIn('kill -KILL $$', NOT_THE_SUBJECT_MS);

    expect(completion).toMatchObject({ timedOut: false, signal: 'SIGKILL' });
    expect(completion.code).not.toBe(0);
  });
});
