/**
 * Saturation gate for v1.1 contract. Independent of upstream lib/inflight.js
 * (which does request coalescing, not concurrency capping).
 *
 * Semantics per locked contract:
 *   - MAX_INFLIGHT (default 60) concurrent renders.
 *   - MAX_QUEUE (default 30) waiting.
 *   - Beyond both: 429 {"error":"render_queue_saturated"} so qcrawl can fall through to Spider.
 *
 * Env vars: MAX_INFLIGHT, MAX_QUEUE.
 */

export class SaturationGate {
  constructor({ maxInflight = 60, maxQueue = 30 } = {}) {
    this.maxInflight = maxInflight;
    this.maxQueue = maxQueue;
    this.inflight = 0;
    this.waiters = []; // resolvers awaiting a slot
  }

  /**
   * Acquire a slot. Throws SaturationError if both inflight and queue full.
   * Returns a release function the caller MUST invoke (use in finally).
   */
  async acquire() {
    if (this.inflight < this.maxInflight) {
      this.inflight++;
      return () => this._release();
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new SaturationError();
    }
    await new Promise((resolve) => this.waiters.push(resolve));
    this.inflight++;
    return () => this._release();
  }

  _release() {
    this.inflight--;
    const next = this.waiters.shift();
    if (next) next();
  }

  snapshot() {
    return {
      inflight: this.inflight,
      max_inflight: this.maxInflight,
      max_queue: this.maxQueue,
      waiting: this.waiters.length,
    };
  }
}

export class SaturationError extends Error {
  constructor() {
    super('render queue saturated');
    this.name = 'SaturationError';
  }
}
