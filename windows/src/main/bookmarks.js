'use strict';
/**
 * Bookmarks for 22 Web (Windows). One document per page on the signed-in parent's profile:
 *
 *   profile/{parentUid}/bookmarks/{id}
 *   id = hex SHA-256 of the normalized URL
 *   { url, title, img, createdAt (timestamp), studentId }
 *
 * img is an http(s) URL (og:image, otherwise the browser favicon, otherwise the page's icon), never image bytes.
 * The same normalized URL updates the same document, so bookmarking a page twice does not create a second one.
 * A local copy is shown while offline; puts and deletes stay queued and retry. PERMISSION_DENIED is not retried.
 * Firestore rules for this path are not in this repo.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MENU_MAX = 20;
const WINDOW_MAX = 100;
const MAX_STORED = 200;
const MAX_ATTEMPTS = 8;

/** http(s) URL: lower-case host, no username, password, hash, or default port. '' when it isn't a page we can save. */
function normalizeUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  u.username = '';
  u.password = '';
  u.hash = '';
  let href;
  if (u.hostname.endsWith('.')) {
    const host = u.hostname.replace(/\.+$/g, '');
    if (!host) return '';
    const port = u.port ? `:${u.port}` : '';
    href = `${u.protocol}//${host}${port}${u.pathname || '/'}${u.search}`;
  } else {
    href = u.href;
  }
  return href.slice(0, 2048);
}

function bookmarkId(url) {
  const n = normalizeUrl(url);
  if (!n) return '';
  return crypto.createHash('sha256').update(n).digest('hex');
}

function bookmarkPath(uid, id) {
  uid = String(uid || '');
  if (!uid || uid.length > 128 || uid.includes('/') || /\s/.test(uid)) return '';
  if (!/^[a-f0-9]{64}$/.test(id || '')) return '';
  return `profile/${uid}/bookmarks/${id}`;
}

