'use strict';
/**
 * Upload each child's 22Web history + stats to that child's Ed22 record, signed in as the parent.
 *
 * Path and shape (activity protocol v1, the same collection /me's Activity tab already reads):
 *   students/{studentId}/team/portfolio/activity/{docId}
 *   docId = 22web:browse:YYYY-MM-DD
 *
 *   { v:1, studentId, kind:'progress', source:{addon:'22web', ref:{deviceId}},
 *     title:'Browsing in 22Web', summary, metrics:{minutes, pages, count},
 *     at, by, byRole:'system', dedupeKey, href:'',
 *     web:{ date, deviceId, activeSeconds, pageViews, blocked,
 *           sites:[{host, category, minutes, visits}],
 *           visits:[{at, url, title, host, kind}] } }
 *
 * One document per child per local day, upserted (same dedupe as activity.log). Local history is kept.
 * While offline (or after a transient error) the payload is queued and retried. A PERMISSION_DENIED
 * is recorded and not retried with a different path.
 *
 * Note: maps must not use a `seconds` field — Fire.clean on /me would turn those maps into Dates.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { localDate, DAY_MS } = require('./securelog');

const ADDON = '22web';
const MAX_VISITS = 500;
const MAX_SITES = 50;
const MAX_ATTEMPTS = 8;

const docIdFor = (date) => `22web:browse:${date}`;
const dedupeKeyFor = (date) => `22web:browse:${date}`;
const activityPath = (studentId, date) => `students/${studentId}/team/portfolio/activity/${docIdFor(date)}`;

function minutesFrom(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  if (s <= 0) return 0;
  if (s < 60) return 1; // same idea as /me: 30–59s still counts as 1 minute toward totals, but we include any activity
  return Math.round(s / 60);
}

class HistorySync {
  constructor({
    history,
    mainLog,
    categorizer,
    getToken,
    getUid,
    upsert,
    deviceId,
    queueFile,
    lookbackDays = 14,
    now = () => Date.now(),
  }) {
    Object.assign(this, { history, mainLog, categorizer, getToken, getUid, upsert, deviceId, queueFile, lookbackDays, now });
    this.timer = null;
    this.running = false;
    this.lastDenied = null; // {path, at} — do not log tokens
    this.lastOk = 0;
  }

  start() {
    this.stop();
    this.timer = setInterval(() => this.flush().catch(() => {}), 5 * 60 * 1000);
    setTimeout(() => this.flush().catch(() => {}), 20 * 1000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Build the activity-v1 document for one student and one local day. */
  buildDay(studentId, date) {
    const visits = this.history
      .query({ studentId, day: date, limit: MAX_VISITS })
      .filter((r) => r.kind !== 'blocked')
      .map((r) => ({ at: new Date(r.ts).toISOString(), url: r.url, title: r.title || '', host: r.host, kind: r.kind }));
    const blocked = this.history.query({ studentId, day: date, limit: MAX_VISITS }).filter((r) => r.kind === 'blocked').length;
    // stats() is a window; take this day's row
    const st = this.history.stats({ studentId, mainLog: this.mainLog, categorizer: this.categorizer, days: 14, now: this.now() });
    const day = (st.perDay || []).find((d) => d.date === date) || { seconds: 0, pageViews: visits.length, blocked, sites: [] };
    const sites = (day.sites || []).slice(0, MAX_SITES).map((s) => ({
      host: s.host,
      category: s.category,
      minutes: minutesFrom(s.seconds),
      visits: s.visits,
    }));
    const inputs = this.history.inputs ? this.history.inputs({ studentId, day: date }) : [];
    const pageViews = day.pageViews || visits.length;
    const mins = minutesFrom(day.seconds);
    if (pageViews === 0 && mins === 0 && !blocked && visits.length === 0 && inputs.length === 0) return null;
    const top = sites.slice(0, 5).map((s) => s.host.replace(/^www\./, '')).join(', ');
    const summary = [`${mins} min`, `${pageViews} page${pageViews === 1 ? '' : 's'}`, blocked ? `${blocked} blocked` : '', top && `Top: ${top}`]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 280);
    const lastAt = visits[0] && visits[0].at ? new Date(visits[0].at) : new Date(`${date}T12:00:00`);
    const uid = this.getUid() || '';
    const doc = {
      v: 1,
      studentId,
      kind: 'progress',
      source: { addon: ADDON, ref: { deviceId: String(this.deviceId || '').slice(0, 80) } },
      title: 'Browsing in 22Web',
      summary,
      metrics: { minutes: mins, pages: pageViews, count: pageViews },
      at: lastAt,
      by: uid,
      byRole: 'system',
      href: '',
      dedupeKey: dedupeKeyFor(date),
      web: {
        date,
        deviceId: String(this.deviceId || '').slice(0, 80),
        activeSeconds: Math.round(day.seconds || 0),
        pageViews,
        blocked: day.blocked || blocked,
        sites,
        visits: visits.slice(0, MAX_VISITS),
        inputs,
      },
    };
    const hash = crypto.createHash('sha256').update(JSON.stringify({ date, mins, pageViews, blocked: doc.web.blocked, visits, inputs })).digest('hex');
    return { studentId, date, path: activityPath(studentId, date), doc, hash };
  }

  /** Add/replace queue entries for recent days for this student. */
  enqueue(studentId) {
    if (!studentId) return;
    const today = localDate(this.now());
    const q = this._load();
    for (let i = 0; i < this.lookbackDays; i++) {
      const date = localDate(this.now() - i * DAY_MS);
      if (date > today) continue;
      const item = this.buildDay(studentId, date);
      if (!item) continue;
      const prev = q.find((x) => x.studentId === studentId && x.date === date);
      if (prev && prev.hash === item.hash && prev.ok) continue;
      if (prev && prev.denied) continue;
      if (prev && prev.hash === item.hash && !prev.ok) continue; // already queued, unchanged
      const next = { studentId, date, path: item.path, hash: item.hash, doc: item.doc, attempts: 0, ok: false, denied: false, reason: '' };
      const idx = q.findIndex((x) => x.studentId === studentId && x.date === date);
      if (idx >= 0) q[idx] = { ...next, attempts: q[idx].ok ? 0 : q[idx].attempts };
      else q.push(next);
    }
    this._save(q);
  }

  async flush() {
    if (this.running) return { skipped: true };
    this.running = true;
    let uploaded = 0, failed = 0, denied = 0;
    try {
      const q = this._load();
      if (!q.length) return { uploaded: 0, queued: 0 };
      let token;
      try {
        token = await this.getToken();
      } catch {
        return { uploaded: 0, queued: q.filter((x) => !x.ok && !x.denied).length, offline: true };
      }
      for (const item of q) {
        if (item.ok || item.denied) continue;
        if (item.attempts >= MAX_ATTEMPTS) continue;
        item.attempts += 1;
        const res = await this.upsert(token, item.path, item.doc);
        if (res.ok) {
          item.ok = true;
          item.reason = '';
          uploaded++;
          this.lastOk = this.now();
        } else if (res.denied) {
          item.denied = true;
          item.reason = 'PERMISSION_DENIED';
          denied++;
          this.lastDenied = { path: item.path, at: this.now() };
          console.log(`[22Web] history upload denied by Firestore rules at ${item.path.replace(/[^/]+$/, '…')}`);
        } else {
          item.reason = res.reason || 'error';
          failed++;
        }
      }
      this._save(q);
      const queued = q.filter((x) => !x.ok && !x.denied).length;
      console.log(`[22Web] history upload: uploaded=${uploaded} failed=${failed} denied=${denied} queued=${queued}`);
      return { uploaded, failed, denied, queued };
    } finally {
      this.running = false;
    }
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.queueFile, 'utf8'));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  _save(q) {
    fs.mkdirSync(path.dirname(this.queueFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.queueFile}.${process.pid}.tmp`;
    // Keep at most 60 pending/ok rows (a couple of months of days across children)
    const kept = q.slice(-80);
    fs.writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
    fs.renameSync(tmp, this.queueFile);
  }
}

module.exports = { HistorySync, activityPath, docIdFor, minutesFrom, ADDON };
