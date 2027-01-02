import fs from 'node:fs';

const PACKAGE = new URL('../package.json', import.meta.url);
const CATALOG = new URL('../docs/ERROR_CATALOG.md', import.meta.url);
const FIELDS = [
  'Meaning',
  'When it occurs',
  'What remains trustworthy',
  'Recommended response',
  'Related errors',
];

async function publicErrorNames() {
  const { exports } = JSON.parse(fs.readFileSync(PACKAGE, 'utf8'));
  const names = new Set();

  for (const target of Object.values(exports)) {
    const entrypoint = await import(new URL(target, PACKAGE).href);
    for (const value of Object.values(entrypoint)) {
      if (typeof value === 'function' && value.prototype instanceof Error) {
        names.add(value.name);
      }
    }
  }

  return [...names].sort();
}

describe('public error catalog', () => {
  it('covers each exported error class once and includes every reference field', async () => {
    expect(fs.existsSync(CATALOG), 'docs/ERROR_CATALOG.md is missing').toBe(true);
    const catalog = fs.readFileSync(CATALOG, 'utf8');
    const headings = [...catalog.matchAll(/^## `(\w+)`$/gm)];
    const names = headings.map(([, name]) => name);
    const exported = await publicErrorNames();

    expect(
      exported.filter((name) => !names.includes(name)),
      'Exported error classes missing from docs/ERROR_CATALOG.md',
    ).toEqual([]);
    expect(
      names.filter((name) => !exported.includes(name)),
      'Catalog entries for classes the package no longer exports',
    ).toEqual([]);
    expect(names).toEqual([...new Set(names)]);

    for (const [index, heading] of headings.entries()) {
      const [, name] = heading;
      const entry = catalog.slice(heading.index + heading[0].length, headings[index + 1]?.index);
      const fields = [...entry.matchAll(/^### (.+)$/gm)].map(([, title]) => title);
      expect(fields, `Reference fields for ${name}`).toEqual(FIELDS);
    }
  });
});
