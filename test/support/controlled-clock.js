/**
 * Replaces the two sources of time that ExecutionOrchestrator reads,
 * `performance.now()` and `setTimeout()`, so a test decides when each attempt
 * ends and when each backoff timer wakes. It works on Node, Bun and Deno,
 * whose test runners share no fake-timer API. Call `restore()` after the test.
 */
export default class ControlledClock {
  constructor() {
    this.now = 0;
    /** How long after its delay a timer wakes. */
    this.timerLateness = 0;
    /** The delay each timer was asked for, in order. */
    this.delays = [];
    this._ownNow = Object.getOwnPropertyDescriptor(performance, 'now');
    this._setTimeout = globalThis.setTimeout;

    Object.defineProperty(performance, 'now', {
      value: () => this.now,
      configurable: true,
      writable: true,
    });
    globalThis.setTimeout = (wake, delay) => {
      this.delays.push(delay);
      this.now += delay + this.timerLateness;
      queueMicrotask(wake);
    };
  }

  /** @param {number} milliseconds */
  advance(milliseconds) {
    this.now += milliseconds;
  }

  restore() {
    globalThis.setTimeout = this._setTimeout;
    if (this._ownNow) {
      Object.defineProperty(performance, 'now', this._ownNow);
    } else {
      delete performance.now;
    }
  }
}
