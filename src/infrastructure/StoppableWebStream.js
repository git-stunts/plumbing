/**
 * @fileoverview A Web stream view of a child's output pipe that is always drained
 */

import UnreadOutputLimitError from '../domain/errors/UnreadOutputLimitError.js';
import { DEFAULT_MAX_BUFFER_SIZE } from '../ports/RunnerOptionsSchema.js';

/**
 * Bytes a reader may fall behind before the view stops reading its pipe.
 */
export const DEFAULT_READ_AHEAD_BYTES = 64 * 1024;

/**
 * Wraps one output pipe of a child process so that completion never waits on
 * output nobody reads (git-stunts/plumbing#29).
 *
 * - While nobody holds a reader, the pipe is read continuously into the view,
 *   up to `maxUnreadBytes`. Beyond that the view fails with
 *   `UnreadOutputLimitError` and the rest of the pipe is read and discarded, so
 *   the process still finishes.
 * - While a reader holds the view, it reads at its own pace: the pipe is read
 *   only `readAheadBytes` ahead of it, as an operating-system pipe would be.
 * - `stop()` ends the view after the bytes already queued and releases the
 *   pipe, so a pipe held open by a helper never holds the caller.
 * - `cancel()` by the reader releases the pipe too, so the child sees a closed
 *   pipe, as before.
 *
 * `drained` settles when the pipe has ended or been released.
 */
/** How often a parked pump checks whether its reader let go of the view. */
const LOCK_RECHECK_MS = 50;

export default class StoppableWebStream {
  /**
   * @param {ReadableStream<Uint8Array>} source
   * @param {Object} [options]
   * @param {number} [options.readAheadBytes=DEFAULT_READ_AHEAD_BYTES]
   * @param {number} [options.maxUnreadBytes=DEFAULT_MAX_BUFFER_SIZE]
   */
  constructor(
    source,
    { readAheadBytes = DEFAULT_READ_AHEAD_BYTES, maxUnreadBytes = DEFAULT_MAX_BUFFER_SIZE } = {}
  ) {
    this._reader = source.getReader();
    this._readAheadBytes = readAheadBytes;
    this._maxUnreadBytes = maxUnreadBytes;
    this._viewEnded = false;
    this._released = false;
    this._wake = null;
    this._controller = null;
    /** Settles when the pipe has ended or been released. */
    this.drained = new Promise((resolve) => {
      this._resolveDrained = resolve;
    });
    /** The stream consumers read. */
    this.stream = new ReadableStream(
      {
        start: (controller) => {
          this._controller = controller;
        },
        pull: () => {
          this._wakePump();
        },
        cancel: () => {
          this._viewEnded = true;
          this._release();
        },
      },
      { highWaterMark: readAheadBytes, size: (chunk) => chunk?.byteLength ?? 1 }
    );
    void this._pump();
  }

  /**
   * Ends the view after its queued bytes and releases the pipe.
   * Repeated calls are harmless.
   */
  stop() {
    this._endView();
    this._release();
  }

  /** Fail a pending or future read, then release the pipe even if the view already ended. */
  fail(error) {
    this._failView(error);
    this._release();
  }

  /** @private */
  _unreadBytes() {
    return this._readAheadBytes - (this._controller.desiredSize ?? 0);
  }

  /** @private */
  async _pump() {
    try {
      while (!this._released) {
        if (!this._viewEnded && this.stream.locked && this._controller.desiredSize <= 0) {
          // A reader pulls to wake this. A reader that releases its lock instead
          // (a for-await loop that breaks) sends no event, so the lock is also
          // rechecked while parked: once nobody holds the view, the pipe is
          // drained into the bounded buffer again and git cannot block on it.
          await new Promise((resolve) => {
            const recheck = setInterval(() => {
              if (!this.stream.locked || this._released || this._viewEnded) {
                clearInterval(recheck);
                resolve();
              }
            }, LOCK_RECHECK_MS);
            const settle = resolve;
            this._wake = () => {
              clearInterval(recheck);
              settle();
            };
          });
          continue;
        }
        const chunk = await this._reader.read();
        if (chunk.done) {
          break;
        }
        this._accept(chunk.value);
      }
      this._endView();
    } catch (error) {
      this._failView(error);
    } finally {
      this._released = true;
      this._resolveDrained();
    }
  }

  /** @private */
  _accept(bytes) {
    if (this._viewEnded) {
      return;
    }
    if (!this.stream.locked && this._unreadBytes() + bytes.byteLength > this._maxUnreadBytes) {
      this._failView(new UnreadOutputLimitError(this._maxUnreadBytes, 'StoppableWebStream'));
      return;
    }
    this._controller.enqueue(bytes);
  }

  /** @private */
  _endView() {
    if (this._viewEnded) {
      return;
    }
    this._viewEnded = true;
    try {
      this._controller.close();
    } catch {
      // The reader may already have cancelled the view.
    }
  }

  /** @private */
  _failView(error) {
    if (this._viewEnded) {
      return;
    }
    this._viewEnded = true;
    try {
      this._controller.error(error);
    } catch {
      // The reader may already have cancelled the view.
    }
  }

  /** @private */
  _release() {
    if (!this._released) {
      this._released = true;
      this._reader.cancel().catch(() => {});
    }
    this._wakePump();
  }

  /** @private */
  _wakePump() {
    const wake = this._wake;
    this._wake = null;
    wake?.();
  }
}
