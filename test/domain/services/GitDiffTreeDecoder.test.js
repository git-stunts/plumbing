import GitDiffTreeDecoder from '../../../src/domain/services/GitDiffTreeDecoder.js';
import GitProtocolError from '../../../src/domain/errors/GitProtocolError.js';

// Small: pure decoding, no process or filesystem.
// Oracle: git's documented `-z` formats (git-diff-tree(1), "Raw output format"
// and "Other diff formats"). With `--raw --numstat -z` git writes every raw
// record, then every numstat record, in the same order:
//   raw:     `:<old mode> SP <new mode> SP <old oid> SP <new oid> SP <status>[<score>] NUL <path> NUL`
//            and for a rename or copy `... NUL <old path> NUL <new path> NUL`;
//   numstat: `<added> TAB <removed> TAB <path> NUL`, or for a rename or copy
//            `<added> TAB <removed> TAB NUL <old path> NUL <new path> NUL`; `-` counts a binary file.
// The encoder below writes those formats independently of the decoder.
const ENCODER = new TextEncoder();
const TAB = 0x09;
const NUL = 0x00;
const ZERO_OID = '0'.repeat(40);

function concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const nul = () => new Uint8Array([NUL]);

function encodeRaw({ status, score, previousMode, mode, previousOid, oid, pathBytes, previousPathBytes }) {
  const header = ENCODER.encode(`:${previousMode} ${mode} ${previousOid} ${oid} ${status}${score ?? ''}`);
  return previousPathBytes === undefined
    ? concat([header, nul(), pathBytes, nul()])
    : concat([header, nul(), previousPathBytes, nul(), pathBytes, nul()]);
}

function encodeNumstat({ added, removed, pathBytes, previousPathBytes }) {
  const counts = ENCODER.encode(`${added ?? '-'}\t${removed ?? '-'}\t`);
  return previousPathBytes === undefined
    ? concat([counts, pathBytes, nul()])
    : concat([counts, nul(), previousPathBytes, nul(), pathBytes, nul()]);
}

const encode = (entries) => concat([...entries.map(encodeRaw), ...entries.map(encodeNumstat)]);

const project = (file) => ({
  status: file.status,
  score: file.score,
  previousMode: file.previousMode,
  mode: file.mode,
  previousOid: `${file.previousOid}`,
  oid: `${file.oid}`,
  pathBytes: Array.from(file.pathBytes),
  previousPathBytes: file.previousPathBytes && Array.from(file.previousPathBytes),
  added: file.added,
  removed: file.removed,
  binary: file.binary,
});

const path = (text) => ENCODER.encode(text);

const EDIT = {
  status: 'M',
  score: null,
  previousMode: '100644',
  mode: '100644',
  previousOid: 'a'.repeat(40),
  oid: 'b'.repeat(40),
  pathBytes: path('edit.txt'),
  previousPathBytes: undefined,
  added: 2,
  removed: 1,
  binary: false,
};
const RENAME = {
  status: 'R',
  score: 96,
  previousMode: '100644',
  mode: '100644',
  previousOid: 'c'.repeat(40),
  oid: 'd'.repeat(40),
  pathBytes: path('new name.txt'),
  previousPathBytes: path('old name.txt'),
  added: 1,
  removed: 1,
  binary: false,
};
const ADDED_BINARY = {
  status: 'A',
  score: null,
  previousMode: '000000',
  mode: '100644',
  previousOid: ZERO_OID,
  oid: 'e'.repeat(40),
  pathBytes: path('image.bin'),
  previousPathBytes: undefined,
  added: null,
  removed: null,
  binary: true,
};
const GITLINK = {
  status: 'M',
  score: null,
  previousMode: '160000',
  mode: '160000',
  previousOid: '1'.repeat(40),
  oid: '2'.repeat(40),
  pathBytes: path('vendor'),
  previousPathBytes: undefined,
  added: 1,
  removed: 1,
  binary: false,
};

const projectEntry = (entry) => ({
  ...entry,
  pathBytes: Array.from(entry.pathBytes),
  previousPathBytes: entry.previousPathBytes && Array.from(entry.previousPathBytes),
});

/** mulberry32: a small seeded generator, so every case can be replayed. */
function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Path bytes: 1 to 24 bytes, any value but NUL, weighted towards tab, newline, colon and high bytes. */
function randomPath(random) {
  const special = [TAB, 0x0a, 0x20, 0x3a, 0x2d, 0xff, 0xc3, 0x80];
  const length = 1 + Math.floor(random() * 24);
  return new Uint8Array(
    Array.from({ length }, () =>
      random() < 0.3 ? special[Math.floor(random() * special.length)] : 1 + Math.floor(random() * 255)
    )
  );
}

