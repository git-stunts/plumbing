/**
 * @fileoverview A Web stream view of a child's output pipe that a deadline can end
 */

/**
 * Bytes read ahead of the consumer, like an operating-system pipe buffer, so a
 * short output reaches its end even when nobody is reading yet.
 */
export const DEFAULT_READ_AHEAD_BYTES = 64 * 1024;

/**
 * Wraps one output pipe of a child process.
 *
 * A helper the child started (a remote helper, a hook, a pager) inherits the
 * pipe and can hold it open after the child is gone. `stop()` ends the view
 * cleanly, after the bytes already queued, and cancels the source, so a pipe
 * held by any process never holds the reader past a deadline.
 */
export default class StoppableWebStream {
  /**
   * @param {ReadableStream<Uint8Array>} source
   * @param {Object} [options]
   * @param {number} [options.readAheadBytes=DEFAULT_READ_AHEAD_BYTES]
   */
  constructor(source, { readAheadBytes = DEFAULT_READ_AHEAD_BYTES } = {}) {
    this._reader = source.getReader();
    this._done = false;
    this._controller = null;
    /** Settles when the source has ended, was cancelled, or was stopped. */
    this.drained = new Promise((resolve) => {
      this._resolveDrained = resolve;
    });
    /** The stream consumers read. */
    this.stream = new ReadableStream(
      {
        start: (controller) => {
          this._controller = controller;
        },
        pull: async (controller) => {
          let chunk;
          try {
            chunk = await this._reader.read();
          } catch (error) {
            if (!this._done) {
              this._finish();
              controller.error(error);
            }
            return;
          }
          if (this._done) {
            return;
          }
          if (chunk.done) {
            this._finish();
            controller.close();
            return;
          }
          controller.enqueue(chunk.value);
        },
        cancel: async (reason) => {
          this._finish();
          await this._reader.cancel(reason).catch(() => {});
        },
      },
      { highWaterMark: readAheadBytes, size: (chunk) => chunk?.byteLength ?? 1 }
    );
  }

  /**
   * Ends the view after its queued bytes and releases the source pipe.
   * Repeated calls are harmless.
   */
  stop() {
    if (this._done) {
      return;
    }
    this._finish();
    try {
      this._controller.close();
    } catch {
      // The consumer may already have cancelled the view.
    }
    this._reader.cancel().catch(() => {});
  }

  /** @private */
  _finish() {
    this._done = true;
    this._resolveDrained();
  }
}
