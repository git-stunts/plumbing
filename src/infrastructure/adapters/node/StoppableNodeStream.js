/**
 * @fileoverview A Node.js stream view of a child's output pipe that a deadline can end
 */

import { PassThrough } from 'node:stream';

/**
 * Wraps one output pipe of a child process.
 *
 * A helper the child started can inherit the pipe and hold it open after the
 * child is gone. Destroying the pipe itself would surface to a reader as a
 * premature close; `stop()` instead ends the view cleanly, after the bytes
 * already passed through, and destroys the source.
 */
export default class StoppableNodeStream {
  /**
   * @param {import('node:stream').Readable} source
   */
  constructor(source) {
    this._source = source;
    this._stopped = false;
    /** The stream consumers read. */
    this.stream = new PassThrough();
    source.pipe(this.stream);
    source.once('error', (error) => this.stream.destroy(error));
    // A consumer that abandons the view releases the pipe, as destroying the
    // pipe itself would, so the child sees a closed pipe and stops writing.
    this.stream.once('close', () => {
      if (!source.readableEnded) {
        source.destroy();
      }
    });
  }

  /**
   * Ends the view and releases the source pipe. Repeated calls are harmless.
   */
  stop() {
    if (this._stopped) {
      return;
    }
    this._stopped = true;
    this._source.unpipe(this.stream);
    this._source.destroy();
    if (!this.stream.writableEnded) {
      this.stream.end();
    }
  }
}
