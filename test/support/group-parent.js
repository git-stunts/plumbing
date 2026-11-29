// A parent process for test/ProcessGroupDeadline.test.js. It runs a stand-in
// that never answers through plumbing, prints the stand-in's pid, and then
// either waits to be signalled (`wait`) or exits at once (`exit`).
import ShellRunner from '../../ShellRunner.js';

const DECODER = new TextDecoder();
const mode = typeof Deno !== 'undefined' ? Deno.args[0] : process.argv[2];

const result = await ShellRunner.run({
  command: 'sh',
  args: ['-c', 'echo $$; exec sleep 100000'],
});
let text = '';
for await (const chunk of result.stdoutStream) {
  text += typeof chunk === 'string' ? chunk : DECODER.decode(chunk, { stream: true });
  if (text.includes('\n')) {
    break;
  }
}
console.log(text.split('\n')[0]);

if (mode === 'exit') {
  if (typeof Deno !== 'undefined') {
    Deno.exit(0);
  }
  process.exit(0);
}
await result.exitPromise;
