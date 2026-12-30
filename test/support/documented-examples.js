import * as Package from '../../index.js';
import GitStream from '../../src/infrastructure/GitStream.js';

/**
 * Finds the calls in a document's JavaScript examples that cannot work, by
 * comparing the text with the package's own exports, classes and parameters.
 * Nothing in the document runs. The examples are read in order, because a later
 * one uses what an earlier one imported or made. It checks that:
 *
 * - each name imported from the package is one it exports, and each exported
 *   name an example uses is imported by it or an earlier one;
 * - each class an example constructs is imported, declared or global;
 * - `GitPlumbing.createDefault()` and `createRepository()` are awaited, and so
 *   is any other async method whose result an example assigns;
 * - each method called on an object the examples made exists on its class;
 * - a method of GitPlumbing or GitRepositoryService is called on such an object;
 * - each option in an object literal passed first to such a method, or to a
 *   constructor the package exports, is one its first parameter destructures.
 *
 * It does not check argument values, options passed later or in a variable,
 * options of createDefault() and createRepository() (which take any object),
 * calls whose missing `await` leaves no assignment, property reads, or names
 * the reader must supply.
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

const LEXEME = /(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\/.*|\/\*[\s\S]*?\*\//gu;
const IMPORT = /\bimport\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}\s*)?from\s*(['"])([^'"]+)\3;?/gu;
const DECLARED = /\b(?:class|function)\s+(\w+)/gu;
const FACTORY = /(\bawait\s+)?(?<![\w.])GitPlumbing\.(createDefault|createRepository)\(/gu;
const CONSTRUCTED = /(?:\b(?:const|let|var)\s+(\w+)\s*=\s*)?\bnew\s+(\w+)\(/gu;
const CALLED = /(?:\b(?:const|let|var)\s+(\w+)\s*=\s*)?(\bawait\s+)?(?<![\w.])(\w+)\.(\w+)\(/gu;
const USED = /(?<![\w.])(\w+)\s*[.(]/gu;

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

  const checkCall = ([found, name, awaited, receiver, method], index, code) => {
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
    if (name !== undefined) {
      const isFactory = receiver === 'GitPlumbing' && isStatic;
      if (!isFactory && !awaited && owner[method].constructor.name === 'AsyncFunction') {
        broken.push(`${receiver}.${method}() is not awaited`);
      }
      objects.delete(name);
      if ((isFactory || owner === GitPlumbing.prototype) && MADE_BY[method] !== undefined) {
        objects.set(name, MADE_BY[method]);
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
    for (const [found, name] of code.matchAll(USED)) {
      if (Object.hasOwn(EXPORTS, name) && !imported.has(name) && !found.startsWith('class')) {
        broken.push(`${name} is not imported`);
      }
    }
    for (const [, awaited, factory] of code.matchAll(FACTORY)) {
      if (!awaited) {
        broken.push(`GitPlumbing.${factory}() is not awaited`);
      }
    }
    const events = [
      ...[...code.matchAll(CONSTRUCTED)].map((match) => [match, checkConstruction]),
      ...[...code.matchAll(CALLED)].map((match) => [match, checkCall]),
    ].sort(([a], [b]) => a.index - b.index);
    for (const [match, check] of events) {
      check(match, match.index, code);
    }
  }
  return { broken: [...new Set(broken)], calls };
}
