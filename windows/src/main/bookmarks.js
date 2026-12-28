'use strict';
/**
 * Bookmarks for 22 Web (Windows). One document per page on that child's student record:
 *
 *   students/{studentId}/team/portfolio/bookmarks/{id}
 *   id = hex SHA-256 of the normalized URL
 *   { url, title, img, createdAt (timestamp), studentId }
 *
 * students/{studentId}/bookmarks/{id} matches role "bookmarks", allowed only when that role is in
 * student.team[uid].roles. A parent on the team does not have that role, so the write is denied.
 * students/{studentId}/team/bookmarks/{id} is not a document path (five segments). History already writes
 * students/{studentId}/team/portfolio/activity/{docId}, which the same rule allows for anyone on the team
 * (role == "team" and student.team[uid] != null). Bookmarks are the sibling collection.
 * profile/{parentUid}/bookmarks is not read or written. Rules are not changed here.
 *
 * img is an http(s) URL (og:image, otherwise the browser favicon, otherwise the page's icon), never image bytes.
 * The same normalized URL is the same document for that child. Each child's local copy and upload queue are
 * separate. PERMISSION_DENIED is not retried. The write still uses the signed-in parent's ID token.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { stripHeadless, hostOf, siteHost } = require('./policy');

const MENU_MAX = 20;
const WINDOW_MAX = 100;
const MAX_STORED = 200;
const MAX_ATTEMPTS = 8;

/**
 * http(s) URL: lower-case host, no username, password, hash, or default port, and (ed22.org pages) no headless parameter,
 * because the browser adds ?headless=true itself (older builds added ?headless=1; any value is stripped): the saved URL and the bookmark id stay what they were before it did.
 * '' when it isn't a page we can save.
 */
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
  u = new URL(stripHeadless(u.href));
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

function studentOk(studentId) {
  studentId = String(studentId || '');
  return !!(studentId && studentId.length <= 128 && !studentId.includes('/') && !/\s/.test(studentId));
}

/** Collection students/{studentId}/team/portfolio/bookmarks, or '' when the id is not usable. */
function bookmarkCollection(studentId) {
  if (!studentOk(studentId)) return '';
  return `students/${studentId}/team/portfolio/bookmarks`;
}

