// Deno only: imported by test/deno_entry.js, not matched by the Node or Bun
// test runners.
//
// Medium: a real Deno subprocess with a scoped --allow-run, and a real SIGINT
// from this process. No assertion reads a clock.
// Oracle: git-stunts/plumbing#35. With a scoped --allow-run Deno refuses the
// self-signal plumbing would re-raise. An application that handles SIGINT
// itself must keep running rather than be exited by plumbing.
import { fileURLToPath } from 'node:url';

/**
 * How long a child may outlive a SIGINT that should end it before the test
 * treats it as having survived. Only a failing run waits this long.
 */
const SURVIVAL_BOUND_MS = 30_000;

const support = (name) => fileURLToPath(new URL(`../support/${name}`, import.meta.url));

/** Starts the fixture, waits for its "ready" line, sends it SIGINT, and returns its exit code and report. */
async function interrupt(mode, fixture = support('scoped-sigint.js')) {
  const child = new Deno.Command(Deno.execPath(), {
    args: ['run', '--allow-read', '--allow-env', '--allow-run=sh', fixture, mode],
    stdout: 'piped',
    stderr: 'inherit',
  }).spawn();
  const decoder = new TextDecoder();
  let text = '';
  let signalled = false;
  for await (const bytes of child.stdout) {
    text += decoder.decode(bytes, { stream: true });
    if (!signalled && text.includes('ready\n')) {
      signalled = true;
      child.kill('SIGINT');
    }
  }
  const status = await child.status;
  const lines = text.split('\n').filter(Boolean);
  return { code: status.code, lines };
}

describe('Deno with a scoped --allow-run and its own SIGINT listener', () => {
  it('is not exited by plumbing when SIGINT arrives', async () => {
    const { code, lines } = await interrupt('on');

    expect(code).toBe(0);
    expect(lines[0]).toBe('ready');
    expect(JSON.parse(lines[1])).toEqual({ handled: 1, signal: 'SIGINT' });
  });

  it('is not exited by plumbing when its listener removes itself as it runs', async () => {
    const { code, lines } = await interrupt('once');

    expect(code).toBe(0);
    expect(lines[0]).toBe('ready');
    expect(JSON.parse(lines[1])).toEqual({ handled: 1, signal: 'SIGINT' });
  });
});

describe('Deno with a scoped --allow-run and a SIGINT listener added before plumbing loaded', () => {
  it('is exited by plumbing, which cannot see the listener, when the application does not declare it', async () => {
    const { code, lines } = await interrupt('undeclared', support('scoped-sigint-early.js'));

    expect(lines).toEqual(['ready']);
    expect(code).toBe(130);
  });

  it('is not exited by plumbing when the application declares it with declareSignalHandler()', async () => {
    const { code, lines } = await interrupt('declare', support('scoped-sigint-early.js'));

    expect(code).toBe(0);
    expect(lines[0]).toBe('ready');
    expect(JSON.parse(lines[1])).toEqual({ handled: 1, signal: 'SIGINT' });
  });
});

describe('Deno after the application removes its listener with a function saved before plumbing loaded', () => {
  it('ends on SIGINT with status 130, as it would without plumbing', async () => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ['run', '--allow-read', '--allow-env', support('saved-remove-sigint.js')],
      stdin: 'piped',
      stdout: 'piped',
      stderr: 'inherit',
    }).spawn();
    const decoder = new TextDecoder();
    let text = '';
    let watchdog;
    for await (const bytes of child.stdout) {
      text += decoder.decode(bytes, { stream: true });
      if (watchdog === undefined && text.includes('ready\n')) {
        child.kill('SIGINT');
        // Deno carries out a signal's default action on its own signal thread,
        // so the child can still read its input for a moment after the signal.
        // Closing the input at once raced that action under load and let the
        // child report itself alive (git-stunts/plumbing#36 follow-up). The
        // input is closed only if the child has not ended long after the
        // signal, so a child that survives it still ends and fails the test.
        watchdog = setTimeout(() => child.stdin.close().catch(() => {}), SURVIVAL_BOUND_MS);
      }
    }
    const status = await child.status;
    clearTimeout(watchdog);
    await child.stdin.close().catch(() => {});

    expect(text.split('\n').filter(Boolean)).toEqual(['ready']);
    expect(status.code).toBe(130);
  });
});
