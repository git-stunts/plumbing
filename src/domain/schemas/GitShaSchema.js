import { z } from 'zod';

/**
 * The length of an object id in each object format git supports.
 */
export const OBJECT_ID_LENGTHS = Object.freeze({ sha1: 40, sha256: 64 });

/**
 * Zod schema for GitSha validation: a SHA-1 (40 hex digits) or SHA-256
 * (64 hex digits) object id, lowercased.
 */
export const GitShaSchema = z.string()
  .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
  .transform(val => val.toLowerCase());

/**
 * Zod schema for GitSha object structure.
 */
export const GitShaObjectSchema = z.object({
  sha: GitShaSchema
});
