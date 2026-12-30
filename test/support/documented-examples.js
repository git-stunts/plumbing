import * as Package from '../../index.js';
import { GitSignatureSchema } from '../../src/domain/schemas/GitSignatureSchema.js';
import GitStream from '../../src/infrastructure/GitStream.js';

/**
 * Finds the calls in a document's JavaScript examples that cannot work, by
 * comparing the text with the package's own exports, classes and parameters.
 * Nothing in the document runs. The examples are read in order, because a later
 * one uses what an earlier one imported or made. It checks that:
 *
 * - each name in an import from the package itself is one it exports, and each
 *   exported name an example uses is imported by it or by an earlier example of
 *   the same document. So an example that needs an earlier import passes;
 * - each class constructed with `new` is imported, declared or global;
 * - `GitPlumbing.createDefault()` and `createRepository()` are awaited, and so
 *   is another async method of a tracked object when its result is assigned to
 *   a variable or destructured;
 * - each method called on a tracked object, and each static method called on an
 *   exported class, exists. An object is tracked when a variable is assigned,
 *   at its declaration or later, the result of `new` on an exported class or of
 *   a method in MADE_BY or BUILDS_ITSELF;
 * - a method of GitPlumbing or GitRepositoryService is called on a tracked object;
 * - each option in an object literal written as the first argument of such a
 *   call, or of `new` on an exported class, is one that the function's first
 *   parameter destructures. GitSignature is checked against its schema.
 *
 * It does not check:
 *
 * - argument values, or that a required option is present;
 * - options passed in a variable, after the first argument, or to a function
 *   whose first parameter is not destructured, such as createDefault(),
 *   createRepository() and `new GitRef()`;
 * - an async call without `await` whose result is not assigned, or is taken
 *   apart by a pattern with defaults or nesting;
 * - property reads, chained calls, and methods of any other object, such as the
 *   result of writeBlob() or an entry of an array;
 * - names the reader must supply, an exported name just before a colon,
 *   `import * as`, and code inside template literals.
 */

const PACKAGE = '@git-stunts/plumbing';
const EXPORTS = { ...Package, GitPlumbing: Package.default };
delete EXPORTS.default;

const { GitPlumbing, GitRepositoryService } = EXPORTS;

/** The class of the object each factory method resolves to. */
const MADE_BY = {
  createDefault: GitPlumbing,
  createRepository: GitRepositoryService,
  executeStream: GitStream,
  inspectPrunableObjects: GitStream,
  openSession: EXPORTS.CommandSession,
  openCatFileSession: EXPORTS.GitCatFileSession,
  openMktreeSession: EXPORTS.GitMktreeSession,
  openFastImportSession: EXPORTS.GitFastImportSession,
  openUpdateRefSession: EXPORTS.GitUpdateRefSession,
  openMergeTreeSession: EXPORTS.GitMergeTreeSession,
};

/** The static methods that return an instance of their own class. */
const BUILDS_ITSELF = {
  GitSha: ['from', 'emptyTree'],
  GitRef: ['fromString', 'branch', 'tag', 'remote'],
  GitBlob: ['fromContent'],
  GitTree: ['fromData', 'empty'],
  CommandRetryPolicy: ['default', 'none'],
};

/** Options of a constructor that reads its first parameter through a schema. */
const SCHEMA_OPTIONS = new Map([[EXPORTS.GitSignature, Object.keys(GitSignatureSchema.shape)]]);

