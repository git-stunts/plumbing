import fs from 'node:fs';
import checkExamples from './support/documented-examples.js';

// Oracle: git-stunts/plumbing#106. A reader copies an example and runs it, so
// what it imports, makes and calls must exist in the package.
//
// Medium: the documents as text, compared with the package's exports and
// classes. Nothing runs. What is checked, and what is not, is listed in
// support/documented-examples.js.
const DOCUMENTS = [
  'README.md',
  'GUIDE.md',
  'ADVANCED_GUIDE.md',
  'docs/COMMIT_LIFECYCLE.md',
  'docs/CUSTOM_RUNNERS.md',
  'docs/RECIPES.md',
];

describe('documented examples', () => {
  for (const file of DOCUMENTS) {
    it(`${file} uses only what the package has`, () => {
      const { broken, calls } = checkExamples(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));

      expect(broken).toEqual([]);
      expect(calls).toBeGreaterThan(0);
    });
  }
});

describe('the check of documented examples', () => {
  const IMPORTS = "import GitPlumbing, { CommandRetryPolicy } from '@git-stunts/plumbing';\n";
  const MADE = `${IMPORTS}const plumb = await GitPlumbing.createDefault({ cwd: '.' });\n`;
  const check = (...examples) => checkExamples(examples.map((code) => `\`\`\`javascript\n${code}\n\`\`\`\n`).join('\n')).broken;

  it('accepts a working example split over two blocks, whatever the names', () => {
    expect(
      check(
        MADE,
        `const policy = new CommandRetryPolicy({ maxAttempts: 2, totalTimeout: 5 }); // plumb.nothing()
const objects = await plumb.openCatFileSession({ timeout: 5 });
await objects.infoMany(['git.nothing()']);
await plumb.execute({ args: ['gc', { a: 1 }], retryPolicy: policy, timeout: 5, ...rest });`
      )
    ).toEqual([]);
  });

  const BROKEN = [
    ['a factory without await', `${IMPORTS}const git = GitPlumbing.createDefault();`, 'GitPlumbing.createDefault() is not awaited'],
    ['a session opened without await', `${MADE}const s = plumb.openMktreeSession();`, 'plumb.openMktreeSession() is not awaited'],
    [
      'a method the repository service lacks',
      `${IMPORTS}const plumb = await GitPlumbing.createRepository();\nawait plumb.execute({ args });`,
      'plumb.execute() does not exist',
    ],
    [
      'a method a session lacks',
      `${MADE}const objects = await plumb.openCatFileSession();\nawait objects.infoAll(oids);`,
      'objects.infoAll() does not exist',
    ],
    ['an object nothing made', `await git.executeStream({ args });`, 'git.executeStream() on nothing the examples made'],
    ['a wrong retry option', `${IMPORTS}new CommandRetryPolicy({ maxRetries: 5 });`, 'new CommandRetryPolicy() has no option maxRetries'],
    ['a wrong execute() option', `${MADE}await plumb.execute({ args, timeoutMs: 5 });`, 'plumb.execute() has no option timeoutMs'],
    [
      'a wrong executeStream() option',
      `${MADE}const s = await plumb.executeStream({ args, maxBytes: 5 });`,
      'plumb.executeStream() has no option maxBytes',
    ],
    ['a missing import', `const plumb = await GitPlumbing.createDefault();`, 'GitPlumbing is not imported'],
    ['a name the package does not export', `import { GitCommit } from '@git-stunts/plumbing';`, 'GitCommit is not exported'],
    ['a class from nowhere', `const c = new GitCommit({ sha });`, 'new GitCommit() is not imported'],
  ];
  for (const [what, example, problem] of BROKEN) {
    it(`reports ${what}`, () => {
      expect(check(example)).toEqual([problem]);
    });
  }
});
