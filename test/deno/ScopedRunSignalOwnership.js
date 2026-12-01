// Deno only: imported by test/deno_entry.js, not matched by the Node or Bun
// test runners.
//
// Medium: a real Deno subprocess with a scoped --allow-run, and a real SIGINT
// from this process. No assertion reads a clock.
// Oracle: git-stunts/plumbing#35. With a scoped --allow-run Deno refuses the
// self-signal plumbing would re-raise. An application that handles SIGINT
// itself must keep running rather than be exited by plumbing.
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('../support/scoped-sigint.js', import.meta.url));

/** Starts the fixture, waits for its "ready" line, sends it SIGINT, and returns its exit code and report. */
async function interrupt(mode) {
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
