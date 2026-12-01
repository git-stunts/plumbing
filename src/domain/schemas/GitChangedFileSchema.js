import { z } from 'zod';

const PATH_BYTES = z
  .instanceof(Uint8Array)
  .refine((bytes) => bytes.length > 0 && !bytes.includes(0), {
    message: 'A path is one or more bytes, none of them NUL',
  });

const LINE_COUNT = z.number().int().nonnegative().nullable();
const MODE = z.string().regex(/^[0-7]{6}$/u, 'A mode is six octal digits');
const OID = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u, 'An object id is 40 (SHA-1) or 64 (SHA-256) lowercase hex digits');
const ABSENT_MODE = '000000';
/** The null id of an id's format: as many zeros as the id has digits. */
const absentOid = (oid) => '0'.repeat(oid.length);

/**
 * The statuses `git diff-tree` gives a file between two trees: Added,
 * Modified, Deleted, Renamed, Copied, and a change of Type.
 */
export const CHANGE_STATUSES = Object.freeze(['A', 'M', 'D', 'R', 'C', 'T']);

const moved = (status) => status === 'R' || status === 'C';

/**
 * Zod schema for one file changed between two commits.
 *
 * `status`, `score`, the modes and the object ids are git's raw diff record;
 * the counts are its numstat record. An added file's previous side and a
 * deleted file's new side are git's absent mode (`000000`) and the null id.
 * Both object ids are of the repository's format, SHA-1 or SHA-256, and the
 * null id is that format's. A rename or copy carries its similarity `score`
 * and the previous path, in both forms. A binary file has `null` counts and
 * `binary: true`.
 */
export const GitChangedFileSchema = z
  .object({
    status: z.enum(CHANGE_STATUSES),
    score: z.number().int().min(0).max(100).nullable(),
    previousMode: MODE,
    mode: MODE,
    previousOid: OID,
    oid: OID,
    path: z.string().min(1),
    pathBytes: PATH_BYTES,
    previousPath: z.string().min(1).optional(),
    previousPathBytes: PATH_BYTES.optional(),
    added: LINE_COUNT,
    removed: LINE_COUNT,
    binary: z.boolean(),
  })
  .refine((file) => file.previousOid.length === file.oid.length, {
    message: 'Both object ids are of one format',
  })
  .refine((file) => (file.previousPath === undefined) === (file.previousPathBytes === undefined), {
    message: 'A previous path needs both its text and its bytes',
  })
  .refine((file) => moved(file.status) === (file.previousPathBytes !== undefined), {
    message: 'A rename or copy, and only one, has a previous path',
  })
  .refine((file) => moved(file.status) === (file.score !== null), {
    message: 'A rename or copy, and only one, has a similarity score',
  })
  .refine(
    (file) => file.status !== 'A' || (file.previousMode === ABSENT_MODE && file.previousOid === absentOid(file.oid)),
    { message: 'An added file has no previous mode or object' }
  )
  .refine((file) => file.status !== 'D' || (file.mode === ABSENT_MODE && file.oid === absentOid(file.previousOid)), {
    message: 'A deleted file has no new mode or object',
  })
  .refine(
    (file) =>
      file.binary ? file.added === null && file.removed === null : file.added !== null && file.removed !== null,
    { message: 'A binary file has null counts and any other file has both counts' }
  );
