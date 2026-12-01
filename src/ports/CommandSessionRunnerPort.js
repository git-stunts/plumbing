/**
 * @fileoverview Optional duplex command-session port definition
 */

/**
 * @typedef {import('./SessionRunnerOptionsSchema.js').SessionRunnerOptions} SessionRunnerOptions
 * @typedef {import('./SessionRunnerResultSchema.js').SessionRunnerResult} SessionRunnerResult
 */

/**
 * The capability a session runner declares, in `sessionRunner.capabilities`,
 * when it applies `options.isolation` (see `EnvironmentPolicy.isolate`).
 * Plumbing opens an isolated session only on a runner that declares it.
 */
export const SESSION_ISOLATION = 'isolation';

/**
 * @callback CommandSessionRunner
 * @param {SessionRunnerOptions} options
 * @returns {Promise<SessionRunnerResult>}
 */
