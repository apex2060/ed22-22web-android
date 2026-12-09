'use strict';
/**
 * Tracker — measures active time per site/category.
 *
 * Time counts for the whole time the browser is open with a child chosen (getActive returns a site only then):
 * window focused or not, minimized or not, someone at the keyboard or not. A movie left playing in the browser and
 * another window clicked still counts (Ryan, Dec 9). A tick longer than 3 intervals (sleep) is capped.
 * Time is buffered in memory and flushed to the SecureLog every minute, on
 * site change at a day boundary, on suspend/lock, and on quit.
 */
const { localDate } = require('./securelog');

class Tracker {
  /**
   * @param {object} o
   * @param {import('./securelog').SecureLog} o.log
   * @param {import('./categories').Categorizer} o.categorizer
   * @param {() => ({host:string, focused:boolean, audible:boolean}|null)} o.getActive
   * @param {() => number} o.getIdleSeconds
   */
  constructor({ log, categorizer, getActive, getIdleSeconds, getExtra = () => ({}), idleThresholdSec = 60, tickMs = 5000, flushMs = 60000, now = () => Date.now() }) {
    Object.assign(this, { log, categorizer, getActive, getIdleSeconds, getExtra, idleThresholdSec, tickMs, flushMs, now });
    this.pending = new Map(); // host -> seconds
    this.lastTick = now();
    this.lastFlush = now();
    this.day = localDate(now());
  }

  start() {
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stop() {
    clearInterval(this.timer);
    this.flush();
  }

  tick() {
    const t = this.now();
    // Cap the interval so a laptop waking from sleep doesn't credit hours of time.
    const dt = Math.min(Math.max(0, (t - this.lastTick) / 1000), (this.tickMs / 1000) * 3);
    this.lastTick = t;

    const today = localDate(t);
    if (today !== this.day) {
      this.flush();
      this.day = today;
    }

    const a = this.getActive();
    if (a && a.host) {
      this.pending.set(a.host, (this.pending.get(a.host) || 0) + dt);
    }
    if (t - this.lastFlush >= this.flushMs) this.flush();
  }

  flush() {
    for (const [host, seconds] of this.pending) {
      if (seconds < 0.5) continue;
      this.log.append('time', { host, category: this.categorizer.categorize(host), seconds: Math.round(seconds * 10) / 10, ...this.getExtra() });
    }
    this.pending.clear();
    this.lastFlush = this.now();
  }
}

module.exports = { Tracker };
