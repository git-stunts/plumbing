import { z } from 'zod';

/**
 * Default timeout for shell commands in milliseconds.
 */
export const DEFAULT_COMMAND_TIMEOUT = 120000;

/**
 * Longest timeout for shell commands and sessions in milliseconds, about 24.8
 * days: the longest delay a JavaScript timer can wait. Node fires a longer one
 * after 1 ms.
 */
export const MAX_COMMAND_TIMEOUT = 2_147_483_647;

/**
 * Default maximum size for command output buffer in bytes (10MB).
 */
export const DEFAULT_MAX_BUFFER_SIZE = 10 * 1024 * 1024;

/**
 * Default maximum size for stderr buffer in bytes (1MB).
 */
export const DEFAULT_MAX_STDERR_SIZE = 1024 * 1024;

/**
 * Zod schema for CommandRunner options.
 */
export const RunnerOptionsSchema = z.object({
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string().optional(),
  input: z.union([z.string(), z.instanceof(Uint8Array)]).optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeout: z.number().int().positive().max(MAX_COMMAND_TIMEOUT).optional().default(DEFAULT_COMMAND_TIMEOUT),
});

/**
 * @typedef {z.infer<typeof RunnerOptionsSchema>} RunnerOptions
 */
