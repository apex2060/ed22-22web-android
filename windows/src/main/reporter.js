'use strict';
/**
 * Reporter — builds a daily summary (log + stats) from the SecureLog and
 * POSTs it to the Ed22 security endpoint once per completed day.
 *
 * - Runs shortly after launch and every 30 minutes.
 * - Sends every completed day (within lookbackDays) that has no `report_sent`
 *   entry yet, so days missed while offline are delivered later.
 * - A successful send is itself recorded in the tamper-evident log.
 */
const crypto = require('crypto');
const { localDate, DAY_MS } = require('./securelog');

const SCHEMA = 'org.ed22.22web.daily-summary/1';

class Reporter {
  constructor({ log, config, fetchImpl, appInfo = {}, now = () => Date.now(), lookbackDays = 14 }) {
    Object.assign(this, { log, config, fetchImpl, appInfo, now, lookbackDays });
    this.sent = new Set();
    this.failedThisSession = new Set();
    this.running = false;
    this.log.scan((e) => {
      if (e.type === 'report_sent') this.sent.add(e.data.date);
    });
  }

  start() {
    this.startTimer = setTimeout(() => this.runDue(), 30_000);
    this.interval = setInterval(() => this.runDue(), 30 * 60_000);
  }

  stop() {
    clearTimeout(this.startTimer);
    clearInterval(this.interval);
  }

  /** Build the summary object for one local date. */
  buildSummary(date) {
    const entries = this.log.readSegment(date);
    const byCategory = {};
    const sites = new Map(); // host -> {host, category, seconds, visits, firstVisit, lastVisit}
    const visits = [];
    const downloads = [];
    const blocked = [];
    const events = [];
    const studentIds = new Set();
    let activeSeconds = 0;
    let first = null;
    let last = null;

    const site = (host, category) => {
      if (!sites.has(host)) sites.set(host, { host, category, seconds: 0, visits: 0, firstVisit: null, lastVisit: null });
      return sites.get(host);
    };

    for (const e of entries) {
      first = first === null ? e.ts : Math.min(first, e.ts);
      last = last === null ? e.ts : Math.max(last, e.ts);
      const d = e.data || {};
      if (d.studentId) studentIds.add(d.studentId);
      switch (e.type) {
        case 'time': {
          activeSeconds += d.seconds;
          byCategory[d.category] = (byCategory[d.category] || 0) + d.seconds;
          site(d.host, d.category).seconds += d.seconds;
          break;
        }
        case 'visit': {
          const s = site(d.host, d.category);
          s.visits++;
          s.firstVisit = s.firstVisit ?? e.ts;
          s.lastVisit = e.ts;
          visits.push({ ts: new Date(e.ts).toISOString(), url: d.url, host: d.host, category: d.category, title: d.title || null });
          break;
        }
        case 'blocked':
          blocked.push({ ts: new Date(e.ts).toISOString(), host: d.host, url: d.url, reason: d.reason });
          break;
        case 'download':
          downloads.push({ ts: new Date(e.ts).toISOString(), host: d.host, filename: d.filename, state: d.state });
          break;
        case 'app_start':
        case 'app_stop':
        case 'tamper_detected':
        case 'retention_prune':
        case 'config_loaded':
          events.push({ ts: new Date(e.ts).toISOString(), type: e.type, data: d });
          break;
        default:
          break;
      }
    }

    const round = (n) => Math.round(n);
    for (const k of Object.keys(byCategory)) byCategory[k] = round(byCategory[k]);
    const siteList = [...sites.values()]
      .map((s) => ({ ...s, seconds: round(s.seconds), firstVisit: s.firstVisit && new Date(s.firstVisit).toISOString(), lastVisit: s.lastVisit && new Date(s.lastVisit).toISOString() }))
      .sort((a, b) => b.seconds - a.seconds || b.visits - a.visits);

    return {
      schema: SCHEMA,
      date,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      generatedAt: new Date(this.now()).toISOString(),
      device: {
        deviceId: this.config.deviceId || null,
        schoolId: this.config.schoolId || null,
        // Entries carry the signed-in child's studentId. One child that day -> that id; several -> null + studentIds.
        studentId: studentIds.size === 1 ? [...studentIds][0] : studentIds.size === 0 ? this.config.studentId || null : null,
        studentIds: [...studentIds],
        app: '22Web',
        appVersion: this.appInfo.version || null,
        chromiumVersion: this.appInfo.chromium || null,
        platform: this.appInfo.platform || process.platform,
      },
      stats: {
        activeSeconds: round(activeSeconds),
        byCategory,
        uniqueSites: siteList.length,
        topLevelVisits: visits.length,
        blockedAttempts: blocked.length,
        firstActivity: first && new Date(first).toISOString(),
        lastActivity: last && new Date(last).toISOString(),
        topSites: siteList.slice(0, 25),
      },
      log: { visits, blocked, downloads, events },
      integrity: {
        ...this.log.integrity(),
        segmentSha256: this.log.segmentDigest(date),
        keyProtection: this.appInfo.keyProtection || 'unknown',
      },
    };
  }

  dueDates() {
    const today = localDate(this.now());
    const oldest = localDate(this.now() - this.lookbackDays * DAY_MS);
    return this.log.listSegmentDates().filter((d) => d < today && d >= oldest && !this.sent.has(d));
  }

  async runDue() {
    if (this.running) return;
    this.running = true;
    try {
      for (const date of this.dueDates()) {
        const ok = await this.send(date);
        if (!ok) break; // endpoint unreachable — try again next cycle
      }
    } finally {
      this.running = false;
    }
  }

  async send(date) {
    const summary = this.buildSummary(date);
    const body = JSON.stringify(summary);
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': `22Web/${this.appInfo.version || '0'}`,
      'X-Ed22-Report-Date': date,
      'X-Ed22-Content-SHA256': sha256,
    };
    if (this.config.deviceToken) {
      headers.Authorization = `Bearer ${this.config.deviceToken}`;
      headers['X-Ed22-Signature'] = 'sha256=' + crypto.createHmac('sha256', this.config.deviceToken).update(body).digest('hex');
    }
    try {
      const res = await this.fetchImpl(this.config.reportEndpoint, { method: 'POST', headers, body });
      if (res.ok) {
        this.log.append('report_sent', { date, status: res.status, bytes: Buffer.byteLength(body), sha256 });
        this.sent.add(date);
        return true;
      }
      this._failed(date, `HTTP ${res.status}`);
      return false;
    } catch (err) {
      this._failed(date, String(err && err.message ? err.message : err));
      return false;
    }
  }

  _failed(date, reason) {
    if (!this.failedThisSession.has(date)) {
      this.failedThisSession.add(date);
      this.log.append('report_failed', { date, reason });
    }
  }
}

module.exports = { Reporter, SCHEMA };
