/**
 * @fileoverview A Node.js stream view of a child's output pipe that is always drained
 */

import { PassThrough } from 'node:stream';
import UnreadOutputLimitError from '../../../domain/errors/UnreadOutputLimitError.js';
import { DEFAULT_MAX_BUFFER_SIZE } from '../../../ports/RunnerOptionsSchema.js';

/**
 * Wraps one output pipe of a child process so that completion never waits on
 * output nobody reads (git-stunts/plumbing#29).
 *
 * - While nobody reads the view (no `data` or `readable` listener, not
 *   flowing), the pipe is read continuously into it, up to `maxUnreadBytes`.
 *   Beyond that the view is destroyed with `UnreadOutputLimitError` and the
 *   rest of the pipe is read and discarded, so the process still finishes.
 * - While someone reads it, the pipe is paused whenever the view is full, as an
 *   operating-system pipe would be.
 * - `stop()` ends the view cleanly, after the bytes already passed through, and
 *   destroys the pipe, so a pipe held open by a helper never holds the caller.
 *   Destroying the pipe itself would surface to a reader as a premature close.
 * - A reader that destroys the view releases the pipe, so the child sees a
 *   closed pipe, as before.
 *
 * `drained` settles when the pipe has closed.
 */
export default class StoppableNodeStream {
  /**
   * @param {import('node:stream').Readable} source
   * @param {Object} [options]
   * @param {number} [options.maxUnreadBytes=DEFAULT_MAX_BUFFER_SIZE]
   */
  constructor(source, { maxUnreadBytes = DEFAULT_MAX_BUFFER_SIZE } = {}) {
    this._source = source;
    this._maxUnreadBytes = maxUnreadBytes;
    this._viewEnded = false;
    /** The stream consumers read. */
    this.stream = new PassThrough();
    // A view that fails while nobody reads it reports the error to its next
    // reader, not as an uncaught 'error' event.
    this.stream.on('error', () => {});
    /** Settles when the pipe has closed. */
    this.drained = new Promise((resolve) => {
      if (source.closed || source.destroyed) {
        resolve();
        return;
      }
      // Settle on the source's end as well as its close: a stream created with
      // emitClose: false ends without ever emitting 'close'.
      source.once('close', resolve);
      source.once('end', resolve);
      source.once('error', resolve);
    });
    source.on('data', (chunk) => this._accept(chunk));
    source.once('end', () => this._endView());
    source.once('error', (error) => this._failView(error));
    // A source destroyed without 'end' or 'error' still ends the view, so a
    // reader is never left waiting on a pipe that has gone.
    source.once('close', () => this._endView());
    this.stream.once('close', () => {
      if (!this._viewEnded) {
        // The reader abandoned the view.
        this._viewEnded = true;
        this._release();
      }
    });
  }

  /**
   * Ends the view and releases the pipe. Repeated calls are harmless.
   */
  stop() {
    this._endView();
    this._release();
  }

  /** @private */
  _reading() {
    const view = this.stream;
    return (
      view.readableFlowing === true ||
      view.listenerCount('data') > 0 ||
      view.listenerCount('readable') > 0
    );
  }

  /** @private */
  _accept(chunk) {
    if (this._viewEnded) {
      return;
    }
    const view = this.stream;
    if (this._reading()) {
      if (!view.write(chunk)) {
        this._source.pause();
        view.once('drain', () => this._source.resume());
      }
      return;
    }
    if (view.readableLength + view.writableLength + chunk.length > this._maxUnreadBytes) {
      this._failView(new UnreadOutputLimitError(this._maxUnreadBytes, 'StoppableNodeStream'));
      return;
    }
    view.write(chunk);
  }

  /** @private */
  _endView() {
    if (this._viewEnded) {
      return;
    }
    this._viewEnded = true;
    if (!this.stream.writableEnded && !this.stream.destroyed) {
      this.stream.end();
    }
  }

  /** @private */
  _failView(error) {
    if (this._viewEnded) {
      return;
    }
    this._viewEnded = true;
    this._source.resume();
    this.stream.destroy(error);
  }

  /** @private */
  _release() {
    if (!this._source.destroyed) {
      this._source.destroy();
    }
  }
}
