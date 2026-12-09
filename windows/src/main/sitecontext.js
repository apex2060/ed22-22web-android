'use strict';
/**
 * window.ed22 for ed22.org pages (Ryan t738u, via Parent Portal): who is browsing and with which rules, so pages such as
 * us.ed22.org/browser can show the child's things. Pure: main.js passes in the state; src/preload/site-preload.js asks for it
 * (ipc 'ed22:site', sync) before the page's own scripts run and exposes the answer read-only.
 *
 *   {v: 1, profile: {uid, displayName}, child: {id, name},
 *    tool: {id, off, allowed, why, leftMs, next, usedTodayMs, rules, deviceTime} | null,
 *    browser: {version, platform: 'windows', history: [{url, title, at}] (newest first, max 20, no query/hash),
 *             bookmarks: [{url, title, img}] (this parent's saved pages, newest first, max 100)}}
 *
 * Never: tokens, the parent PIN, the parent's email, the refresh token, install/device ids.
 */
const { normalizeUrl, pickImage } = require('./bookmarks');

const HISTORY_MAX = 20;
const BOOKMARKS_MAX = 100;
const TOOL_ID = 'app:org.ed22.web22';

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');

/** https URL with no credentials, query or hash ('' when not http(s)). */
function stripUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().slice(0, 2048);
  } catch {
    return '';
  }
}

/** Saved bookmarks -> [{url, title, img}] only. http(s), duplicates dropped, no studentId or createdAt. */
function bookmarksOf(list, max = BOOKMARKS_MAX) {
  const out = [];
  const seen = new Set();
  for (const b of Array.isArray(list) ? list : []) {
    const url = normalizeUrl(b && b.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, title: str(b.title, 300), img: pickImage({ og: b.img }) });
    if (out.length >= max) break;
  }
  return out;
}

/** HistoryStore.query rows (newest first) -> [{url, title, at}], blocked pages left out, max HISTORY_MAX. */
function historyOf(rows, max = HISTORY_MAX) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.kind === 'blocked') continue;
    const url = stripUrl(r.url);
    if (!url) continue;
    out.push({ url, title: str(r.title, 300), at: Number(r.ts) || 0 });
    if (out.length >= max) break;
  }
  return out;
}

const rulesOf = (a) => (Array.isArray(a) ? a.map((r) => {
  const o = {};
  if (r && Array.isArray(r.days)) o.days = r.days.filter((d) => typeof d === 'number' || typeof d === 'string').slice(0, 7);
  for (const k of ['start', 'end']) if (r && typeof r[k] === 'string') o[k] = r[k].slice(0, 8);
  for (const k of ['minutesPerDay', 'minutes']) if (r && typeof r[k] === 'number') o[k] = r[k];
  return o;
}).slice(0, 50) : []);

/**
 * The 22 Web tool as this app enforces it: settings = screentime.settingsOf(student), state = screentime.timeState(...)
 * ({allowed, why, left (minutes, Infinity = no limit), next}), usedMinutes = today's minutes (this computer + tablets).
 */
function toolOf({ settings, state, usedMinutes }) {
  if (!settings && !state) return null;
  const s = settings || {};
  const t = state || {};
  const left = typeof t.left === 'number' ? t.left : Infinity;
  return {
    id: TOOL_ID,
    off: !!(s.app && s.app.off),
    allowed: t.allowed !== false,
    why: str(t.why, 40) || 'open',
    leftMs: Number.isFinite(left) ? Math.max(0, Math.round(left * 60000)) : null,
    next: typeof t.next === 'number' ? t.next : null,
    usedTodayMs: typeof usedMinutes === 'number' && usedMinutes >= 0 ? Math.round(usedMinutes * 60000) : null,
    rules: rulesOf(s.app && s.app.rules),
    deviceTime: s.deviceTime ? { windows: rulesOf(s.deviceTime.windows), limits: rulesOf(s.deviceTime.limits) } : null,
  };
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const k of Object.keys(o)) deepFreeze(o[k]);
  }
  return o;
}

/** The whole object. session = main.js's session ({uid, name, studentId, studentName, ...}); only the safe fields are read. */
function buildSiteContext({ session, version, historyRows, settings, state, usedMinutes, bookmarks }) {
  if (!session || !session.studentId) return null;
  return deepFreeze({
    v: 1,
    profile: { uid: str(session.uid, 128), displayName: str(session.name, 100) },
    child: { id: str(session.studentId, 64), name: str(session.studentName, 100) },
    tool: toolOf({ settings, state, usedMinutes }),
    browser: {
      version: str(version, 40),
      platform: 'windows',
      history: historyOf(historyRows),
      bookmarks: bookmarksOf(bookmarks),
    },
  });
}

/**
 * The 'ed22:site' answer for one ipc event: the context only for the main frame of one of our tabs showing an ed22.org page
 * (isSite = main.js isEd22SiteUrl), else null. Subframes and other pages get nothing.
 */
function siteReply(event, { isTab, isSite, build }) {
  try {
    const wc = event && event.sender;
    const frame = event && event.senderFrame;
    if (!wc || !frame || !isTab(wc)) return null;
    if (wc.mainFrame && frame !== wc.mainFrame && frame.routingId !== wc.mainFrame.routingId) return null;
    if (frame.parent) return null;
    if (!isSite(frame.url)) return null;
    return build() || null;
  } catch {
    return null;
  }
}

module.exports = { buildSiteContext, siteReply, historyOf, stripUrl, toolOf, deepFreeze, HISTORY_MAX, TOOL_ID };