function bookmarkPath(studentId, id) {
  const c = bookmarkCollection(studentId);
  if (!c || !/^[a-f0-9]{64}$/.test(id || '')) return '';
  return `${c}/${id}`;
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
  constructor({ file, getToken, getStudentId, put, del, list, familyLinks, now = () => Date.now() }) {
    Object.assign(this, { file, getToken, getStudentId, put, del, list, familyLinks, now });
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
      const studentId = m && typeof m.studentId === 'string' ? m.studentId : '';
      if (!url || !id || !studentOk(studentId)) continue;
      if (m.family === true) continue; // old per-child copies of family bookmarks
      bookmarks.push({
        id,
        studentId: studentId.slice(0, 128),
        url,
        title: cleanTitle(m.title),
        img: pickImage({ og: m.img }),
        createdAt: epoch(m.createdAt),
        remote: m.remote === true,
      });
    }
    const pending = [];
    for (const m of Array.isArray(raw.pending) ? raw.pending : []) {
      if (!m || (m.op !== 'put' && m.op !== 'delete')) continue;
      if (typeof m.studentId !== 'string' || typeof m.id !== 'string' || !studentOk(m.studentId)) continue;
      pending.push({
        studentId: m.studentId,
        id: m.id,
        op: m.op,
        attempts: Number(m.attempts) || 0,
        denied: m.denied === true,
        reason: String(m.reason || ''),
      });
    }
    const family = [];
    for (const m of Array.isArray(raw.family) ? raw.family : []) {
      const url = normalizeUrl(m && m.url);
      if (url) family.push({ url, title: cleanTitle(m.title), img: '', createdAt: epoch(m.createdAt) });
    }
    this.state = { bookmarks, pending, family };
    return this.state;
  }

  _save() {
    const s = this._load();
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ bookmarks: s.bookmarks, pending: s.pending, family: s.family }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  _trim(studentId) {
    const s = this._load();
    const mine = s.bookmarks.filter((b) => b.studentId === studentId).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (mine.length <= MAX_STORED) return;
    const drop = new Set(mine.slice(MAX_STORED).map((b) => b.id));
    s.bookmarks = s.bookmarks.filter((b) => !(b.studentId === studentId && drop.has(b.id) && !s.pending.some((p) => p.studentId === studentId && p.id === b.id)));
  }

  _isFamily(id) {
    return this._load().family.some((f) => bookmarkId(f.url) === id);
  }

  /** This child's own bookmarks, then the family bookmarks (Library Links tagged 'bookmark') not already there, newest first. */
  _merged(studentId) {
    const s = this._load();
    const mine = s.bookmarks
      .filter((b) => b.studentId === studentId)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((b) => ({ url: b.url, title: b.title || '', img: b.img || '' }));
    const urls = new Set(mine.map((b) => b.url));
    return mine.concat(s.family.filter((f) => !urls.has(f.url)).map((f) => ({ url: f.url, title: f.title || '', img: '' })));
  }

  has(studentId, url) {
    const id = bookmarkId(url);
    if (!studentOk(studentId) || !id) return false;
    return this._load().bookmarks.some((b) => b.studentId === studentId && b.id === id) || this._isFamily(id);
  }

  /** [{url, title, img}] newest first, for this child only. No studentId. */
  publicList(studentId) {
    if (!studentOk(studentId)) return [];
    return this._merged(studentId).slice(0, WINDOW_MAX);
  }

  /** Bookmarks only: the sites (siteHost) of this child's bookmarks and the family bookmarks, all of them (not capped like publicList). */
  hosts(studentId) {
    if (!studentOk(studentId)) return new Set();
    return new Set(this._merged(studentId).map((b) => siteHost(hostOf(b.url))).filter(Boolean));
  }

  menuList(studentId) {
    return this.publicList(studentId).slice(0, MENU_MAX);
  }

  add({ studentId, url, title, img }) {
    studentId = String(studentId || '');
    const norm = normalizeUrl(url);
    const id = bookmarkId(norm);
    if (!studentOk(studentId) || !id) return null;
    const s = this._load();
    const sid = studentId.slice(0, 128);
    const existing = s.bookmarks.find((b) => b.studentId === sid && b.id === id);
    if (existing) return null;
    const row = {
      id,
      studentId: sid,
      url: norm,
      title: cleanTitle(title),
      img: pickImage({ og: img }),
      createdAt: this.now(),
      remote: false,
    };
    s.bookmarks.unshift(row);
    s.pending = s.pending.filter((p) => !(p.studentId === sid && p.id === id));
    s.pending.push({ studentId: sid, id, op: 'put', attempts: 0, denied: false, reason: '' });
    this._trim(sid);
    this._save();
    if (this.running) this.again = true;
    return row;
  }

  remove(studentId, url) {
    const id = bookmarkId(url);
    if (!studentOk(studentId) || !id) return false;
    const s = this._load();
    const row = s.bookmarks.find((b) => b.studentId === studentId && b.id === id);
    if (!row) return false;
    if (this._isFamily(id)) return false; // family bookmarks are changed only by the parent
    s.bookmarks = s.bookmarks.filter((b) => !(b.studentId === studentId && b.id === id));
    s.pending = s.pending.filter((p) => !(p.studentId === studentId && p.id === id));
    if (row.remote) s.pending.push({ studentId, id, op: 'delete', attempts: 0, denied: false, reason: '' });
    this._save();
    if (this.running) this.again = true;
    return true;
  }

  /** 'added' | 'removed' | 'rejected'. Already saved for this child -> remove. Another child's copy is left alone. */
  toggle(fields) {
    if (this.has(fields.studentId, fields.url)) return this.remove(fields.studentId, fields.url) ? 'removed' : 'rejected';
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
      const docPath = bookmarkPath(item.studentId, item.id);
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
        if (res && res.ok) justDeleted.add(`${item.studentId}|${item.id}`);
      } else {
        const row = s.bookmarks.find((b) => b.studentId === item.studentId && b.id === item.id);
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
          justPut.add(`${item.studentId}|${item.id}`);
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
    if (this.familyLinks) {
      let fam = null;
      try {
        fam = await this.familyLinks(token);
      } catch {
        fam = null;
      }
      if (fam) {
        s.family = familyOf(fam.docs, fam.uid);
        this._save();
      }
    }
    const students = new Set();
    const current = this.getStudentId ? this.getStudentId() : '';
    if (studentOk(current)) students.add(current);
    for (const b of s.bookmarks) if (studentOk(b.studentId)) students.add(b.studentId);
    for (const p of s.pending) if (studentOk(p.studentId)) students.add(p.studentId);
    for (const studentId of students) {
      let listed;
      try {
        listed = await this.list(token, studentId);
      } catch {
        listed = null;
      }
      if (!listed || !listed.ok) {
        if (listed && listed.denied) denied++;
        continue;
      }
      this._merge(studentId, listed.docs || [], justPut, justDeleted);
    }
    this._save();
    return { uploaded, failed, denied, queued: s.pending.filter((p) => !p.denied).length };
  }

  _merge(studentId, docs, justPut, justDeleted) {
    const s = this.state;
    const remote = new Map();
    for (const d of docs) {
      if (d && d.family === true) continue; // old per-child copies of family bookmarks: family bookmarks come from Library Links
      const url = normalizeUrl(d && d.url);
      if (!url) continue;
      const id = bookmarkId(url);
      if (d.id && d.id !== id) continue;
      if (justDeleted.has(`${studentId}|${id}`)) continue;
      remote.set(id, d);
    }
    const pendingOf = (id) => s.pending.find((p) => p.studentId === studentId && p.id === id && !p.denied);
    const kept = [];
    const seen = new Set();
    for (const b of s.bookmarks) {
      if (b.studentId !== studentId) {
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
        kept.push(this._fromRemote(studentId, b.id, remote.get(b.id), b.createdAt));
        seen.add(b.id);
        continue;
      }
      // Kept when it never reached the server, or this flush just wrote it and the list has not caught up.
      if (!b.remote || justPut.has(`${studentId}|${b.id}`)) {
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
      kept.push(this._fromRemote(studentId, id, d, epoch(d.createdAt)));
    }
    s.bookmarks = kept;
  }

  /** The collection we listed is the child. A studentId field on the document does not move the row. */
  _fromRemote(studentId, id, d, fallbackCreated) {
    const url = normalizeUrl(d.url);
    const created = epoch(d.createdAt) || fallbackCreated || this.now();
    return {
      id,
      studentId,
      url,
      title: cleanTitle(d.title),
      img: pickImage({ og: d.img }),
      createdAt: created,
      remote: true,
    };
  }
}

/** Family bookmarks from the parent's Library Links: tagged 'bookmark' (any case), not archived, created by the parent. Newest first. */
function familyOf(docs, uid) {
  return (docs || [])
    .filter((d) => d && d.createdBy === uid && d.archived !== true && Array.isArray(d.tags) && d.tags.some((t) => typeof t === 'string' && t.toLowerCase() === 'bookmark'))
    .map((d) => {
      const url = normalizeUrl((d.link && d.link.href) || (d.youtube && d.youtube.href) || (Array.isArray(d.images) && d.images[0] && d.images[0].src) || '');
      return url ? { url, title: cleanTitle(d.title), img: '', createdAt: epoch(d.createdOn) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

module.exports = {
  familyOf,
  BookmarkStore,
  normalizeUrl,
  bookmarkId,
  bookmarkPath,
  bookmarkCollection,
  pickImage,
  cleanTitle,
  PAGE_IMAGE_JS,
  MENU_MAX,
  WINDOW_MAX,
};
