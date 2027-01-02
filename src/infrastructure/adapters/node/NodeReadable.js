/**
 * An emitClose:false readable can be destroyed without sending *any* event.
 * Even its native iterator may then wait forever. The public closed flag
 * settles that case. The Node state bit is only a fast path: if unavailable,
 * keep checking the public flag while the operation is pending.
 */
const CLOSE_RECHECK_MS = 10;

function needsCloseCheck(source) {
  return typeof source.closed === 'boolean' && source._readableState?.emitClose !== true;
}

/** Wake a pending operation even when the source omits the close event. */
export function untilClose(source, operation, onClose) {
  if (!needsCloseCheck(source)) {
    return operation;
  }
  let check;
  const closed = new Promise((resolve) => {
    check = setInterval(() => {
      if (source.closed) {
        resolve();
      }
    }, CLOSE_RECHECK_MS);
  });
  return Promise.race([operation, closed.then(onClose)]).finally(() => clearInterval(check));
}

/**
 * Keep the native iterator's backpressure, error and return behavior. A
 * silent close also exits the loop so the caller can check readableEnded.
 */
export function nodeChunks(source) {
  if (!needsCloseCheck(source)) {
    return source;
  }
  const iterator = source[Symbol.asyncIterator]();
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => untilClose(source, iterator.next(), () => ({ done: true })),
    return: iterator.return?.bind(iterator),
    throw: iterator.throw?.bind(iterator),
  };
}
