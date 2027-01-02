// A source closed before end must wake a pending reader and reject the
// partial answer (git-stunts/plumbing#30 and git-stunts/plumbing#97).
import { PassThrough } from 'node:stream';
import StoppableNodeStream from '../src/infrastructure/adapters/node/StoppableNodeStream.js';
import GitStream from '../src/infrastructure/GitStream.js';

const EARLY = { name: 'GitPlumbingError', details: { code: 'OUTPUT_CLOSED_EARLY' } };

describe('StoppableNodeStream', () => {
  it('fails a waiting GitStream reader after the prefix already delivered', async () => {
    const source = new PassThrough();
    const view = new StoppableNodeStream(source);
    const reader = new GitStream(view.stream).getReader();
    source.write('partial');
    expect(String((await reader.read()).value)).toBe('partial');

    const waiting = reader.read();
    source.destroy();
    await expect(waiting).rejects.toMatchObject(EARLY);
    await view.drained;
  });

  it('fails the first read of a view opened after its source closed early', async () => {
    const source = new PassThrough();
    const closed = new Promise((resolve) => source.once('close', resolve));
    source.destroy();
    await closed;
    const view = new StoppableNodeStream(source);
    await expect(new GitStream(view.stream).getReader().read()).rejects.toMatchObject(EARLY);
  });
});
