import fs from 'node:fs';
import checkExamples from './support/documented-examples.js';

// Oracle: git-stunts/plumbing#106. A reader copies an example and runs it, so
// what it imports, makes and calls must exist in the package.
//
// Medium: the documents as text, compared with the package's exports and
// classes. Nothing runs, and imports count for the whole document. What is checked, and what is not, is listed in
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
  const IMPORTS = "import GitPlumbing, { CommandRetryPolicy, GitRef, GitSha, GitSignature } from '@git-stunts/plumbing';\n";
  const MADE = `${IMPORTS}const plumb = await GitPlumbing.createDefault({ cwd: '.' });\n`;
  const check = (...examples) => checkExamples(examples.map((code) => `\`\`\`javascript\n${code}\n\`\`\`\n`).join('\n')).broken;

  it('accepts a working example split over two blocks, whatever the names', () => {
    expect(
      check(
        MADE,
        `const policy = new CommandRetryPolicy({ maxAttempts: 2, totalTimeout: 5 }); // plumb.nothing()
const objects = await plumb.openCatFileSession({ timeout: 5 });
await objects.infoMany(['git.nothing()']);
let session = GitRef.branch('main');
session.shortName();
session = await plumb.openMktreeSession();
await session.close();
session = somethingElse();
session.anything();
const { stdout, status: code } = await plumb.executeWithStatus({ args });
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
    ['a method an object from a static factory lacks', `${IMPORTS}const sha = GitSha.from(id);\nsha.isEmpty();`, 'sha.isEmpty() does not exist'],
    ['a method a GitRef lacks', `${IMPORTS}const branch = GitRef.branch('main');\nbranch.short();`, 'branch.short() does not exist'],
    ['a static method a class lacks', `${IMPORTS}const tag = GitRef.tagged('v1');`, 'GitRef.tagged() does not exist'],
    [
      'a method lacking on a variable assigned after its declaration',
      `${MADE}let s;\ns = await plumb.openMktreeSession();\ns.nothing();`,
      's.nothing() does not exist',
    ],
    ['a later assignment without await', `${MADE}let out;\nout = plumb.execute({ args });`, 'plumb.execute() is not awaited'],
    [
      'a destructured result without await',
      `${MADE}const { status } = plumb.executeWithStatus({ args });`,
      'plumb.executeWithStatus() is not awaited',
    ],
    ['a wrong signature option', `${IMPORTS}new GitSignature({ name, mail });`, 'new GitSignature() has no option mail'],
    ['a class only named after instanceof', `if (err instanceof GitPlumbingError) { stop(); }`, 'GitPlumbingError is not imported'],
    ['an object nothing made', `await git.executeStream({ args });`, 'git.executeStream() on nothing the examples made'],
    ['a wrong retry option', `${IMPORTS}new CommandRetryPolicy({ maxRetries: 5 });`, 'new CommandRetryPolicy() has no option maxRetries'],
    ['a wrong execute() option', `${MADE}await plumb.execute({ args, timeoutMs: 5 });`, 'plumb.execute() has no option timeoutMs'],
    [
      'a wrong executeStream() option',
      `${MADE}const s = await plumb.executeStream({ args, maxBytes: 5 });`,
      'plumb.executeStream() has no option maxBytes',
    ],
    ['a missing import', `const plumb = await GitPlumbing.createDefault();`, 'GitPlumbing is not imported'],
    ['a name the package does not export', `import { NotAnExport } from '@git-stunts/plumbing';`, 'NotAnExport is not exported'],
    ['a class from nowhere', `const c = new NotAnExport({ sha });`, 'new NotAnExport() is not imported'],
  ];
  for (const [what, example, problem] of BROKEN) {
    it(`reports ${what}`, () => {
      expect(check(example)).toEqual([problem]);
    });
  }
});
