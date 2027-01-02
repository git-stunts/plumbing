/**
 * @fileoverview Universal wrapper for Node.js and Web Streams
 */

import { DEFAULT_MAX_BUFFER_SIZE } from '../ports/RunnerOptionsSchema.js';
import OutputEnding from './OutputEnding.js';
import { nodeChunks } from './adapters/node/NodeReadable.js';

const ENCODER = new TextEncoder();

/**
 * GitStream provides a unified interface for consuming command output
 * across Node.js, Bun, and Deno runtimes.
 */
export default class GitStream {
  /**
   * @param {ReadableStream|import('node:stream').Readable} stream
   * @param {Promise<{code: number|null, stderr: string}>} [exitPromise]
   */
  constructor(stream, exitPromise = Promise.resolve({ code: 0, stderr: '' })) {
    this._stream = stream;
    this.finished = exitPromise;
    this._consumed = false;
    this._destroyed = false;
  }

  /**
   * Returns a reader compatible with the Web Streams API.
   * Favor native async iteration for Node.js streams to avoid manual listener management.
   * @returns {{read: function(): Promise<{done: boolean, value: any}>, releaseLock: function(): void}}
   */
  getReader() {
    if (typeof this._stream.getReader === 'function') {
      return this._stream.getReader();
    }

    const it = this.#nodeChunks();
    return {
      read: () => it.next(),
      releaseLock: () => {}
    };
  }

  /**
   * A premature close is normal only when our caller cancelled the stream.
   * Some runtimes return done for a stream destroyed before the first read;
   * check its end state as well as the iterator's rejection.
   * @private
   */
  async *#nodeChunks() {
    const source = this._stream;
    try {
      yield* nodeChunks(source);
    } catch (error) {
      if (source.errored) {
        throw source.errored;
      }
      if (error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        throw error;
      }
      if (!this._destroyed) {
        throw OutputEnding.closedEarly(error);
      }
      return;
    }
    if (source.destroyed && source.readableEnded === false && !this._destroyed) {
      throw source.errored ?? OutputEnding.closedEarly();
    }
  }

  /**
   * Collects the entire stream into a Uint8Array or string, with a safety limit on bytes.
   * Uses an array of chunks to avoid redundant allocations.
   * @param {Object} options
   * @param {number} [options.maxBytes=DEFAULT_MAX_BUFFER_SIZE]
   * @param {boolean} [options.asString=false] - Whether to decode the final buffer to a string.
   * @param {string} [options.encoding='utf-8'] - The encoding to use if asString is true.
   * @returns {Promise<Uint8Array|string>}
   * @throws {Error} If maxBytes is exceeded.
   */
  async collect(options = {}) {
    const { output, deadline } = await this.#buffer(options);
    if (deadline) {
      throw deadline;
    }
    return output;
  }

  /**
   * Keep a prefix only as evidence for the command's timeout classifier.
   * A reader of collect() never gets the prefix as a successful answer.
   * @internal
   */
  static async collectCommand(stream, options) {
    const { output, deadline } = await stream.#buffer(options);
    const result = await stream.finished;
    if (deadline && result.timedOut !== true) {
      throw deadline;
    }
    return { stdout: output, result };
  }

  /** @private */
  async #buffer({ maxBytes = DEFAULT_MAX_BUFFER_SIZE, asString = false, encoding = 'utf-8' }) {
    const chunks = [];
    let totalBytes = 0;
    let deadline;
    try {
      for await (const chunk of this) {
        const bytes = chunk instanceof Uint8Array ? chunk : ENCODER.encode(String(chunk));
        if (totalBytes + bytes.length > maxBytes) {
          throw new Error(`Buffer limit exceeded: ${maxBytes} bytes`);
        }
        chunks.push(bytes);
        totalBytes += bytes.length;
      }
    } catch (error) {
      if (!OutputEnding.isDeadline(error)) {
        throw error;
      }
      deadline = error;
    } finally {
      await this.destroy();
    }

    const result = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return { output: asString ? new TextDecoder(encoding).decode(result) : result, deadline };
  }

  /**
   * Implements the Async Iterable protocol
   */
  async *[Symbol.asyncIterator]() {
    if (this._consumed) {
      throw new Error('Stream has already been consumed');
    }
    this._consumed = true;

    try {
      // Favor native async iterator if available (Node 10+, Deno, Bun)
      if (typeof this._stream[Symbol.asyncIterator] === 'function') {
        yield* typeof this._stream.getReader === 'function' ? this._stream : this.#nodeChunks();
        return;
      }

      // Fallback to reader-based iteration
      const reader = this.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    } finally {
      await this.destroy();
    }
  }

  /**
   * Closes the underlying stream and releases resources.
   * @returns {Promise<void>}
   */
  async destroy() {
    if (this._destroyed) {return;}
    this._destroyed = true;

    try {
      if (typeof this._stream.destroy === 'function') {
        this._stream.destroy();
      } else if (typeof this._stream.cancel === 'function') {
        await this._stream.cancel();
      }
    } catch {
      // Ignore errors during destruction
    }
  }
}