const LEXEME = /(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\/.*|\/\*[\s\S]*?\*\//gu;
const IMPORT = /\bimport\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}\s*)?from\s*(['"])([^'"]+)\3;?/gu;
const DECLARED = /\b(?:class|function)\s+(\w+)/gu;
const FACTORY = /(\bawait\s+)?(?<![\w.])GitPlumbing\.(createDefault|createRepository)\(/gu;
const ASSIGNED = /(?<![\w.])(\w+)\s*=(?![=>])/gu;
const CONSTRUCTED = /(?:(?<![\w.])(\w+)\s*=\s*)?\bnew\s+(\w+)\(/gu;
/** The target is a name, or a destructuring pattern without defaults or nesting. */
const CALLED =
  /(?:(?<![\w.])(\w+|\{[^{}=]*\}|\[[^[\]=]*\])\s*=\s*)?(\bawait\s+)?(?<![\w.])(\w+)\.(\w+)\(/gu;
const USED = /(?<![\w.])(\w+)\b(?!\s*:)/gu;

const isClass = (value) => typeof value === 'function' && value.prototype !== undefined;

/** Blanks comments, and the inside of strings, so that neither reads as code. */
const blank = (code) => code.replace(LEXEME, (lexeme) => (/^['"`]/u.test(lexeme) ? "''" : ''));

/**
 * The top-level keys of the object literal or pattern that opens the call or
 * parameter list starting at `open`, or null when it does not start with one.
 */
function keysAfter(code, open) {
  const start = open + (/^\(\s*/u.exec(code.slice(open))?.[0].length ?? 0);
  if (code[start] !== '{') {
    return null;
  }
  const parts = [''];
  let depth = 0;
  for (const character of code.slice(start)) {
    if ('}])'.includes(character)) {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    }
    if (depth === 1 && character === ',') {
      parts.push('');
    } else if (depth > 0) {
      parts[parts.length - 1] += character;
    }
    if ('{[('.includes(character)) {
      depth += 1;
    }
  }
  return parts.map((part) => /^\s*(\w+)/u.exec(part)?.[1]).filter(Boolean);
}

/** The options a function's first parameter destructures, or null when it does not. */
function acceptedOptions(target, name) {
  if (SCHEMA_OPTIONS.has(target)) {
    return SCHEMA_OPTIONS.get(target);
  }
  const source = blank(Function.prototype.toString.call(target));
  const at = name === undefined ? /\bconstructor\s*\(/u.exec(source) : /\(/u.exec(source);
  return at === null ? null : keysAfter(source, at.index + at[0].length - 1);
}

/**
 * @param {string} text - A Markdown document.
 * @returns {{broken: string[], calls: number}} What cannot work, and how many calls were checked.
 */
export default function checkExamples(text) {
  const broken = [];
  const imported = new Set();
  const declared = new Set();
  const objects = new Map();
  let calls = 0;

  const checkOptions = (code, open, target, label, name) => {
    const given = keysAfter(code, open);
    const accepted = given === null ? null : acceptedOptions(target, name);
    for (const option of accepted === null ? [] : given.filter((key) => !accepted.includes(key))) {
      broken.push(`${label} has no option ${option}`);
    }
  };

  const checkConstruction = ([found, name, className], index, code) => {
    if (!imported.has(className) && !declared.has(className) && !(className in globalThis)) {
      broken.push(`new ${className}() is not imported`);
    }
    if (!isClass(EXPORTS[className])) {
      return;
    }
    calls += 1;
    if (name !== undefined) {
      objects.set(name, EXPORTS[className]);
    }
    checkOptions(code, index + found.length - 1, EXPORTS[className], `new ${className}()`);
  };

  // A variable that takes another value is no longer the object it was.
  const forget = ([, name]) => objects.delete(name);

  const checkCall = ([found, target, awaited, receiver, method], index, code) => {
    const isStatic = !objects.has(receiver) && Object.hasOwn(EXPORTS, receiver);
    const owner = isStatic ? EXPORTS[receiver] : objects.get(receiver)?.prototype;
    if (owner === undefined) {
      if ([GitPlumbing, GitRepositoryService].some(({ prototype }) => Object.hasOwn(prototype, method))) {
        broken.push(`${receiver}.${method}() on nothing the examples made`);
      }
      return;
    }
    calls += 1;
    if (typeof owner[method] !== 'function') {
      broken.push(`${receiver}.${method}() does not exist`);
      return;
    }
    if (target !== undefined) {
      const isFactory = receiver === 'GitPlumbing' && isStatic;
      if (!isFactory && !awaited && owner[method].constructor.name === 'AsyncFunction') {
        broken.push(`${receiver}.${method}() is not awaited`);
      }
      if ((isFactory || owner === GitPlumbing.prototype) && Object.hasOwn(MADE_BY, method)) {
        objects.set(target, MADE_BY[method]);
      } else if (isStatic && BUILDS_ITSELF[receiver]?.includes(method)) {
        objects.set(target, owner);
      }
    }
    checkOptions(code, index + found.length - 1, owner[method], `${receiver}.${method}()`, method);
  };

  for (const [, example] of text.matchAll(/```(?:javascript|js)\n([\s\S]*?)```/gu)) {
    const uncommented = example.replace(LEXEME, (lexeme) => (/^['"`]/u.test(lexeme) ? lexeme : ''));
    for (const [, defaultName, list, , source] of uncommented.matchAll(IMPORT)) {
      const names = (list ?? '').split(',').map((part) => part.trim()).filter(Boolean);
      for (const name of defaultName === undefined ? names : [defaultName, ...names]) {
        imported.add(name);
      }
      for (const name of source === PACKAGE ? names : []) {
        if (!Object.hasOwn(Package, name)) {
          broken.push(`${name} is not exported`);
        }
      }
    }

    const code = blank(uncommented.replace(IMPORT, ''));
    for (const [, name] of code.matchAll(DECLARED)) {
      declared.add(name);
    }
    for (const [, name] of code.matchAll(USED)) {
      if (Object.hasOwn(EXPORTS, name) && !imported.has(name)) {
        broken.push(`${name} is not imported`);
      }
    }
    for (const [, awaited, factory] of code.matchAll(FACTORY)) {
      if (!awaited) {
        broken.push(`GitPlumbing.${factory}() is not awaited`);
      }
    }
    // Sorting is stable, so a variable is forgotten before the same assignment tracks it again.
    const events = [
      ...[...code.matchAll(ASSIGNED)].map((match) => [match, forget]),
      ...[...code.matchAll(CONSTRUCTED)].map((match) => [match, checkConstruction]),
      ...[...code.matchAll(CALLED)].map((match) => [match, checkCall]),
    ].sort(([a], [b]) => a.index - b.index);
    for (const [match, check] of events) {
      check(match, match.index, code);
    }
  }
  return { broken: [...new Set(broken)], calls };
}
