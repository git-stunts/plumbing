// A Node source destroyed without 'end' or 'error' must still end the output
// view, so a reader never waits on a pipe that has gone (CodeRabbit review of
// git-stunts/plumbing#30).
import { PassThrough } from 'node:stream';
import StoppableNodeStream from '../src/infrastructure/adapters/node/StoppableNodeStream.js';

describe('StoppableNodeStream', () => {
  it('ends its view when the source closes without end', async () => {
    const source = new PassThrough();
    const view = new StoppableNodeStream(source);
    source.write('partial');
    source.destroy();
    const chunks = [];
    for await (const chunk of view.stream) {
      chunks.push(String(chunk));
    }
    expect(chunks.join('')).toBe('partial');
  });
});
