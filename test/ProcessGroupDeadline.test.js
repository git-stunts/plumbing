import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Not a process id: ${pid}`);
  }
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

/** Keep the PIDs printed before the deadline, and check the stream ending separately. */
async function readStandIn(stream, finished) {
  let stdout = '';
  let failure;
  try {
    for await (const chunk of stream) {
      stdout += DECODER.decode(chunk);
    }
  } catch (error) {
    failure = error;
  }
  return { stdout, failure, completion: await finished };
}

async function runStandIn(script, timeout = DEADLINE_MS) {
  const result = await ShellRunner.run({ command: 'sh', args: ['-c', script], timeout });
  return readStandIn(result.stdoutStream, result.exitPromise);
}

async function openStandIn(script, timeout = DEADLINE_MS) {
  const session = await ShellRunner.open({ command: 'sh', args: ['-c', script], timeout });
  return readStandIn(session, session.finished);
}

/** Waits on the condition, never on a duration: a file that never appears hangs the test. */
async function untilExists(file) {
  while (!fs.existsSync(file)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Reads a stream until it has carried `count` complete lines, then lets it go. */
async function readLines(stream, count) {
  let text = '';
  for await (const chunk of stream) {
    text += typeof chunk === 'string' ? chunk : DECODER.decode(chunk, { stream: true });
    if (text.split('\n').length > count) {
      break;
    }
  }
  return text.split('\n').slice(0, count);
}

function scratchDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plumbing-group-'));
}

describe('a deadline stops the whole process group', () => {
  it('stops a command that never answers', async () => {
    const { stdout, completion, failure } = await runStandIn(`echo $$; exec ${NEVER}`);
    expect(failure).toMatchObject({ name: 'GitPlumbingError', details: { timedOut: true } });
    const [leader] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    expect(completion.code).not.toBe(0);
    await untilExited(leader);
    expect(hasExited(leader)).toBe(true);
  });

  it('stops a grandchild that holds stdout open', async () => {
    const { stdout, completion, failure } = await runStandIn(`${NEVER} & echo $!; echo $$; wait`);
    expect(failure).toMatchObject({ name: 'GitPlumbingError', details: { timedOut: true } });
    const [grandchild, leader] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    await untilExited(grandchild);
    await untilExited(leader);
    expect(hasExited(grandchild)).toBe(true);
    expect(hasExited(leader)).toBe(true);
  });

  it('stops a grandchild that outlives a child that exits at once', async () => {
    const { stdout, completion, failure } = await runStandIn(`${NEVER} & echo $!`);
    expect(failure).toMatchObject({ name: 'GitPlumbingError', details: { timedOut: true } });
    const [grandchild] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    expect(completion.code).not.toBe(0);
    await untilExited(grandchild);
    expect(hasExited(grandchild)).toBe(true);
  });

  it('stops a grandchild that holds only stderr open', async () => {
    const { stdout, completion, failure } = await runStandIn(`${NEVER} >/dev/null & echo $!`);
    expect(failure).toBeUndefined();
    const [grandchild] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    await untilExited(grandchild);
    expect(hasExited(grandchild)).toBe(true);
  });

  it('returns at the deadline when a helper that left the group holds the pipe', async () => {
    // `setsid` puts the helper beyond the group signal, so only the bounded
    // reading of the pipes can return the call. The test stops it afterwards.
    const { stdout, completion, failure } = await runStandIn(`setsid ${NEVER} & echo $!; wait`);
    expect(failure).toMatchObject({ name: 'GitPlumbingError', details: { timedOut: true } });
    const [escaped] = pidsIn(stdout);
    try {
      expect(completion.timedOut).toBe(true);
    } finally {
      process.kill(escaped, 'SIGKILL');
    }
  });

  it('stops a session and the grandchild holding its stdout', async () => {
    const { stdout, completion, failure } = await openStandIn(`${NEVER} & echo $!; echo $$; wait`);
    expect(failure).toMatchObject({ name: 'GitPlumbingError', details: { timedOut: true } });
    const [grandchild, leader] = pidsIn(stdout);

    expect(completion.timedOut).toBe(true);
    await untilExited(grandchild);
    await untilExited(leader);
    expect(hasExited(grandchild)).toBe(true);
    expect(hasExited(leader)).toBe(true);
  });

  it('reports a command killed by a signal of its own as that signal, not a deadline', async () => {
    const { completion, failure } = await runStandIn('kill -KILL $$', NOT_THE_SUBJECT_MS);
    expect(failure).toBeUndefined();

    expect(completion).toMatchObject({ timedOut: false, signal: 'SIGKILL' });
    expect(completion.code).not.toBe(0);
  });

  it('reports a session killed by a signal of its own as that signal, not a deadline', async () => {
    const { completion, failure } = await openStandIn('kill -KILL $$', NOT_THE_SUBJECT_MS);
    expect(failure).toBeUndefined();

    expect(completion).toMatchObject({ timedOut: false, signal: 'SIGKILL' });
    expect(completion.code).not.toBe(0);
  });
});

describe('terminate() stops the whole process group', () => {
  it('stops the grandchild of a terminated session', async () => {
    const session = await ShellRunner.open({
      command: 'sh',
      args: ['-c', `${NEVER} & echo $!; echo $$; wait`],
    });
    const [grandchild, leader] = (await readLines(session, 2)).map(Number);

    session.terminate();
    const completion = await session.finished;

    expect(completion.terminated).toBe(true);
    await untilExited(grandchild);
    await untilExited(leader);
    expect(hasExited(grandchild)).toBe(true);
    expect(hasExited(leader)).toBe(true);
  });
});

// Oracle: git-stunts/plumbing#30 review. Completion never waits on output
// nobody reads: the runner always drains both pipes, keeping what it reads for
// a later reader up to a bound.
describe('completion never waits on output nobody reads', () => {
  const MIB = 1024 * 1024;

  it('settles a terminated session whose 1 MiB of output was never read', async () => {
    const dir = scratchDir();
    const ready = path.join(dir, 'ready');
    const session = await ShellRunner.open({
      command: 'sh',
      args: ['-c', `head -c ${MIB} /dev/zero; echo $$ > "${ready}"; exec ${NEVER}`],
    });
    await untilExists(ready);
    const leader = Number(fs.readFileSync(ready, 'utf8'));

    session.terminate();
    const completion = await session.finished;

    expect(completion.terminated).toBe(true);
    await untilExited(leader);
    expect(hasExited(leader)).toBe(true);
  });

  it('settles a session that exits with 256 KiB of output unread', async () => {
    const session = await ShellRunner.open({
      command: 'sh',
      args: ['-c', `head -c ${256 * 1024} /dev/zero`],
    });

    const completion = await session.finished;

    expect(completion).toMatchObject({ code: 0, timedOut: false });
  });

  it('completes run() before its 4 MiB of output is read, and keeps it for the reader', async () => {
    const result = await ShellRunner.run({
      command: 'sh',
      args: ['-c', `head -c ${4 * MIB} /dev/zero`],
      timeout: NOT_THE_SUBJECT_MS,
    });

    const completion = await result.exitPromise;
    const stdout = await readText(result.stdoutStream);

    expect(completion).toMatchObject({ code: 0, timedOut: false });
    expect(stdout.length).toBe(4 * MIB);
  });

  it('completes run() whose unread output passes the bound, and fails the stream instead', async () => {
    const result = await ShellRunner.run({
      command: 'sh',
      args: ['-c', `head -c ${11 * MIB} /dev/zero`],
      timeout: NOT_THE_SUBJECT_MS,
    });

    const completion = await result.exitPromise;
    const reading = readText(result.stdoutStream);

    expect(completion).toMatchObject({ code: 0, timedOut: false });
    await expect(reading).rejects.toMatchObject({
      name: 'UnreadOutputLimitError',
      details: { code: 'UNREAD_OUTPUT_LIMIT_EXCEEDED' },
    });
  });

  it('reports the exit status of a command that exits without reading its input', async () => {
    const result = await ShellRunner.run({
      command: 'sh',
      args: ['-c', 'exit 3'],
      input: new Uint8Array(4 * MIB),
      timeout: NOT_THE_SUBJECT_MS,
    });

    await readText(result.stdoutStream);
    const completion = await result.exitPromise;

    expect(completion).toMatchObject({ code: 3, timedOut: false });
  });
});

/** The current runtime, running one script. */
function runtimeCommand(script, args) {
  if (typeof Deno !== 'undefined') {
    return [Deno.execPath(), ['run', '--allow-all', script, ...args]];
  }
  return [process.execPath, [script, ...args]];
}

/**
 * Starts a parent process on the current runtime that runs a stand-in through
 * plumbing and prints the stand-in's pid.
 */
async function startParent(mode) {
  const script = fileURLToPath(new URL('./support/group-parent.js', import.meta.url));
  const [command, args] = runtimeCommand(script, [mode]);
  const parent = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => {
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const [line] = await readLines(parent.stdout, 1);
  return { parent, exited, standIn: Number(line) };
}

// Oracle: git-stunts/plumbing#30 review. Each child leads its own process
// group, so a terminal's Ctrl-C no longer reaches it directly; plumbing must
// stop it when its parent is signalled or exits, and the parent must still end
// as the signal says.
describe('a running command does not outlive its parent', () => {
  it('stops the command when the parent receives SIGINT, and the parent still dies of it', async () => {
    const { parent, exited, standIn } = await startParent('wait');

    parent.kill('SIGINT');
    const status = await exited;

    expect(status.signal).toBe('SIGINT');
    await untilExited(standIn);
    expect(hasExited(standIn)).toBe(true);
  });

  it('stops the command when the parent exits', async () => {
    const { exited, standIn } = await startParent('exit');

    const status = await exited;

    expect(status.code).toBe(0);
    await untilExited(standIn);
    expect(hasExited(standIn)).toBe(true);
  });
});
