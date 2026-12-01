// A Deno process for test/deno/ScopedRunSignalOwnership.js. It saves
// Deno.removeSignalListener before plumbing is loaded, adds a SIGINT listener
// after, removes it with the saved function, and runs no command. It prints
// "ready" and then waits for its standard input to close. SIGINT should end it
// with status 130, as it would without plumbing; if it is still alive when its
// input closes, it says so and exits 0.
const savedRemove = Deno.removeSignalListener;
await import('../../index.js');

const onSigint = () => {};
Deno.addSignalListener('SIGINT', onSigint);
savedRemove('SIGINT', onSigint);

console.log('ready');
for await (const _bytes of Deno.stdin.readable) {
  // Nothing is written; this waits for the parent to close the pipe.
}
console.log('still alive after SIGINT');
Deno.exit(0);
