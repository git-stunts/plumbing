// A read-only check of a consumer checkout. Never load its code or follow its links.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SKIP = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'target',
]);
const PLUMBING_ERRORS = new Set([
  'GitPlumbingError',
  'GitObjectMissingError',
  'GitRepositoryLockedError',
  'GitProtocolError',
  'InvalidArgumentError',
  'InvalidGitObjectTypeError',
  'ProhibitedFlagError',
  'ValidationError',
  'UnsupportedCapabilityError',
  'UnreadOutputLimitError',
  'SessionTerminatedError',
]);

// A slash after an expression is normally division. Only read a regex where
// an expression can start, so division cannot swallow a factory call.
const BEFORE_REGEX = new Set(
  '( [ { ${ , ; : ? = => === !== ! & | + - * / % ^ ~ < > return throw case yield await'.split(' ')
);

// This is deliberately a lexical check, with no attempt to resolve aliases or types.
function tokens(text) {
  const pattern =
    /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[\w$]+|===|!==|=>|\?\.|\+\+|--|./uy;
  const regex = /\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/iy;
  const template = /(?:\\[\s\S]|[^\x60\\$]|\$(?!\{))*(?:\x60|\$\{|\\?$)/y;
  let line = 1;
  const words = [];
  const lines = [];
  const pairs = new Map();
  const stack = [];
  const closer = new Map([
    ['(', ')'],
    ['{', '}'],
    ['[', ']'],
    ['${', '}'],
  ]);

  function record(word) {
    const index = words.length;
    if (closer.has(word)) stack.push(index);
    else if (stack.length && closer.get(words[stack.at(-1)]) === word) {
      const start = stack.pop();
      pairs.set(start, index);
      pairs.set(index, start);
    }
    words.push(word);
    lines.push(line);
  }

  while (pattern.lastIndex < text.length) {
    const start = pattern.lastIndex;
    let [word] = pattern.exec(text);
    if (word === '/' && (!words.length || BEFORE_REGEX.has(words.at(-1)))) {
      regex.lastIndex = start;
      const literal = regex.exec(text);
      if (literal) {
        word = literal[0];
        pattern.lastIndex = regex.lastIndex;
      }
    }
    // Resume raw text only at the matching substitution brace. Nested
    // objects, functions and templates use the same delimiter stack.
    if (word === '`' || (word === '}' && words[stack.at(-1)] === '${')) {
      if (word === '}') record(word);
      template.lastIndex = pattern.lastIndex;
      word += template.exec(text)[0];
      pattern.lastIndex = template.lastIndex;
      record(word);
      if (word.endsWith('${')) record('${');
    } else if (!/^(?:\s|\/\/|\/\*)/.test(word)) {
      record(word);
    }
    if (word.includes('\n')) line += word.split('\n').length - 1;
  }
  return { words, lines, pairs };
}

function skipTypeArgs(words, start) {
  if (words[start] !== '<') return start;
  let depth = 1;
  for (let i = start + 1; i < words.length && words[i] !== ';'; i++) {
    if (words[i] === '<') depth++;
    if (words[i] === '>' && --depth === 0) return i + 1;
  }
  return start;
}

function expressionStart(words, index) {
  while (index >= 2 && ['.', '?.'].includes(words[index - 1])) index -= 2;
  return index;
}

function checkFactory({ words, pairs }, index, declaration, report) {
  const args = skipTypeArgs(words, index + 1);
  const end = pairs.get(args);
  if (words[args] !== '(' || !end) return;
  if (declaration) {
    if (words[end + 1] === ':' && /^(?:GitPlumbing|PlumbingInstance)$/.test(words[end + 2])) {
      report(
        index,
        'sync-declaration',
        'Declare the result as Promise<GitPlumbing> so type checking reveals missing await.'
      );
    }
    return;
  }
  let first = expressionStart(words, index);
  let last = end;
  while (words[first - 1] === '(' && pairs.get(first - 1) === last + 1) {
    first--;
    last++;
  }
  const next = words[last + 1];
  const member = next === '.' || next === '?.';
  // Member access binds before await. Only a call on the promise itself can
  // handle it here. In (await createDefault()).execute() the next token is ).
  if (member && words[last + 2] === 'then' && words[skipTypeArgs(words, last + 3)] === '(') {
    return;
  }
  if (!member && next !== '[' && next !== '(') {
    if (['await', 'return', '=>', 'function'].includes(words[first - 1])) return;
    if (next === '{') return;
    // An annotated method has no receiver. A colon can also end a ternary arm.
    if (next === ':' && first === index && words[first - 1] !== '?') return;
  }
  report(
    index,
    'unawaited-default',
    'Await createDefault(), return its promise, or chain .then().'
  );
}

function checkConstructor({ words, pairs }, index, report) {
  if (words[index + 1] !== 'GitPlumbing') return;
  const args = skipTypeArgs(words, index + 2);
  if (['.', '?.', '['].includes(words[args])) return;
  const start = args + 1;
  if (words[args] === '(' && words[start] !== ')') {
    // Only literal options can be inspected without resolving a variable.
    if (words[start] !== '{') return;
    for (let i = start + 1; i < pairs.get(start); i++) {
      if (/^(?:runner|'runner'|"runner")$/.test(words[i]) && ['{', ','].includes(words[i - 1]))
        return;
      if (pairs.get(i) > i) i = pairs.get(i);
    }
  }
  report(
    index,
    'missing-runner',
    'Pass a runner to new GitPlumbing({ runner }) or await GitPlumbing.createDefault().'
  );
}

function fixedWidth(words, i) {
  const word = words[i];
  if (/^['"\x60][0-9a-f]{40}['"\x60]$/i.test(word)) return true;
  if (word.startsWith('/') && word.includes('{40}')) {
    // Ignore escaped braces and character classes inside a regex.
    return word.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, ' ').includes('{40}');
  }
  if (word === '{' && words[i + 1] === '40' && words[i + 2] === '}') return true;
  return (
    word === 'length' &&
    words[i - 1] === '.' &&
    /(?:sha|oid|hash|objectId|commitId|digest)/i.test(words[i - 2]) &&
    ['===', '!=='].includes(words[i + 1]) &&
    words[i + 2] === '40'
  );
}

function calls(words, start, stop) {
  const names = new Set();
  for (let i = start; i < stop; i++) {
    if (
      words[i + 1] === '(' &&
      /^[\w$]+$/.test(words[i]) &&
      !['if', 'for', 'while', 'switch', 'catch', 'return', 'await'].includes(words[i])
    ) {
      names.add(words.slice(expressionStart(words, i), i + 1).join(''));
    }
  }
  return names;
}

function retriesTimeout({ words, pairs }, index) {
  const block = words[index + 1] === '(' ? pairs.get(index + 1) + 1 : index + 1;
  if (words[block] !== '{' || words[index - 1] !== '}') return false;
  const end = pairs.get(block);
  const body = words.slice(block + 1, end);
  if (!body.some((word) => word === 'timedOut' || /timeout|timed[ _-]+out/i.test(word)))
    return false;
  const attempted = calls(words, pairs.get(index - 1) + 1, index - 1);
  for (const retry of calls(words, block + 1, end)) if (attempted.has(retry)) return true;
  return false;
}

const READERS = new Set([
  'getReader',
  'read',
  'collect',
  'pipe',
  'pipeTo',
  'pipeThrough',
  'resume',
  'on',
  'once',
  'text',
  'arrayBuffer',
]);
function consumed(words, index) {
  return (
    (['.', '?.'].includes(words[index + 1]) && READERS.has(words[index + 2])) ||
    words[index - 1] === 'of'
  );
}

function startsFunction({ words, pairs }, i) {
  if (words[i] !== '{') return false;
  if (words[i - 1] === '=>') return true;
  // Step back over a TypeScript return type. Skip paired object and array
  // types as units so that property colons cannot end the search early.
  let end = i - 1;
  if (words[end] !== ')') {
    while (end >= 0) {
      if (/^[\w$.<>&|,]+$/.test(words[end])) end--;
      else if (['}', ']'].includes(words[end]) && pairs.has(end)) end = pairs.get(end) - 1;
      else break;
    }
    if (end === i - 1 || words[end] !== ':') return false;
    end--;
  }
  if (words[end] !== ')') return false;
  return !['if', 'for', 'while', 'switch', 'catch', 'await'].includes(words[pairs.get(end) - 1]);
}

// For a simple TypeScript annotation, read the binding to the left of ': Type'.
function assignedName(words, first) {
  if (words[first - 1] !== '=') return;
  return words[first - 3] === ':' ? words[first - 4] : words[first - 2];
}

function unread(source, index, stop, sessions) {
  const { words, pairs } = source;
  if (words[index - 1] !== '.') return false;
  const output = words[index] === 'stdout';
  const receiver = words[index - 2];
  if (output && !/session/i.test(receiver) && !sessions.has(receiver)) return false;
  const end = output ? index : pairs.get(index + 1);
  if (!end || (!output && words[index + 1] !== '(')) return false;
  let first = expressionStart(words, index);
  if (words[first - 1] === 'await') first--;
  let last = end;
  while (words[first - 1] === '(' && pairs.get(first - 1) === last + 1) {
    first--;
    last++;
  }
  if (consumed(words, last)) return false;
  if (words[first - 1] === 'return' || words[first - 1] === '=>') return true;
  const variable = assignedName(words, first);
  if (!variable) return false;
  for (let i = last + 1; i < stop; i++) {
    if (startsFunction(source, i)) i = pairs.get(i);
    if (words[i] === variable && consumed(words, i)) return false;
  }
  return true;
}

function inspect(file, text, add) {
  const source = tokens(text);
  const { words, lines, pairs } = source;
  const report = (i, hazard, message) => add(file, lines[i], hazard, message);
  const scopes = [words.length];
  const sessions = new Set();
  const declaration = /\.d\.[cm]?ts$/.test(file);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (i === scopes.at(-1)) scopes.pop();
    if (startsFunction(source, i) && pairs.has(i)) scopes.push(pairs.get(i));
    if (/^open\w*Session$/.test(word) && words[i + 1] === '(') {
      const start = expressionStart(words, i);
      const name = assignedName(words, words[start - 1] === 'await' ? start - 1 : start);
      if (name) sessions.add(name);
    }
    if (word === 'createDefault') checkFactory(source, i, declaration, report);
    if (word === 'new') checkConstructor(source, i, report);
    if (fixedWidth(words, i))
      report(
        i,
        'fixed-id-width',
        'Check whether this is a Git id. Use the repository object format instead of assuming 40 hex digits.'
      );
    if (word === 'catch' && retriesTimeout(source, i))
      report(
        i,
        'timeout-retry',
        'Check the retry path. A timeout does not prove the operation failed. Do not retry it.'
      );
    if (
      (word === 'stdout' || word === 'executeStream') &&
      unread(source, i, scopes.at(-1), sessions)
    ) {
      report(
        i,
        'unread-stream',
        'Read output promptly in the same function. A session can reach its unread output limit.'
      );
    }
    if (word === 'instanceof' && PLUMBING_ERRORS.has(words[i + 1])) {
      report(
        i,
        'error-instanceof',
        'Use isPlumbingError(err, code) across package copies. Keep a fallback for unbranded older releases.'
      );
    }
  }
}

// Half-open intervals of stable versions. Do not guess at npm aliases, file
// references, tags, or other expressions outside this common range syntax.
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const overlaps = (a, b) => compare(a.low, b.high) < 0 && compare(b.low, a.high) < 0;
function interval(part) {
  let low = [0, 0, 0];
  let high = [Infinity, 0, 0];
  const expression = part
    .trim()
    .replace(/^(\S+)\s+-\s+(\S+)$/, '>=$1 <=$2')
    .replace(/([<>=~^])\s+/g, '$1');
  for (const term of expression.split(/\s+/)) {
    if (/^(?:[xX*]|)$/.test(term)) continue;
    const match =
      /^([~^]|[<>]=?|=)?v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(
        term
      );
    if (!match) return null;
    const [, op, ...digits] = match;
    const size = digits.filter((d) => /^\d+$/.test(d)).length;
    const version = digits.map((d) => Number(d) || 0);
    let step = size - 1;
    if (op === '~') step = Math.min(step, 1);
    if (op === '^') step = version[0] ? 0 : version[1] ? 1 : step;
    const next = version.map((v, i) => (i < step ? v : i === step ? v + 1 : 0));
    const start = op === '>' ? next : version;
    const end = op === '<' ? version : next;
    if (!op?.startsWith('<') && compare(start, low) > 0) low = start;
    if (!op?.startsWith('>') && compare(end, high) < 0) high = end;
  }
  return { low, high };
}

function inspectManifest(file, text, ranges, add) {
  const manifest = JSON.parse(text);
  const { words, lines } = tokens(text);
  const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  const consumer = sections.some(
    (key) => manifest[key]?.['@git-stunts/git-cas'] || manifest[key]?.['@git-stunts/git-warp']
  );
  for (const section of sections) {
    const deps = manifest[section];
    const range = deps?.['@git-stunts/plumbing'];
    if (typeof range !== 'string') continue;
    const options = range.split('||').map(interval);
    if (options.includes(null)) continue;
    const index = words.indexOf('"@git-stunts/plumbing"', words.indexOf('"' + section + '"'));
    const line = lines[index] ?? 1;
    const clash = ranges.find(
      (previous) => !previous.options.some((a) => options.some((b) => overlaps(a, b)))
    );
    if (consumer && !options.some((a) => overlaps(a, { low: [4, 0, 0], high: [5, 0, 0] }))) {
      add(
        file,
        line,
        'plumbing-range',
        'This plumbing range excludes 4.x. Align it with git-cas or git-warp to avoid loading two copies.'
      );
    } else if (clash) {
      add(
        file,
        line,
        'plumbing-range',
        'Check for two copies. Align the plumbing range with ' + clash.file + ':' + clash.line + '.'
      );
    }
    ranges.push({ file, line, options });
  }
}

function scan(root) {
  const results = [];
  const ranges = [];
  const add = (file, line, hazard, remedy) =>
    results.push({ file, line, hazard, message: remedy + ' See README, Checking a 4.x upgrade.' });
  function walk(dir) {
    const entries = readdirSync(join(root, dir), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const file = dir ? dir + '/' + entry.name : entry.name;
      if (entry.isDirectory() && !SKIP.has(entry.name)) walk(file);
      if (!entry.isFile()) continue;
      const manifest = entry.name === 'package.json';
      if (!manifest && !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const text = readFileSync(join(root, file), 'utf8').replace(/^\uFEFF/, '');
      if (manifest) inspectManifest(file, text, ranges, add);
      else inspect(file, text, add);
    }
  }
  walk('');
  return results;
}

function main(args) {
  const json = args.includes('--json');
  const paths = args.filter((arg) => arg !== '--json');
  if (args.length > 2 || paths.length !== 1 || paths[0].startsWith('-')) {
    console.error('Usage: node scripts/check-upgrade-4.js [--json] <dir>');
    return 2;
  }
  try {
    const results = scan(paths[0]);
    for (const result of results) {
      const { file, line, hazard, message } = result;
      console.log(
        json ? JSON.stringify(result) : file + ':' + line + ': ' + hazard + ': ' + message
      );
    }
    return results.length ? 1 : 0;
  } catch (error) {
    console.error('check-upgrade-4: ' + error.message);
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
