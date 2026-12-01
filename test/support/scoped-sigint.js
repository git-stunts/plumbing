// A Deno process for test/deno/ScopedRunSignalOwnership.js, started with a
// scoped --allow-run. It handles SIGINT itself, runs a stand-in that never
// answers, prints "ready" once the stand-in runs, and then prints what it saw
// after the parent's SIGINT. With "once" its listener removes itself when
// called.
import ShellRunner from '../../ShellRunner.js';

const once = Deno.args[0] === 'once';
let handled = 0;
const onSigint = () => {
  handled += 1;
  if (once) {
    Deno.removeSignalListener('SIGINT', onSigint);
  }
};
Deno.addSignalListener('SIGINT', onSigint);

const result = await ShellRunner.run({ command: 'sh', args: ['-c', 'exec sleep 100000'] });
console.log('ready');
for await (const _chunk of result.stdoutStream) {
  // The stand-in prints nothing.
}
const completion = await result.exitPromise;
if (!once) {
  Deno.removeSignalListener('SIGINT', onSigint);
}
console.log(JSON.stringify({ handled, signal: completion.signal }));
