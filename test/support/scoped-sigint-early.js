// A Deno process for test/deno/ScopedRunSignalOwnership.js, started with a
// scoped --allow-run. It adds its SIGINT listener before plumbing is loaded,
// so plumbing cannot see it. With "declare" it says so with
// declareSignalHandler(). It runs a stand-in that never answers, prints
// "ready" once the stand-in runs, and then prints what it saw after the
// parent's SIGINT.
let handled = 0;
Deno.addSignalListener('SIGINT', () => {
  handled += 1;
});

const { declareSignalHandler } = await import('../../index.js');
const { default: ShellRunner } = await import('../../ShellRunner.js');
if (Deno.args[0] === 'declare') {
  declareSignalHandler('SIGINT');
}

const result = await ShellRunner.run({ command: 'sh', args: ['-c', 'exec sleep 100000'] });
console.log('ready');
for await (const _chunk of result.stdoutStream) {
  // The stand-in prints nothing.
}
const completion = await result.exitPromise;
console.log(JSON.stringify({ handled, signal: completion.signal }));
Deno.exit(0);
