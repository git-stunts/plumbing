/**
 * @fileoverview A Node.js stream view of a child's output pipe that is always drained
 */

import { PassThrough } from 'node:stream';
import OutputEnding from '../../OutputEnding.js';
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
 *   operating-system pipe would be. When the last reader removes its `data`
 *   or `readable` listener, the pipe resumes and the rest of the output is
 *   kept as for nobody reading, up to `maxUnreadBytes`.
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
    this._ignoreError = () => {};
    this.stream.on('error', this._ignoreError);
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
    // A pipe may be destroyed before it emits 'end', including before we
    // attach. Never turn that into a successful answer (plumbing#97).
    const onClose = () => {
      if (source.readableEnded) {
        this._endView();
      } else if (!this._viewEnded) {
        this._failView(source.errored ?? OutputEnding.closedEarly());
      }
    };
    if (source.closed || source.destroyed) {
      onClose();
    } else {
      source.once('close', onClose);
    }
    // A reader that leaves while the pipe is paused for it would hold the pipe
    // paused for good: 'drain' needs a reader (git-stunts/plumbing#35).
    // Streams on Node 20 do not emit 'removeListener', so the view's own
    // removal methods are wrapped instead; once() removes through them too.
    this._onDrain = null;
    // Set when the view was paused because its last flowing reader left; the
    // next data reader resumes it.
    this._pausedForNobody = false;
    this._onViewClose = () => {
      if (!this._viewEnded) {
        // The reader abandoned the view.
        this._viewEnded = true;
        this._release();
      }
    };
    this.stream.once('close', this._onViewClose);
    this._watchReaders();
  }

  /**
   * Ends the view and releases the pipe. Repeated calls are harmless.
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
      if (!view.write(chunk) && !this._onDrain) {
        this._source.pause();
        this._onDrain = () => {
          this._onDrain = null;
          this._source.resume();
        };
        view.once('drain', this._onDrain);
      }
      return;
    }
    if (view.readableLength + view.writableLength + chunk.length > this._maxUnreadBytes) {
      this._failView(new UnreadOutputLimitError(this._maxUnreadBytes, 'StoppableNodeStream'));
      return;
    }
    view.write(chunk);
  }

  /**
   * Watches readers come and go on the view. Streams on Node 20 do not emit
   * 'removeListener', so the view's own methods are wrapped; once() adds and
   * removes through them too.
   *
   * - After a `data` or `readable` listener is removed, `_readerLeft()` runs.
   * - `removeAllListeners()` keeps plumbing's own listeners: the `error`
   *   listener that stops a failed view from becoming an uncaught error, the
   *   `close` listener that releases the pipe, and a pending `drain`.
   * - A `data` listener added to a view paused for nobody resumes it. `on`,
   *   `addListener` and `prependListener` are wrapped; `once`, `pipe` and
   *   `prependOnceListener` add through them. A view nobody has read yet is
   *   left to Node: `on` starts it flowing, `prependListener` does not.
   * @private
   */
  _watchReaders() {
    const view = this.stream;
    const { on, prependListener, removeListener, removeAllListeners } = view;
    const watched = (event) => event === undefined || event === 'data' || event === 'readable';
    view.removeListener = (event, listener) => {
      removeListener.call(view, event, listener);
      if (watched(event)) {
        this._readerLeft();
      }
      return view;
    };
    view.off = view.removeListener;
    view.removeAllListeners = (...args) => {
      removeAllListeners.apply(view, args);
      this._restoreOwnListeners();
      if (watched(args[0])) {
        this._readerLeft();
      }
      return view;
    };
    view.on = (event, listener) => {
      on.call(view, event, listener);
      this._readerJoined(event);
      return view;
    };
    view.addListener = view.on;
    view.prependListener = (event, listener) => {
      prependListener.call(view, event, listener);
      this._readerJoined(event);
      return view;
    };
  }

  /**
   * Runs after a listener was added to the view. A `data` listener resumes a
   * view paused because its last reader left; Node itself would leave it
   * paused. Any other event, or a view not paused for nobody, is left alone.
   * @private
   */
  _readerJoined(event) {
    if (event === 'data' && this._pausedForNobody) {
      this._pausedForNobody = false;
      this.stream.resume();
    }
  }

  /**
   * Puts back plumbing's own view listeners that `removeAllListeners()` took.
   * @private
   */
  _restoreOwnListeners() {
    const view = this.stream;
    const has = (event, listener) => view.rawListeners(event).some((l) => l === listener || l.listener === listener);
    if (!has('error', this._ignoreError)) {
      view.on('error', this._ignoreError);
    }
    if (!has('close', this._onViewClose)) {
      view.once('close', this._onViewClose);
    }
    if (this._onDrain && !has('drain', this._onDrain)) {
      view.once('drain', this._onDrain);
    }
  }

  /**
   * Runs after a reader removed a listener. When no reader is left, a view
   * still flowing is paused, so output is not emitted to nobody, and a pipe
   * paused for the reader is resumed. The rest of the output then goes to the
   * bounded buffer, as output nobody reads does.
   * @private
   */
  _readerLeft() {
    const view = this.stream;
    if (view.destroyed || view.listenerCount('data') > 0 || view.listenerCount('readable') > 0) {
      return;
    }
    if (view.readableFlowing === true) {
      view.pause();
      this._pausedForNobody = true;
    }
    if (this._onDrain) {
      view.off('drain', this._onDrain);
      this._onDrain = null;
      this._source.resume();
    }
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
