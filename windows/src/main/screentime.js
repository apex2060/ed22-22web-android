'use strict';
/**
 * Screen time for the chosen child, from the same Ed22 data Little Explorer uses (Ryan t827u/t828u):
 *
 *   students/{sid}.deviceTime = {windows: [{days?, start, end}], limits: [{days?, minutes}]}  allowed hours + most minutes a day
 *   students/{sid}.appAccess['org~ed22~web22'] = {package, rules: [{days?, start?, end?, minutesPerDay?}], off?}  the 22 Web App tool
 *
 * Decided by Ed22's own rule code (vendor/edDeviceTime.js, vendor/edRules.js), the same code /me and the tablets use.
 * - Minutes used = 22 Web time on this computer (see Usage) + the other devices' minutes in the shared record
 *   (sharedtime.js; for older tablets that don't write it yet, their status.deviceTime minutes when that is more).
 * - "30 more minutes" = a parent's PIN grant on this computer (like the tablet's PIN grant); the time still counts as used.
 * - The 22 Web App tool: Turned off = blocked; its rules (days, a window, minutes a day) apply; no entry = no extra rule
 *   (the parent installed 22 Web on this computer).
 * Pure: the time, settings and usage are passed in.
 */
const fs = require('fs');
const path = require('path');
const DT = require('./vendor/edDeviceTime');
const ST = require('./sharedtime');
const R = require('./vendor/edRules');

const PKG = 'org.ed22.web22';
const APP_KEY = PKG.replace(/\./g, '~');
const EXTRA_MS = DT.EXTRA_MS;
const KEEP_MS = 8 * 86400000;

/** The child's settings as stored: {deviceTime, app} (app = the 22 Web appAccess entry or null). */
function settingsOf(student) {
  const s = student || {};
  const t = s.deviceTime && typeof s.deviceTime === 'object' ? s.deviceTime : {};
  const a = s.appAccess && typeof s.appAccess === 'object' ? s.appAccess[APP_KEY] : null;
  return {
    // Optional per-child lock to Ed22 (appAccess['org~ed22~web22'].lockToEd22 === true). Manage has no switch for it yet.
    lockToEd22: !!(a && typeof a === 'object' && (!a.package || a.package === PKG) && a.lockToEd22 === true),
    // Bookmarks only (students/{sid}.web22BookmarksOnly === true, the 22 Web Manage switch).
    bookmarksOnly: s.web22BookmarksOnly === true,
    deviceTime: { windows: Array.isArray(t.windows) ? t.windows : [], limits: Array.isArray(t.limits) ? t.limits : [] },
    app: a && typeof a === 'object' && (!a.package || a.package === PKG) ? { off: a.off === true, rules: Array.isArray(a.rules) ? a.rules : [] } : null,
  };
}

/**
 * Milliseconds to credit to the child for the time since the last tick. Every moment the app is open with a child chosen
 * counts: window focused or not, minimized or not, someone at the keyboard or not (a movie left playing is use). Nothing counts
 * with no child chosen (sign-in screen, child picker). The gap is capped (sleep or a stalled app never credits hours).
 */
function countableMs({ ready, now, last, capMs = 10000 }) {
  if (!ready || !(last > 0) || !(now > last)) return 0;
  return Math.min(now - last, capMs);
}

/**
 * Active-time chunks per child: {sid: [[fromMs, toMs], ...]} kept 8 days. Also a cache for the shared record (sharedtime.js):
 * sent = {sid: {date: {tool: {slot: seconds}}}} already written online, shared = {sid: {date: devices}} last read.
 */
