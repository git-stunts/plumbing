import { z } from 'zod';
import { DEFAULT_MAX_STDERR_SIZE, MAX_COMMAND_TIMEOUT } from './RunnerOptionsSchema.js';

/**
 * Zod schema for opening a long-lived command session.
 *
 * Sessions deliberately have no default timeout. Their owner controls their
 * lifecycle and may opt into a timeout explicitly.
 */
export const SessionRunnerOptionsSchema = z.object({
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  maxStderrBytes: z.number().int().positive().default(DEFAULT_MAX_STDERR_SIZE),
  timeout: z.number().int().positive().max(MAX_COMMAND_TIMEOUT).optional(),
  /**
   * Runs the session with no user configuration (`EnvironmentPolicy.isolate`).
   * Plumbing sets it for its own sessions only; a runner that honours it
   * declares the `isolation` capability.
   */
  isolation: z
    .object({
      gitDir: z.string().min(1),
      objectDirectory: z.string().min(1),
    })
    .strict()
    .optional(),
});

/**
 * @typedef {z.infer<typeof SessionRunnerOptionsSchema>} SessionRunnerOptions
 */
