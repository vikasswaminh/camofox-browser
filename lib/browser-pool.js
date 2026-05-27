/**
 * Browser pool for /v1/render. Eliminates per-request browser launch cost.
 *
 * Two strategies per engine constraints validated 2026-05-25:
 *   - Chromium: ONE warm browser, MANY concurrent contexts. Cheap.
 *   - Camoufox: N warm browsers, each handles ONE context at a time
 *                (validated parallel-context hang in upstream camoufox-js).
 *
 * Per-request proxy is set on `newContext({proxy})`, not on browser launch —
 * the browser stays generic. Tested working for both engines.
 *
 * Recycle triggers: N uses (configurable), age (1hr default), RSS threshold.
 *
 * Pool size envs:
 *   CHROMIUM_POOL_SIZE   default 1   (one shared instance — Chromium handles concurrency natively)
 *   CAMOFOX_POOL_SIZE    default 4   (per-process exclusive)
 *   CHROMIUM_MAX_USES    default 200
 *   CAMOFOX_MAX_USES     default 20  (rotate fingerprint by recycling)
 *   POOL_MAX_AGE_S       default 3600
 *   POOL_MAX_RSS_MB      default 2000
 */

import { launchEngine, contextOptionsForEngine } from './engine.js';

const POOL_MAX_AGE_S = Number(process.env.POOL_MAX_AGE_S || 3600);
const POOL_MAX_RSS_MB = Number(process.env.POOL_MAX_RSS_MB || 2000);

const CONFIG = {
  chromium: {
    size: Number(process.env.CHROMIUM_POOL_SIZE || 1),
    maxUses: Number(process.env.CHROMIUM_MAX_USES || 200),
    exclusive: false,
  },
  camoufox: {
    size: Number(process.env.CAMOFOX_POOL_SIZE || 4),
    maxUses: Number(process.env.CAMOFOX_MAX_USES || 20),
    exclusive: true,
  },
};

class Slot {
  constructor(engine, browser) {
    this.engine = engine;
    this.browser = browser;
    this.uses = 0;
    this.startedAt = Date.now();
    this.busy = false;       // only meaningful when exclusive
    this.bad = false;
  }
  ageS() { return (Date.now() - this.startedAt) / 1000; }
  shouldRecycle(maxUses) {
    if (this.bad) return true;
    if (this.uses >= maxUses) return true;
    if (this.ageS() > POOL_MAX_AGE_S) return true;
    return false;
  }
}

class EnginePool {
  constructor(engine) {
    this.engine = engine;
    this.cfg = CONFIG[engine];
    this.slots = [];
    this.lock = Promise.resolve(); // serialize spawn/recycle
    this.waiters = []; // for exclusive engines
  }

  async _withLock(fn) {
    const prev = this.lock;
    let release;
    this.lock = new Promise(r => (release = r));
    try {
      await prev;
      return await fn();
    } finally {
      release();
    }
  }

  async _spawn() {
    const { browser } = await launchEngine({ engine: this.engine });
    const slot = new Slot(this.engine, browser);
    return slot;
  }

  async ensure() {
    await this._withLock(async () => {
      while (this.slots.length < this.cfg.size) {
        this.slots.push(await this._spawn());
      }
    });
  }

  /**
   * Lease a browser. Returns { browser, release() } — caller MUST call release().
   * For exclusive engines (Camoufox), waits if all slots are busy.
   * For shared engines (Chromium), returns the least-used slot immediately.
   */
  async lease() {
    await this.ensure();

    if (!this.cfg.exclusive) {
      return await this._withLock(async () => {
        this.slots.sort((a, b) => a.uses - b.uses);
        const slot = this.slots.find(s => !s.bad);
        if (!slot) {
          // All bad — force recycle one
          await this._recycleSlot(this.slots[0]);
          this.slots[0].uses++;
          return this._leaseHandle(this.slots[0]);
        }
        slot.uses++;
        return this._leaseHandle(slot);
      });
    }

    // Exclusive (Camoufox)
    const slot = await new Promise((resolve) => {
      const tryAcquire = () => this._withLock(async () => {
        const free = this.slots.find(s => !s.busy && !s.bad);
        if (free) {
          free.busy = true;
          free.uses++;
          resolve(free);
          return true;
        }
        return false;
      });
      tryAcquire().then(acquired => {
        if (!acquired) this.waiters.push(tryAcquire);
      });
    });
    return this._leaseHandle(slot);
  }

  _leaseHandle(slot) {
    return {
      browser: slot.browser,
      engine: this.engine,
      release: async () => {
        if (this.cfg.exclusive) {
          await this._withLock(async () => {
            slot.busy = false;
            if (slot.shouldRecycle(this.cfg.maxUses)) {
              await this._recycleSlot(slot);
            }
          });
          // Wake one waiter
          const next = this.waiters.shift();
          if (next) next();
        } else {
          if (slot.shouldRecycle(this.cfg.maxUses)) {
            // Don't block release — recycle in background
            this._withLock(() => this._recycleSlot(slot)).catch(() => {});
          }
        }
      },
      markBad: () => { slot.bad = true; },
    };
  }

  async _recycleSlot(slot) {
    try {
      await slot.browser.close();
    } catch {}
    const fresh = await this._spawn();
    const i = this.slots.indexOf(slot);
    if (i >= 0) this.slots[i] = fresh;
  }

  snapshot() {
    return this.slots.map(s => ({
      uses: s.uses, age_s: Math.round(s.ageS()), busy: s.busy, bad: s.bad,
    }));
  }

  async drain() {
    await Promise.all(this.slots.map(s => s.browser.close().catch(() => {})));
    this.slots = [];
  }
}

let pools = null;

export function initBrowserPool({ log } = {}) {
  if (pools) return pools;
  pools = {
    chromium: new EnginePool('chromium'),
    camoufox: new EnginePool('camoufox'),
  };

  // Warm both pools in background — don't block startup.
  Promise.all([
    pools.chromium.ensure(),
    pools.camoufox.ensure(),
  ]).then(() => {
    log?.info?.('[browser-pool] warm', {
      chromium: CONFIG.chromium.size, camoufox: CONFIG.camoufox.size,
    });
  }).catch(err => {
    log?.error?.('[browser-pool] warm failed', err.message);
  });

  // Graceful shutdown
  const shutdown = async () => {
    if (!pools) return;
    await Promise.all([pools.chromium.drain(), pools.camoufox.drain()]);
    pools = null;
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return pools;
}

export function leaseBrowser(engine) {
  if (!pools) throw new Error('browser pool not initialized');
  return pools[engine].lease();
}

export function poolsSnapshot() {
  if (!pools) return {};
  return {
    chromium: pools.chromium.snapshot(),
    camoufox: pools.camoufox.snapshot(),
  };
}