class Usage {
  constructor(file) {
    this.file = file;
    this.chunks = {};
    this.sent = {};
    this.shared = {};
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && typeof j.chunks === 'object') this.chunks = j.chunks;
      if (j && j.sent && typeof j.sent === 'object') this.sent = j.sent;
      if (j && j.shared && typeof j.shared === 'object') this.shared = j.shared;
    } catch { /* first run */ }
  }

  /** {tool: {slot: seconds}} this computer counted for sid on the local day of dayStart (22 Web is the whole device here). */
  slots(sid, dayStart) {
    const s = ST.slotsOf(this.chunks[sid], dayStart);
    return Object.keys(s).length ? { [ST.ALL]: s, [ST.WEB22]: s } : null;
  }

  /** Drop sent/shared days other than the two given dates. */
  keepDays(dates) {
    for (const m of [this.sent, this.shared]) {
      for (const sid of Object.keys(m)) {
        for (const d of Object.keys(m[sid] || {})) if (!dates.includes(d)) delete m[sid][d];
        if (!Object.keys(m[sid] || {}).length) delete m[sid];
      }
    }
  }

  /** Count [now - ms, now) for sid (extends the last chunk when it touches). */
  add(sid, now, ms) {
    if (!sid || !(ms > 0)) return;
    const list = (this.chunks[sid] = this.chunks[sid] || []);
    const from = now - ms;
    const last = list[list.length - 1];
    if (last && from - last[1] <= 1500 && now >= last[1]) last[1] = now;
    else list.push([from, now]);
    const cut = now - KEEP_MS;
    while (list.length && list[0][1] < cut) list.shift();
  }

  /** Minutes sid used in [from, to). */
  minutes(sid, from, to) {
    let ms = 0;
    for (const [a, b] of this.chunks[sid] || []) ms += Math.max(0, Math.min(b, to) - Math.max(a, from));
    return ms / 60000;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp'; // write whole, then swap: a crash mid-write must not wipe today's usage
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, chunks: this.chunks, sent: this.sent, shared: this.shared }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { /* best effort */ }
  }
}

const startOfDay = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };

/**
 * {allowed, why, left (minutes, Infinity = no limit), next (ms when blocked), warn}
 * why: 'open' | 'ok' | 'extra' (allowed) or 'window' | 'limit' (screen time) | 'app_off' | 'app_rules' (the 22 Web App tool).
 */
function timeState({ settings, sid, now, usage, elsewhereMinutes = 0, extraUntil = 0, others = () => 0 }) {
  const s = settings || settingsOf(null);
  const day = startOfDay(now);
  const here = usage ? usage.minutes(sid, day, now) : 0;
  // others(tool, from, to) = the other devices' minutes in the shared record; the larger of that and the tablets' old total.
  const away = Math.max(elsewhereMinutes || 0, others(ST.ALL, day, now) || 0);
  const dt = { students: { [sid]: s.deviceTime }, elsewhere: { [sid]: { date: DT.dayKey(now), minutes: away } } };
  const d = DT.forStudent(dt, new Date(now), sid, here, extraUntil || null);
  if (!d.allowed) return { allowed: false, why: d.why, left: 0, next: d.next || null, warn: false };
  if (s.app && d.why !== 'extra') {
    if (s.app.off) return { allowed: false, why: 'app_off', left: 0, next: null, warn: false };
    // as /me compiles it for one child: rules [] = one "always" rule
    const entry = { package: PKG, until: null, rules: s.app.rules.length ? s.app.rules : [{}] };
    const used = (_pkg, _sid, from, to) => (usage ? usage.minutes(sid, from, to) : 0) + (others(ST.WEB22, from, to) || 0);
    const a = R.state(entry, new Date(now), sid, used);
    if (!a.allowed) return { allowed: false, why: 'app_rules', left: 0, next: null, warn: false };
    if (a.left < d.left) return { allowed: true, why: d.why, left: a.left, next: null, warn: a.left <= DT.WARN };
  }
  return { allowed: true, why: d.why, left: d.left, next: null, warn: !!d.warn };
}

/** True when the child has no time right now (screen time, hours, or the 22 Web App rules): the app goes dark. */
function isTimeUp(ready, state) {
  return !!(ready && state && state.allowed === false);
}

/**
 * "Give N more minutes": returns a new extra map with sid's end time moved to N minutes from now, or from the end of extra
 * time still running. The time still counts as used. ONE value per child covers every limit (daily limit, hours and the 22 Web
 * rules), because timeState skips all of them while extra time runs.
 */
function grantExtra(extra, sid, now, ms = EXTRA_MS) {
  const out = { ...(extra || {}) };
  out[sid] = Math.max(now, Number(out[sid]) || 0) + ms;
  return out;
}

/** Today's minutes for sid on the parent's tablets: status.deviceTime[YYYY-MM-DD][sid] = seconds. */
function tabletMinutes(devices, sid, now) {
  const date = DT.dayKey(now);
  let sec = 0;
  for (const d of devices || []) {
    const v = d && d.status && d.status.deviceTime && d.status.deviceTime[date] && d.status.deviceTime[date][sid];
    if (Number(v) > 0) sec += Number(v);
  }
  return sec / 60;
}

module.exports = { countableMs, settingsOf, Usage, timeState, tabletMinutes, isTimeUp, grantExtra, PKG, APP_KEY, EXTRA_MS };
