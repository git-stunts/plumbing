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

  for (const wrapped of [false, true]) {
    it(`fails a pending read on silent destroy (through view: ${wrapped})`, async () => {
      const source = new PassThrough({ emitClose: false });
      const view = wrapped ? new StoppableNodeStream(source) : null;
      const reader = new GitStream(view?.stream ?? source).getReader();
      source.write('prefix');
      expect(String((await reader.read()).value)).toBe('prefix');
      const next = reader.read();
      source.destroy();

      await expect(next).rejects.toMatchObject(EARLY);
      if (view) {
        await view.drained;
      }
    });

    it(`preserves the source error without close (through view: ${wrapped})`, async () => {
      const source = new PassThrough({ emitClose: false });
      const view = wrapped ? new StoppableNodeStream(source) : null;
      const next = new GitStream(view?.stream ?? source).getReader().read();
      const cause = new Error('pipe broke');
      source.destroy(cause);

      await expect(next).rejects.toBe(cause);
      if (view) {
        await view.drained;
      }
    });

    it(`reads every byte of a normal end without close (through view: ${wrapped})`, async () => {
      const source = new PassThrough({ emitClose: false });
      const view = wrapped ? new StoppableNodeStream(source) : null;
      const reader = new GitStream(view?.stream ?? source).getReader();
      source.end('whole');

      expect(String((await reader.read()).value)).toBe('whole');
      expect((await reader.read()).done).toBe(true);
      if (view) {
        await view.drained;
      }
    });

    it(`keeps an intentional stop clean without close (through view: ${wrapped})`, async () => {
      const source = new PassThrough({ emitClose: false });
      const view = wrapped ? new StoppableNodeStream(source) : null;
      const output = new GitStream(view?.stream ?? source);
      const next = output.getReader().read();
      if (view) {
        view.stop();
        await view.drained;
      } else {
        await output.destroy();
      }

      expect((await next).done).toBe(true);
    });
  }

  it('fails the first read of a view opened after its source closed early', async () => {
    const source = new PassThrough();
    const closed = new Promise((resolve) => source.once('close', resolve));
    source.destroy();
    await closed;
    const view = new StoppableNodeStream(source);
    await expect(new GitStream(view.stream).getReader().read()).rejects.toMatchObject(EARLY);
  });
});
