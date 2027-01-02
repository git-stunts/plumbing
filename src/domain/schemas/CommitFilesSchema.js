import { z } from 'zod';

/** Checks the file list after the caller's collection has been read once. */
export const CommitFilesSchema = z.custom(
  (files) => Array.isArray(files) && files.length > 0,
  'files must contain at least one file'
);
