// A Deno process for test/deno/ScopedRunPermission.js, started with a scoped
// --allow-run. It runs a stand-in that never answers under a short deadline
// and prints what the completion reported.
import ShellRunner from '../../ShellRunner.js';

const result = await ShellRunner.run({
  command: 'sh',
  args: ['-c', 'exec sleep 100000'],
  timeout: 200,
});
let readError;
try {
  for await (const _chunk of result.stdoutStream) {
    // The stand-in prints nothing.
  }
} catch (error) {
  readError = { name: error.name, timedOut: error.details?.timedOut };
}
const completion = await result.exitPromise;
console.log(
  JSON.stringify({
    timedOut: completion.timedOut,
    readError,
    groupSignalError: completion.groupSignalError?.name ?? null,
  })
);
