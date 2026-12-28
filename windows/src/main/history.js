'use strict';
/**
 * Full URL history + stats, kept locally per student. History uses its own SecureLog (encrypted, hash-chained,
 * append-only; no delete) so a student cannot read or edit it. Entries:
 *   nav        {studentId, url (full, credentials removed), title, kind: navigate|in-page|blocked, tab}
 *   nav_title  {studentId, ref (the nav entry's seq), title}   - titles arrive after the navigation
 * Stats combine these with the main log's `time` entries (active seconds per site), which carry the same studentId.
 */
const { localDate, DAY_MS } = require('./securelog');

const cleanUrl = (url) => {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString().slice(0, 4096);
  } catch {
    return '';
  }
};
const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

class HistoryStore {
  constructor({ log }) {
    this.log = log;
  }

  /** @returns {number|null} the entry's seq (use it to attach the title later) */
  recordNav({ studentId, url, title = '', kind = 'navigate', tab = null }) {
    const clean = cleanUrl(url);
    if (!studentId || !clean || !/^https?:/i.test(clean)) return null;
    return this.log.append('nav', { studentId, url: clean, title: String(title || '').slice(0, 300), kind, tab });
  }

  recordInput({ studentId, url, host, text }) {
    const clean = cleanUrl(url);
    if (!studentId || !clean || !/^https?:/i.test(clean) || !text) return null;
    return this.log.append('input', { studentId, url: clean, host: String(host || hostOf(clean)).slice(0, 200), text: String(text).slice(0, 500) });
  }

  inputs({ studentId, day }) {
    const rows = [];
    let prev = '';
    for (const e of this.log.readSegment(day)) {
      if (e.type !== 'input' || !e.data || e.data.studentId !== studentId) continue;
      const host = String(e.data.host || '');
      if (/(^|\.)ed22\.org$/i.test(host)) continue;
      const text = String(e.data.text || '');
      const url = String(e.data.url || '');
      const key = url + '\n' + text;
      if (!text || key === prev) continue;
      prev = key;
      rows.push({ at: new Date(e.ts).toISOString(), host, url, text: text.slice(0, 500) });
      if (rows.length >= 200) break;
    }
    return rows.reverse();
  }

  recordTitle({ studentId, ref, title }) {
    if (!studentId || !ref || !title) return;
    this.log.append('nav_title', { studentId, ref, title: String(title).slice(0, 300) });
  }

  /** Newest first. day = 'YYYY-MM-DD' limits to one day; text matches url or title. */
  query({ studentId, day = null, text = '', limit = 500 }) {
    limit = Math.min(Math.max(1, Number(limit) || 500), 2000);
    const needle = String(text || '').trim().toLowerCase();
    const dates = day ? [day] : this.log.listSegmentDates().reverse();
    const rows = [];
    for (const date of dates) {
      const titles = new Map();
      const navs = [];
      for (const e of this.log.readSegment(date)) {
        if (!e.data || e.data.studentId !== studentId) continue;
        if (e.type === 'nav') navs.push(e);
        else if (e.type === 'nav_title') titles.set(e.data.ref, e.data.title);
      }
      for (const e of navs.reverse()) {
        const title = titles.get(e.seq) || e.data.title || '';
        if (needle && !(e.data.url.toLowerCase().includes(needle) || title.toLowerCase().includes(needle))) continue;
        rows.push({ ts: e.ts, date, url: e.data.url, host: hostOf(e.data.url), title, kind: e.data.kind, studentId });
        if (rows.length >= limit) return rows;
      }
    }
    return rows;
  }

  /** Per-day and total stats over the last `days` local days (today included). */
  stats({ studentId, mainLog, categorizer, days = 7, now = Date.now() }) {
    days = Math.min(Math.max(1, Number(days) || 7), 366);
    const first = localDate(now - (days - 1) * DAY_MS);
    const byDay = new Map();
    const totals = new Map();
    const site = (map, host) => {
      if (!map.has(host)) map.set(host, { host, category: categorizer ? categorizer.categorize(host) : 'other', seconds: 0, visits: 0 });
      return map.get(host);
    };
    const day = (date) => {
      if (!byDay.has(date)) byDay.set(date, { date, seconds: 0, pageViews: 0, blocked: 0, sites: new Map() });
      return byDay.get(date);
    };
    for (const date of mainLog.listSegmentDates().filter((d) => d >= first)) {
      for (const e of mainLog.readSegment(date)) {
        if (e.type !== 'time' || !e.data || e.data.studentId !== studentId) continue;
        const d = day(date);
        d.seconds += e.data.seconds;
        site(d.sites, e.data.host).seconds += e.data.seconds;
        site(totals, e.data.host).seconds += e.data.seconds;
      }
    }
    for (const date of this.log.listSegmentDates().filter((d) => d >= first)) {
      for (const e of this.log.readSegment(date)) {
        if (e.type !== 'nav' || !e.data || e.data.studentId !== studentId) continue;
        const d = day(date);
        if (e.data.kind === 'blocked') {
          d.blocked++;
          continue;
        }
        const host = hostOf(e.data.url);
        d.pageViews++;
        site(d.sites, host).visits++;
        site(totals, host).visits++;
      }
    }
    const rank = (m) => [...m.values()].map((s) => ({ ...s, seconds: Math.round(s.seconds) })).sort((a, b) => b.seconds - a.seconds || b.visits - a.visits);
    const list = [...byDay.values()]
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .map((d) => ({ date: d.date, seconds: Math.round(d.seconds), pageViews: d.pageViews, blocked: d.blocked, sites: rank(d.sites).slice(0, 15) }));
    return {
      days,
      from: first,
      perDay: list,
      totals: {
        seconds: list.reduce((n, d) => n + d.seconds, 0),
        pageViews: list.reduce((n, d) => n + d.pageViews, 0),
        sites: rank(totals).slice(0, 50),
      },
    };
  }
}

module.exports = { HistoryStore, cleanUrl };
