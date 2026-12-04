import fs from 'node:fs';
import { loadErrorsCopy } from './load-errors-copy.js';

// Oracle: codex review round 1 on git-stunts/plumbing#87, F1. The copy is
// loaded once its import settles, so its files must not outlive the call.
describe('loadErrorsCopy', () => {
  it('removes the copied files once the copy is loaded', async () => {
    let root;
    let existedWhileCopied = false;
    const copy = await loadErrorsCopy({
      onCopied: (dir) => {
        root = dir;
        existedWhileCopied = fs.existsSync(dir);
      },
    });
    expect(typeof copy.isPlumbingError).toBe('function');
    expect(typeof root).toBe('string');
    expect(existedWhileCopied).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });
});
