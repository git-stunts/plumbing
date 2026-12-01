import { z } from 'zod';

/**
 * Zod schema for the path (name) of one tree entry.
 *
 * `git mktree` reads one entry per line, so a newline in a path would end the
 * line early and git would read the rest as another entry, and a NUL byte
 * would end the name git keeps. Neither is accepted (git-stunts/plumbing#84).
 */
export const GitTreePathSchema = z.string()
  .min(1)
  .regex(/^[^\n\0]*$/u, 'A tree entry path cannot contain a newline or a NUL byte');
