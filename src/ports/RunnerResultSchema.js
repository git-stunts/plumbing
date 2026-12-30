import { z } from 'zod';

/**
 * Zod schema for the result returned by a CommandRunner.
 */
export const RunnerResultSchema = z.object({
  stdoutStream: z.any().optional(), // ReadableStream (Web) or Readable (Node)
  exitPromise: z.instanceof(Promise), // Resolves to {code, stderr} when process ends; code is null without an exit code
});

/**
 * @typedef {z.infer<typeof RunnerResultSchema>} RunnerResult
 */
