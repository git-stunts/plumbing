import { z } from 'zod';
import { GitShaSchema } from './GitShaSchema.js';

const PATH_BYTES = z
  .instanceof(Uint8Array)
  .refine((bytes) => bytes.length > 0 && !bytes.includes(0), {
    message: 'A path is one or more bytes, none of them NUL',
  });

/**
 * Zod schema for one merge-tree answer.
 *
 * A clean merge names its tree. A conflicted merge names its tree and the
 * conflicted paths, which may be none (a directory-rename split names no
 * single path).
 */
export const GitMergeResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('clean'), tree: GitShaSchema }).strict(),
  z
    .object({
      kind: z.literal('conflicted'),
      tree: GitShaSchema,
      pathBytes: z.array(PATH_BYTES),
    })
    .strict(),
]);
