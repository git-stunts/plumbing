// Deno only: imported by test/deno_entry.js, not matched by the Node or Bun
// test runners.
//
// Medium: a real Deno subprocess with a scoped --allow-run. No assertion reads
// a clock.
// Oracle: git-stunts/plumbing#30 review. Deno.kill(-pid) needs unscoped
// --allow-run. With a scoped one Deno refuses to signal the group; plumbing
// must say so on the result rather than fall back silently.
import { fileURLToPath } from 'node:url';

describe('Deno with a scoped --allow-run', () => {
  it('reports that the process group could not be signalled at the deadline', async () => {
    const fixture = fileURLToPath(new URL('../support/scoped-deadline.js', import.meta.url));
    const command = new Deno.Command(Deno.execPath(), {
      args: ['run', '--allow-read', '--allow-env', '--allow-run=sh', fixture],
      stdout: 'piped',
      stderr: 'inherit',
    });

    const output = await command.output();
    const report = JSON.parse(new TextDecoder().decode(output.stdout));

    expect(output.code).toBe(0);
    expect(report.timedOut).toBe(true);
    expect(report.readError).toEqual({ name: 'GitPlumbingError', timedOut: true });
    expect(report.groupSignalError).toMatch(/NotCapable|PermissionDenied/u);
  });
});
