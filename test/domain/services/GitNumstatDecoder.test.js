import GitNumstatDecoder from '../../../src/domain/services/GitNumstatDecoder.js';
import GitProtocolError from '../../../src/domain/errors/GitProtocolError.js';

// Small: pure decoding, no process or filesystem.
// Oracle: git's documented `--numstat -z` format (git-diff-tree(1), "Other
// diff formats"): `added TAB removed TAB path NUL`, and for a rename or copy
// `added TAB removed TAB NUL old-path NUL new-path NUL`; a binary file counts
// `-` for both. The encoder below writes that format independently of the
// decoder under test.
const ENCODER = new TextEncoder();
const TAB = 0x09;
const NUL = 0x00;

function concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Writes one record in git's -z numstat format. */
function encode({ pathBytes, previousPathBytes, added, removed }) {
  const counts = ENCODER.encode(`${added ?? '-'}\t${removed ?? '-'}\t`);
  if (previousPathBytes === undefined) {
    return concat([counts, pathBytes, new Uint8Array([NUL])]);
  }
  return concat([counts, new Uint8Array([NUL]), previousPathBytes, new Uint8Array([NUL]), pathBytes, new Uint8Array([NUL])]);
}

const project = (file) => ({
  pathBytes: Array.from(file.pathBytes),
  previousPathBytes: file.previousPathBytes && Array.from(file.previousPathBytes),
  added: file.added,
  removed: file.removed,
  binary: file.binary,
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

/** Path bytes: 1 to 24 bytes, any value but NUL, weighted towards tab, newline and high bytes. */
function randomPath(random) {
  const special = [TAB, 0x0a, 0x20, 0x2d, 0xff, 0xc3, 0x80];
  const length = 1 + Math.floor(random() * 24);
  return new Uint8Array(
    Array.from({ length }, () =>
      random() < 0.3
        ? special[Math.floor(random() * special.length)]
        : 1 + Math.floor(random() * 255)
    )
  );
}

function randomEntry(random) {
  const binary = random() < 0.2;
  const count = () => (binary ? null : Math.floor(random() * 100000));
  return {
    pathBytes: randomPath(random),
    previousPathBytes: random() < 0.3 ? randomPath(random) : undefined,
    added: count(),
    removed: count(),
    binary,
  };
}

const SEED = Number(globalThis.process?.env?.PLUMBING_FUZZ_SEED ?? 0x2028);
const CASES = 500;

describe('GitNumstatDecoder', () => {
  it('decodes an edit, a rename and a binary record', () => {
    const output = concat([
      ENCODER.encode('2\t1\tedit.txt\0'),
      ENCODER.encode('1\t1\t\0old name.txt\0new name.txt\0'),
      ENCODER.encode('-\t-\timage.bin\0'),
    ]);

    expect(GitNumstatDecoder.decode(output).map(project)).toEqual([
      { pathBytes: Array.from(ENCODER.encode('edit.txt')), previousPathBytes: undefined, added: 2, removed: 1, binary: false },
      {
        pathBytes: Array.from(ENCODER.encode('new name.txt')),
        previousPathBytes: Array.from(ENCODER.encode('old name.txt')),
        added: 1,
        removed: 1,
        binary: false,
      },
      { pathBytes: Array.from(ENCODER.encode('image.bin')), previousPathBytes: undefined, added: null, removed: null, binary: true },
    ]);
  });

  it('keeps a tab inside a path as part of the path', () => {
    const [file] = GitNumstatDecoder.decode(ENCODER.encode('1\t0\ta\tb.txt\0'));

    expect(Array.from(file.pathBytes)).toEqual(Array.from(ENCODER.encode('a\tb.txt')));
  });

  it('decodes a path that is not UTF-8 losslessly in its bytes', () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    const [file] = GitNumstatDecoder.decode(concat([ENCODER.encode('1\t0\t'), latin1, new Uint8Array([NUL])]));

    expect(Array.from(file.pathBytes)).toEqual(Array.from(latin1));
  });

  it('decodes empty output as no entries', () => {
    expect(GitNumstatDecoder.decode(new Uint8Array())).toEqual([]);
  });

  it('refuses a record with no terminating NUL', () => {
    expect(() => GitNumstatDecoder.decode(ENCODER.encode('1\t0\tedit.txt'))).toThrow(GitProtocolError);
  });

  it('refuses a rename record missing its new path', () => {
    expect(() => GitNumstatDecoder.decode(ENCODER.encode('1\t0\t\0old.txt\0'))).toThrow(GitProtocolError);
  });

  it('refuses a count that is not a number or a dash', () => {
    expect(() => GitNumstatDecoder.decode(ENCODER.encode('x\t0\tedit.txt\0'))).toThrow(GitProtocolError);
  });

  it('refuses a record with one binary count and one line count', () => {
    expect(() => GitNumstatDecoder.decode(ENCODER.encode('-\t3\tedit.txt\0'))).toThrow(GitProtocolError);
  });

  it(`round-trips random path bytes and records (seed ${SEED}, ${CASES} cases)`, () => {
    const random = generator(SEED);
    const classes = { rename: 0, binary: 0, tab: 0, newline: 0, highByte: 0 };
    for (let n = 0; n < CASES; n++) {
      const entries = Array.from({ length: 1 + Math.floor(random() * 5) }, () => randomEntry(random));
      for (const entry of entries) {
        const paths = [entry.pathBytes, entry.previousPathBytes ?? new Uint8Array()];
        classes.rename += entry.previousPathBytes ? 1 : 0;
        classes.binary += entry.binary ? 1 : 0;
        classes.tab += paths.some((p) => p.includes(TAB)) ? 1 : 0;
        classes.newline += paths.some((p) => p.includes(0x0a)) ? 1 : 0;
        classes.highByte += paths.some((p) => p.some((byte) => byte >= 0x80)) ? 1 : 0;
      }
      const decoded = GitNumstatDecoder.decode(concat(entries.map(encode)));

      expect({ seed: SEED, case: n, entries: decoded.map(project) }).toEqual({
        seed: SEED,
        case: n,
        entries: entries.map(project),
      });
    }
    // Replay: PLUMBING_FUZZ_SEED=<seed>. Every class must have witnesses.
    expect(Object.values(classes).every((count) => count > 0)).toBe(true);
  });
});