function cleanTitle(t) {
  return String(t || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** First usable http(s) image URL: og:image, then the platform favicon, then the page's icon. */
function pickImage({ og, icon, platform } = {}) {
  for (const c of [og, platform, icon]) {
    const n = normalizeUrl(c);
    if (n) return n;
  }
  return '';
}

function epoch(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

/**
 * Read in the page. Returns {og, icon} as absolute http(s) URLs ('' when missing).
 * og is og:image / twitter:image. icon is the best <link rel~=icon>, else /favicon.ico.
 */
const PAGE_IMAGE_JS = `(function(){
  function abs(raw){
    try {
      var u = new URL(String(raw || ''), location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      u.username = ''; u.password = ''; u.hash = '';
      return String(u.href || '').slice(0, 2048);
    } catch (e) { return ''; }
  }
  var og = '', icon = '';
  var metas = document.querySelectorAll('meta[property="og:image"], meta[property="og:image:url"], meta[name="og:image"], meta[name="twitter:image"]');
  for (var i = 0; i < metas.length && !og; i++) og = abs(metas[i].content);
  var links = document.querySelectorAll('link[rel]');
  var best = null, bestScore = -1;
  for (var j = 0; j < links.length; j++) {
    var rel = String(links[j].rel || '').toLowerCase();
    if (rel.indexOf('icon') < 0) continue;
    var score = rel.indexOf('apple-touch') >= 0 ? 1000 : 0;
    var sizes = links[j].getAttribute('sizes') || '';
    var m = String(sizes).match(/[0-9]+/);
    if (m) score += parseInt(m[0], 10) || 0;
    if (score >= bestScore) { bestScore = score; best = links[j]; }
  }
  if (best) icon = abs(best.href);
  if (!icon) {
    try { icon = abs(location.origin + '/favicon.ico'); } catch (e2) { icon = ''; }
  }
  return { og: og, icon: icon };
})()`;

class BookmarkStore {
  constructor({ file, getToken, getUid, put, del, list, now = () => Date.now() }) {
    Object.assign(this, { file, getToken, getUid, put, del, list, now });
    this.timer = null;
    this.running = false;
    this.again = false;
    this.state = null;
  }

  start() {
    this.stop();
    this.timer = setInterval(() => this.flush().catch(() => {}), 5 * 60 * 1000);
    setTimeout(() => this.flush().catch(() => {}), 15 * 1000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  _load() {
    if (this.state) return this.state;
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      raw = {};
    }
    const bookmarks = [];
    for (const m of Array.isArray(raw.bookmarks) ? raw.bookmarks : []) {
      const url = normalizeUrl(m && m.url);
      const id = bookmarkId(url);
      const uid = m && typeof m.uid === 'string' ? m.uid : '';
      if (!url || !id || !uid || uid.includes('/')) continue;
      bookmarks.push({
        id,
        uid: uid.slice(0, 128),
        url,
        title: cleanTitle(m.title),
        img: pickImage({ og: m.img }),
        createdAt: epoch(m.createdAt),
        studentId: String(m.studentId || '').slice(0, 64),
        remote: m.remote === true,
      });
    }
    const pending = [];
    for (const m of Array.isArray(raw.pending) ? raw.pending : []) {
      if (!m || (m.op !== 'put' && m.op !== 'delete')) continue;
      if (typeof m.uid !== 'string' || typeof m.id !== 'string') continue;
      pending.push({
        uid: m.uid,
        id: m.id,
        op: m.op,
        attempts: Number(m.attempts) || 0,
        denied: m.denied === true,
        reason: String(m.reason || ''),
      });
    }
    this.state = { bookmarks, pending };
    return this.state;
  }

  _save() {
    const s = this._load();
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ bookmarks: s.bookmarks, pending: s.pending }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  _trim(uid) {
    const s = this._load();
    const mine = s.bookmarks.filter((b) => b.uid === uid).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (mine.length <= MAX_STORED) return;
    const drop = new Set(mine.slice(MAX_STORED).map((b) => b.id));
    s.bookmarks = s.bookmarks.filter((b) => !(b.uid === uid && drop.has(b.id) && !s.pending.some((p) => p.uid === uid && p.id === b.id)));
  }

  has(uid, url) {
    const id = bookmarkId(url);
    if (!uid || !id) return false;
    return this._load().bookmarks.some((b) => b.uid === uid && b.id === id);
  }

  /** [{url, title, img}] newest first, for window.ed22 and the menu. No studentId. */
  publicList(uid) {
    return this._load().bookmarks
      .filter((b) => b.uid === uid)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, WINDOW_MAX)
      .map((b) => ({ url: b.url, title: b.title || '', img: b.img || '' }));
  }

  menuList(uid) {
    return this.publicList(uid).slice(0, MENU_MAX);
  }

  add({ uid, studentId, url, title, img }) {
    uid = String(uid || '');
    const norm = normalizeUrl(url);
    const id = bookmarkId(norm);
    if (!uid || uid.length > 128 || uid.includes('/') || /\s/.test(uid) || !id) return null;
    const s = this._load();
    const existing = s.bookmarks.find((b) => b.uid === uid && b.id === id);
    if (existing) return null;
    const row = {
      id,
      uid: uid.slice(0, 128),
      url: norm,
      title: cleanTitle(title),
      img: pickImage({ og: img }),
      createdAt: this.now(),
      studentId: String(studentId || '').slice(0, 64),
      remote: false,
    };
    s.bookmarks.unshift(row);
    s.pending = s.pending.filter((p) => !(p.uid === uid && p.id === id));
    s.pending.push({ uid: row.uid, id, op: 'put', attempts: 0, denied: false, reason: '' });
    this._trim(row.uid);
    this._save();
    if (this.running) this.again = true;
    return row;
  }

  remove(uid, url) {
    const id = bookmarkId(url);
    if (!uid || !id) return false;
    const s = this._load();
    const row = s.bookmarks.find((b) => b.uid === uid && b.id === id);
    if (!row) return false;
    s.bookmarks = s.bookmarks.filter((b) => !(b.uid === uid && b.id === id));
    s.pending = s.pending.filter((p) => !(p.uid === uid && p.id === id));
    if (row.remote) s.pending.push({ uid, id, op: 'delete', attempts: 0, denied: false, reason: '' });
    this._save();
    if (this.running) this.again = true;
    return true;
  }

  /** 'added' | 'removed' | 'rejected'. Already saved -> remove. */
  toggle(fields) {
    if (this.has(fields.uid, fields.url)) return this.remove(fields.uid, fields.url) ? 'removed' : 'rejected';
    return this.add(fields) ? 'added' : 'rejected';
  }

  docOf(row) {
    return {
      url: row.url,
      title: row.title || '',
      img: row.img || '',
      createdAt: new Date(row.createdAt || this.now()),
      studentId: row.studentId || '',
    };
  }

  async flush() {
    if (this.running) {
      this.again = true;
      return { skipped: true };
    }
    this.running = true;
    try {
      let last = { uploaded: 0, failed: 0, denied: 0, queued: 0 };
      do {
        this.again = false;
        last = await this._flushOnce();
      } while (this.again);
      return last;
    } finally {
      this.running = false;
    }
  }

  async _flushOnce() {
    const s = this._load();
    let token;
    try {
      token = await this.getToken();
    } catch {
      token = null;
    }
    const queuedNow = () => s.pending.filter((p) => !p.denied).length;
    if (!token) return { offline: true, uploaded: 0, failed: 0, denied: 0, queued: queuedNow() };
    let uploaded = 0;
    let failed = 0;
    let denied = 0;
    const justPut = new Set();
    const justDeleted = new Set();
    const work = s.pending.filter((p) => !p.denied && p.attempts < MAX_ATTEMPTS);
    for (const item of work) {
      const docPath = bookmarkPath(item.uid, item.id);
      if (!docPath) {
        item.denied = true;
        item.reason = 'bad_path';
        denied++;
        continue;
      }
      item.attempts += 1;
      let res;
      if (item.op === 'delete') {
        try {
          res = await this.del(token, docPath);
        } catch {
          res = { ok: false, reason: 'network' };
        }
        if (res && res.ok) justDeleted.add(`${item.uid}|${item.id}`);
      } else {
        const row = s.bookmarks.find((b) => b.uid === item.uid && b.id === item.id);
        if (!row) {
          item.done = true;
          continue;
        }
        try {
          res = await this.put(token, docPath, this.docOf(row));
        } catch {
          res = { ok: false, reason: 'network' };
        }
        if (res && res.ok) {
          row.remote = true;
          justPut.add(`${item.uid}|${item.id}`);
        }
      }
      if (res && res.ok) {
        item.done = true;
        uploaded++;
      } else if (res && res.denied) {
        item.denied = true;
        item.reason = 'PERMISSION_DENIED';
        denied++;
      } else {
        item.reason = (res && res.reason) || 'error';
        failed++;
      }
    }
    s.pending = s.pending.filter((p) => !p.done);
    const uids = new Set();
    const current = this.getUid ? this.getUid() : '';
    if (current) uids.add(current);
    for (const b of s.bookmarks) if (b.uid) uids.add(b.uid);
    for (const p of s.pending) if (p.uid) uids.add(p.uid);
    for (const uid of uids) {
      let listed;
      try {
        listed = await this.list(token, uid);
      } catch {
        listed = null;
      }
      if (!listed || !listed.ok) {
        if (listed && listed.denied) denied++;
        continue;
      }
      this._merge(uid, listed.docs || [], justPut, justDeleted);
    }
    this._save();
    return { uploaded, failed, denied, queued: s.pending.filter((p) => !p.denied).length };
  }

  _merge(uid, docs, justPut, justDeleted) {
    const s = this.state;
    const remote = new Map();
    for (const d of docs) {
      const url = normalizeUrl(d && d.url);
      if (!url) continue;
      const id = bookmarkId(url);
      if (d.id && d.id !== id) continue;
      if (justDeleted.has(`${uid}|${id}`)) continue;
      remote.set(id, d);
    }
    const pendingOf = (id) => s.pending.find((p) => p.uid === uid && p.id === id && !p.denied);
    const kept = [];
    const seen = new Set();
    for (const b of s.bookmarks) {
      if (b.uid !== uid) {
        kept.push(b);
        continue;
      }
      const p = pendingOf(b.id);
      if (p && p.op === 'put') {
        kept.push(b);
        seen.add(b.id);
        continue;
      }
      if (remote.has(b.id)) {
        kept.push(this._fromRemote(uid, b.id, remote.get(b.id), b.createdAt));
        seen.add(b.id);
        continue;
      }
      // Kept when it never reached the server, or this flush just wrote it and the list has not caught up.
      if (!b.remote || justPut.has(`${uid}|${b.id}`)) {
        kept.push(b);
        seen.add(b.id);
      }
    }
    for (const [id, d] of remote) {
      if (seen.has(id)) continue;
      const p = pendingOf(id);
      if (p && (p.op === 'delete' || p.op === 'put')) continue;
      const url = normalizeUrl(d.url);
      if (!url) continue;
      kept.push(this._fromRemote(uid, id, d, epoch(d.createdAt)));
    }
    s.bookmarks = kept;
  }

  _fromRemote(uid, id, d, fallbackCreated) {
    const url = normalizeUrl(d.url);
    const created = epoch(d.createdAt) || fallbackCreated || this.now();
    return {
      id,
      uid,
      url,
      title: cleanTitle(d.title),
      img: pickImage({ og: d.img }),
      createdAt: created,
      studentId: String(d.studentId || '').slice(0, 64),
      remote: true,
    };
  }
}

module.exports = {
  BookmarkStore,
  normalizeUrl,
  bookmarkId,
  bookmarkPath,
  pickImage,
  cleanTitle,
  PAGE_IMAGE_JS,
  MENU_MAX,
  WINDOW_MAX,
};
