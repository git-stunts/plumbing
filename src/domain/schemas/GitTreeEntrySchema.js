import { z } from 'zod';
import { GitShaSchema } from './GitShaSchema.js';
import { GitFileModeSchema } from './GitFileModeSchema.js';
import { GitTreePathSchema } from './GitTreePathSchema.js';

/**
 * Zod schema for GitTreeEntry validation.
 */
export const GitTreeEntrySchema = z.object({
  mode: GitFileModeSchema,
  sha: GitShaSchema,
  path: GitTreePathSchema
});