const MODES = ['100644', '100755', '120000', '160000'];
const pick = (random, values) => values[Math.floor(random() * values.length)];
const randomOid = (random) => Array.from({ length: 40 }, () => '0123456789abcdef'[Math.floor(random() * 16)]).join('');

function randomEntry(random) {
  const status = pick(random, ['A', 'M', 'D', 'R', 'C', 'T']);
  const binary = random() < 0.2;
  const count = () => (binary ? null : Math.floor(random() * 100000));
  const moved = status === 'R' || status === 'C';
  return {
    status,
    score: moved ? Math.floor(random() * 101) : null,
    previousMode: status === 'A' ? '000000' : pick(random, MODES),
    mode: status === 'D' ? '000000' : pick(random, MODES),
    previousOid: status === 'A' ? ZERO_OID : randomOid(random),
    oid: status === 'D' ? ZERO_OID : randomOid(random),
    pathBytes: randomPath(random),
    previousPathBytes: moved ? randomPath(random) : undefined,
    added: count(),
    removed: count(),
    binary,
  };
}

const SEED = Number(globalThis.process?.env?.PLUMBING_FUZZ_SEED ?? 0x2031);
const CASES = 500;

describe('GitDiffTreeDecoder', () => {
  it('decodes an edit, a rename, a binary addition and a gitlink bump', () => {
    const entries = [EDIT, RENAME, ADDED_BINARY, GITLINK];

    expect(GitDiffTreeDecoder.decode(encode(entries)).map(project)).toEqual(entries.map(projectEntry));
  });

  it('decodes a raw path that begins with a colon', () => {
    const entry = { ...EDIT, pathBytes: path(':colon.txt') };

    expect(GitDiffTreeDecoder.decode(encode([entry])).map(project)).toEqual([projectEntry(entry)]);
  });

  it('decodes empty output as no entries', () => {
    expect(GitDiffTreeDecoder.decode(new Uint8Array())).toEqual([]);
  });

  it('refuses numstat records that do not pair with the raw records', () => {
    const output = concat([encodeRaw(EDIT), encodeRaw(RENAME), encodeNumstat(EDIT)]);

    expect(() => GitDiffTreeDecoder.decode(output)).toThrow(GitProtocolError);
  });

  it('refuses a numstat record that names another path than its raw record', () => {
    const output = concat([encodeRaw(EDIT), encodeNumstat({ ...EDIT, pathBytes: path('other.txt') })]);

    expect(() => GitDiffTreeDecoder.decode(output)).toThrow(GitProtocolError);
  });

  it('refuses a status git does not write for two trees', () => {
    const output = encode([{ ...EDIT, status: 'U' }]);

    expect(() => GitDiffTreeDecoder.decode(output)).toThrow(GitProtocolError);
  });

  it('refuses a raw header with a malformed mode or object id', () => {
    expect(() => GitDiffTreeDecoder.decode(encode([{ ...EDIT, mode: '10064' }]))).toThrow(GitProtocolError);
    expect(() => GitDiffTreeDecoder.decode(encode([{ ...EDIT, oid: 'b'.repeat(39) }]))).toThrow(GitProtocolError);
  });

  it('refuses a rename raw record missing its new path', () => {
    const header = ENCODER.encode(`:100644 100644 ${'c'.repeat(40)} ${'d'.repeat(40)} R096`);

    expect(() => GitDiffTreeDecoder.decode(concat([header, nul(), path('old.txt'), nul()]))).toThrow(
      GitProtocolError
    );
  });

  it(`round-trips random records (seed ${SEED}, ${CASES} cases)`, () => {
    const random = generator(SEED);
    const classes = { A: 0, M: 0, D: 0, R: 0, C: 0, T: 0, binary: 0, gitlink: 0, symlink: 0, colon: 0, newline: 0 };
    for (let n = 0; n < CASES; n++) {
      const entries = Array.from({ length: 1 + Math.floor(random() * 5) }, () => randomEntry(random));
      for (const entry of entries) {
        classes[entry.status] += 1;
        classes.binary += entry.binary ? 1 : 0;
        classes.gitlink += [entry.mode, entry.previousMode].includes('160000') ? 1 : 0;
        classes.symlink += [entry.mode, entry.previousMode].includes('120000') ? 1 : 0;
        classes.colon += entry.pathBytes[0] === 0x3a ? 1 : 0;
        classes.newline += entry.pathBytes.includes(0x0a) ? 1 : 0;
      }
      const decoded = GitDiffTreeDecoder.decode(encode(entries));

      expect({ seed: SEED, case: n, entries: decoded.map(project) }).toEqual({
        seed: SEED,
        case: n,
        entries: entries.map(projectEntry),
      });
    }
    // Replay: PLUMBING_FUZZ_SEED=<seed>. Every class must have witnesses.
    expect(Object.entries(classes).filter(([, count]) => count === 0)).toEqual([]);
  });
});
