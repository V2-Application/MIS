'use strict';
/* ============================================================================
   sfPool.js — a small connection pool with a bounded acquire wait
   ----------------------------------------------------------------------------
   Extracted from db/snowflake.js (30-Nov-2026) so the pool can be unit-tested
   with a stub driver and so snowflake.js can run TWO of them (interactive and
   long-running work, see the POOLS comment there).

   Semantics (same as the old inline pool, plus the timeout):
     * acquire() hands out an idle connection that still isUp(), else opens a
       new one while fewer than `max` are leased, else queues the caller FIFO.
     * A queued caller waits at most `acquireTimeoutMs` (0 = forever) and is
       then rejected with code AKS_SF_ACQUIRE_TIMEOUT. It is removed from the
       queue, so a later release never hands a connection to a caller that is
       already gone (no leaked lease).
     * A slot is reserved BEFORE the connection is opened. The old pool counted
       the lease only after `await open()`, so N callers arriving together on a
       cold pool could each open a connection and overshoot `max`.
     * release(conn, broken): a broken connection is destroyed, a healthy one
       goes back to the idle list; either way the next waiter is served.
   ============================================================================ */

class SfPool {
  /**
   * @param {object}   o
   * @param {string}   o.name
   * @param {number}   o.max                 max connections leased at once
   * @param {number}   [o.acquireTimeoutMs]  max queue wait; 0 / negative = no limit
   * @param {function(): Promise<object>} o.open     opens a connection
   * @param {function(object): void}      o.destroy  closes a connection (must not throw)
   */
  constructor({ name, max, acquireTimeoutMs = 0, open, destroy }) {
    this.name = name;
    this.max = Math.max(1, Number(max) || 1);
    this.acquireTimeoutMs = Number(acquireTimeoutMs) > 0 ? Number(acquireTimeoutMs) : 0;
    this._open = open;
    this._destroy = destroy;
    this.idle = [];      // validated, ready connections
    this.leased = 0;     // connections handed out (or being opened for a caller)
    this.waiters = [];   // { resolve, reject, timer }
  }

  stats() {
    return { name: this.name, max: this.max, leased: this.leased, idle: this.idle.length, waiting: this.waiters.length };
  }

  async acquire() {
    while (this.idle.length) {
      const conn = this.idle.pop();
      // isUp() is a local flag, not a round trip — cheap enough to check always.
      if (typeof conn.isUp !== 'function' || conn.isUp()) {
        this.leased++;
        return conn;
      }
      this._destroy(conn);
    }
    if (this.leased < this.max) {
      this.leased++;                       // reserve the slot before the async open
      try {
        const conn = await this._open();
        conn._aksPool = this;
        return conn;
      } catch (err) {
        this.leased--;
        this._serveNext();                 // the freed slot may unblock a waiter
        throw err;
      }
    }
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, timer: null };
      if (this.acquireTimeoutMs) {
        w.timer = setTimeout(() => {
          const i = this.waiters.indexOf(w);
          if (i >= 0) this.waiters.splice(i, 1);
          const e = new Error(
            `Snowflake is busy: no ${this.name} connection became free within ` +
            `${Math.round(this.acquireTimeoutMs / 1000)} s (${this.leased}/${this.max} in use, ` +
            `${this.waiters.length} other request(s) waiting). Please try again shortly.`);
          e.code = 'AKS_SF_ACQUIRE_TIMEOUT';
          e.pool = this.name;
          reject(e);
        }, this.acquireTimeoutMs);   // not unref'd: a waiter must get its answer even in a script
      }
      this.waiters.push(w);
    });
  }

  release(conn, broken = false) {
    this.leased--;
    if (broken) this._destroy(conn);
    else this.idle.push(conn);
    this._serveNext();
  }

  _serveNext() {
    if (!this.waiters.length) return;
    if (!this.idle.length && this.leased >= this.max) return;
    const next = this.waiters.shift();
    if (next.timer) clearTimeout(next.timer);
    this.acquire().then(next.resolve, next.reject);
  }

  /** Destroy the idle connections (leased ones are destroyed or returned by their holders). */
  close() {
    while (this.idle.length) this._destroy(this.idle.pop());
  }
}

module.exports = { SfPool };
