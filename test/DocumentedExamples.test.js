import fs from 'node:fs';
import GitPlumbing, { GitRepositoryService } from '../index.js';

// Oracle: git-stunts/plumbing#106. A reader copies an example and runs it, so
// each method it calls must exist on the object the document made: a
// GitPlumbing from createDefault(), or a GitRepositoryService from
// createRepository().
//
// Medium: the documents as text, read in order, because a later example uses
// an object that an earlier one made. Nothing runs.
const DOCUMENTS = ['README.md', 'GUIDE.md', 'ADVANCED_GUIDE.md'];
const CLASS_MADE_BY = { createDefault: GitPlumbing, createRepository: GitRepositoryService };
const MADE = /\bconst (\w+) = (?:await )?GitPlumbing\.(createDefault|createRepository)\(/gu;
const CALLED = /\b(git|plumbing|repo)\.(\w+)\(/gu;

/** Lists each call in a document's JavaScript examples that the object made before it cannot answer. */
function brokenCalls(text) {
  const broken = [];
  const objects = new Map();
  let calls = 0;
  for (const [, example] of text.matchAll(/```javascript\n([\s\S]*?)```/gu)) {
    const events = [...example.matchAll(MADE), ...example.matchAll(CALLED)].sort((a, b) => a.index - b.index);
    for (const [found, name, method] of events) {
      if (found.startsWith('const ')) {
        objects.set(name, CLASS_MADE_BY[method]);
        continue;
      }
      calls += 1;
      if (typeof objects.get(name)?.prototype[method] !== 'function') {
        broken.push(`${name}.${method}() on ${objects.get(name)?.name ?? 'nothing made yet'}`);
      }
    }
  }
  return { broken, calls };
}

describe('documented examples', () => {
  for (const file of DOCUMENTS) {
    it(`${file} calls only methods that its objects have`, () => {
      const { broken, calls } = brokenCalls(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));

      expect(broken).toEqual([]);
      expect(calls).toBeGreaterThan(0);
    });
  }
});
