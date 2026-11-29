import { z } from 'zod';

const PATH_BYTES = z
  .instanceof(Uint8Array)
  .refine((bytes) => bytes.length > 0 && !bytes.includes(0), {
    message: 'A path is one or more bytes, none of them NUL',
  });

const LINE_COUNT = z.number().int().nonnegative().nullable();

/**
 * Zod schema for one file changed between two commits.
 *
 * `path` is the path decoded as UTF-8 (an invalid sequence becomes U+FFFD);
 * `pathBytes` is the exact path git named. A rename carries the previous path
 * in both forms. A binary file has `null` counts and `binary: true`.
 */
export const GitChangedFileSchema = z
  .object({
    path: z.string().min(1),
    pathBytes: PATH_BYTES,
    previousPath: z.string().min(1).optional(),
    previousPathBytes: PATH_BYTES.optional(),
    added: LINE_COUNT,
    removed: LINE_COUNT,
    binary: z.boolean(),
  })
  .refine((file) => (file.previousPath === undefined) === (file.previousPathBytes === undefined), {
    message: 'A previous path needs both its text and its bytes',
  })
  .refine(
    (file) =>
      file.binary
        ? file.added === null && file.removed === null
        : file.added !== null && file.removed !== null,
    { message: 'A binary file has null counts and any other file has both counts' }
  );
