'use strict';
/**
 * Windows auto-update for 22Web (no electron-updater: the source of truth is Ed22's own Firestore doc).
 *
 *   content/apps  ->  windows.web22 = { versionName, url, sha256, portableUrl, ... }   (publicly readable)
 *
 * Flow: look for a newer version 2 minutes after start and every 6 hours -> download the setup file into userData
 * -> check its SHA-256 -> keep it "staged". A staged setup is installed silently at a safe moment: the next time 22Web
 * starts (before any window or sign-in) or when it is quit. Never while a child is using the browser. Never a downgrade.
 *
 * Only the NSIS install updates itself. A portable copy just logs that a newer version exists.
 * Setup runs with /S --updated --force-run, which reopens 22Web when it finishes. The install is per machine, so Windows
 * asks for administrator approval (UAC). If it is declined, the app keeps working and asks again after 24 hours.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHECK_FIRST_MS = 2 * 60 * 1000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 600 * 1024 * 1024;
// Only setup files published on this repo's releases are accepted, so changing the Firestore doc alone can't point
// the app at some other program. The checksum in the doc then catches a damaged or swapped file.
const URL_PREFIX = 'https://github.com/apex2060/ed22-22web-android/releases/download/';
const SETUP_RE = /^22Web-Setup-(\d+\.\d+\.\d+)\.exe$/;
const RELEASES_PAGE = 'https://github.com/apex2060/ed22-22web-android/releases';

/** [major, minor, patch] or null. Plain x.y.z only (no prerelease tags). */
function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** >0 when a is newer than b, <0 older, 0 same; NaN when either is not a version. */
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return NaN;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** Plain value from a Firestore REST field. Only what content/apps.windows.web22 needs. */
function fsValue(f) {
  if (!f || typeof f !== 'object') return undefined;
  if ('stringValue' in f) return f.stringValue;
  if ('integerValue' in f) return Number(f.integerValue);
  if ('booleanValue' in f) return f.booleanValue;
  if ('mapValue' in f) {
    const out = {};
    for (const [k, v] of Object.entries((f.mapValue && f.mapValue.fields) || {})) out[k] = fsValue(v);
    return out;
  }
  return undefined;
}

/**
 * The offer in a content/apps document, or null when it is missing or not safe to use.
 * { version, url, sha256, portableUrl }
 */
function parseOffer(doc) {
  const web22 = fsValue(doc && doc.fields && doc.fields.windows);
  const w = web22 && web22.web22;
  if (!w) return null;
  const version = String(w.versionName || '');
  const sha256 = String(w.sha256 || '').toLowerCase();
  const url = String(w.url || '');
  if (!parseVersion(version) || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (!url.startsWith(URL_PREFIX) || url.includes('?') || url.includes('#')) return null;
  const file = url.split('/').pop();
  const m = SETUP_RE.exec(file);
  if (!m || m[1] !== version) return null;
  // Release page for the portable "download it yourself" link: only this repo's releases (never a link from elsewhere).
  const rel = String(w.releaseUrl || '');
  const releaseUrl = rel.startsWith(RELEASES_PAGE + '/') && !/[?#\s]/.test(rel) ? rel : `${RELEASES_PAGE}/tag/windows-${version}`;
  return { version, url, sha256, portableUrl: String(w.portableUrl || ''), releaseUrl };
}

/**
 * What the Parent area shows about updates, from Updater.status (or null when this copy does not update itself).
 * Returns { text, canCheck, canRestart, releaseUrl }. fmtTime(ms) -> "1:45 PM".
 */
function statusView(st, fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) {
  if (!st) return { text: 'Updates are checked only by the installed Windows app.', canCheck: false, canRestart: false, releaseUrl: '' };
  const at = st.checkedAt ? ` (checked ${fmtTime(st.checkedAt)})` : '';
  switch (st.state) {
    case 'checking': return { text: 'Checking for updates…', canCheck: false, canRestart: false, releaseUrl: '' };
    case 'downloading': return { text: `Downloading update ${st.version}…`, canCheck: false, canRestart: false, releaseUrl: '' };
    case 'staged': return { text: `Update ${st.version} downloaded. It installs when you restart.`, canCheck: false, canRestart: true, releaseUrl: '' };
    case 'installing': return { text: `Installing update ${st.version}. Windows may ask for administrator approval.`, canCheck: false, canRestart: false, releaseUrl: '' };
    case 'portable': return { text: `Update ${st.version} is available. Portable copy: download the update from the release page.`, canCheck: true, canRestart: false, releaseUrl: st.releaseUrl || RELEASES_PAGE };
    case 'none': return { text: `Up to date${at}`, canCheck: true, canRestart: false, releaseUrl: '' };
    case 'error': return { text: `Could not check for updates${at}: ${st.error || 'unknown error'}`, canCheck: true, canRestart: false, releaseUrl: '' };
    default: return { text: 'Not checked yet. Updates are checked 2 minutes after start and every 6 hours.', canCheck: true, canRestart: false, releaseUrl: '' };
  }
}

/** A short, readable reason for the Parent area (no URLs or file paths). */
function friendlyError(e) {
  const m = String((e && e.message) || e || '');
  if (/checksum/.test(m)) return 'the download did not match its checksum, so it was thrown away';
  if (/too large/.test(m)) return 'the download was too large';
  if (/^content\/apps \d+/.test(m) || /^download \d+/.test(m)) return `the server answered ${m.split(' ').pop()}`;
  if (/fetch|network|ENOTFOUND|ECONN|ERR_|timed? ?out/i.test(m)) return 'no internet connection';
  return m.slice(0, 80) || 'unknown error';
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

class Updater {
  /**
   * @param {object} o
   * @param {string} o.dir            where the setup file is kept (userData/ed22-update)
   * @param {string} o.currentVersion app.getVersion()
   * @param {string} o.projectId      Firestore project
   * @param {boolean} o.canInstall    false for portable copies: notify only
   * @param {function} o.fetchImpl    net.fetch
   * @param {function} o.spawnImpl    child_process.spawn
   * @param {function} o.log          (type, data) => void; versions and reasons only
   * @param {function} [o.now]
   */
  constructor({ dir, currentVersion, projectId, canInstall, fetchImpl, spawnImpl, log, now = Date.now }) {
    Object.assign(this, { dir, currentVersion, projectId, canInstall, fetchImpl, spawnImpl, now });
    this.log = (type, data) => { try { log(type, data); } catch { /* logging must never break updating */ } };
    this.stateFile = path.join(dir, 'staged.json');
    this.timer = null;
    this.busy = false;
    this.tried = false; // an install was started in this run
    // What the Parent area shows: state 'idle' | 'checking' | 'downloading' | 'none' | 'staged' | 'portable' | 'error' | 'installing'
    const staged = this._readState();
    this.status = staged && compareVersions(staged.version, currentVersion) > 0 && canInstall
      ? { state: 'staged', version: staged.version, checkedAt: 0 }
      : { state: 'idle', checkedAt: 0 };
  }

  _set(st) {
    this.status = { checkedAt: this.status.checkedAt, ...st };
  }

  start() {
    const run = () => this.check().catch(() => {});
    this.timer = setTimeout(() => {
      run();
      this.timer = setInterval(run, CHECK_EVERY_MS);
      if (this.timer.unref) this.timer.unref();
    }, CHECK_FIRST_MS);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.timer);
  }

  _readState() {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (parseVersion(s.version) && /^[0-9a-f]{64}$/.test(s.sha256) && /^22Web-Setup-[\d.]+\.exe$/.test(s.file)) return s;
    } catch { /* none */ }
    return null;
  }

  _writeState(s) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(s), { mode: 0o600 });
  }

  _clean(keepFile) {
    try {
      for (const f of fs.readdirSync(this.dir)) if (f !== keepFile && f !== 'staged.json') fs.rmSync(path.join(this.dir, f), { force: true });
    } catch { /* nothing to clean */ }
    if (!keepFile) fs.rmSync(this.stateFile, { force: true });
  }

  async _offer() {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/(default)/documents/content/apps`;
    const res = await this.fetchImpl(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`content/apps ${res.status}`);
    return parseOffer(await res.json());
  }

  /** Look for a newer version and stage it. Returns 'none' | 'notified' | 'staged' | 'busy'. */
  async check() {
    if (this.busy) return 'busy';
    this.busy = true;
    const prev = this.status;
    this._set({ state: 'checking' });
    try {
      const offer = await this._offer();
      const checkedAt = this.now();
      if (!offer || !(compareVersions(offer.version, this.currentVersion) > 0)) {
        this._clean(null);
        this.status = { state: 'none', checkedAt };
        return 'none';
      }
      if (!this.canInstall) {
        this.log('update_available', { from: this.currentVersion, to: offer.version, mode: 'portable' });
        this.status = { state: 'portable', version: offer.version, releaseUrl: offer.releaseUrl, checkedAt };
        return 'notified';
      }
      const staged = this._readState();
      if (staged && staged.version === offer.version && staged.sha256 === offer.sha256 && fs.existsSync(path.join(this.dir, staged.file))) {
        this.status = { state: 'staged', version: offer.version, checkedAt };
        return 'staged';
      }
      this.log('update_available', { from: this.currentVersion, to: offer.version, mode: 'installer' });
      this.status = { state: 'downloading', version: offer.version, checkedAt };
      await this._download(offer);
      this.status = { state: 'staged', version: offer.version, checkedAt };
      return 'staged';
    } catch (e) {
      this.log('update_failed', { stage: 'check', reason: String(e && e.message || e).slice(0, 120) });
      this.status = { state: 'error', error: friendlyError(e), checkedAt: this.now() };
      if (prev && prev.state === 'staged' && this._readState()) this.status = { ...prev }; // a downloaded update is still there
      return 'none';
    } finally {
      this.busy = false;
    }
  }

  async _download(offer) {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = `22Web-Setup-${offer.version}.exe`;
    const part = path.join(this.dir, `${file}.part`);
    const dest = path.join(this.dir, file);
    this._clean(null);
    const res = await this.fetchImpl(offer.url);
    if (!res.ok || !res.body) throw new Error(`download ${res.status}`);
    const len = Number(res.headers.get('content-length')) || 0;
    if (len > MAX_BYTES) throw new Error('download too large');
    const out = fs.createWriteStream(part, { mode: 0o600 });
    const hash = crypto.createHash('sha256');
    let size = 0;
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BYTES) throw new Error('download too large');
        hash.update(value);
        if (!out.write(value)) await new Promise((r) => out.once('drain', r));
      }
      await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    } catch (e) {
      out.destroy();
      fs.rmSync(part, { force: true });
      throw e;
    }
    if (hash.digest('hex') !== offer.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error('checksum mismatch');
    }
    fs.renameSync(part, dest);
    this._writeState({ version: offer.version, sha256: offer.sha256, file, tried: 0 });
    this.log('update_downloaded', { to: offer.version, bytes: size });
  }

  /**
   * Install the staged setup now, if there is one that is newer than this version, still matches its checksum, and
   * has not been tried in the last 24 hours. Resolves true when setup was started (the caller should quit).
   * opts.now: the parent pressed "Restart to update", so skip the 24-hour wait and the once-per-run rule (same checks otherwise).
   */
  async installStaged(opts = {}) {
    if (!this.canInstall || (this.tried && !opts.now)) return false;
    const s = this._readState();
    if (!s) return false;
    const file = path.join(this.dir, s.file);
    if (!(compareVersions(s.version, this.currentVersion) > 0)) { this._clean(null); this.status = { state: 'idle', checkedAt: this.status.checkedAt }; return false; }
    if (!opts.now && this.now() - (s.tried || 0) < RETRY_AFTER_MS) return false;
    try {
      if ((await sha256File(file)) !== s.sha256) throw new Error('staged file changed');
    } catch (e) {
      this.log('update_failed', { stage: 'verify', reason: String(e && e.message || e).slice(0, 120) });
      this._clean(null);
      this.status = { state: 'error', error: 'the downloaded update had changed, so it was deleted', checkedAt: this.status.checkedAt };
      return false;
    }
    this.tried = true;
    this._writeState({ ...s, tried: this.now() });
    this.log('update_install', { from: this.currentVersion, to: s.version });
    this._set({ state: 'installing', version: s.version });
    const started = await this._run(file);
    if (!started) this._set({ state: 'staged', version: s.version }); // approval declined: still downloaded, try again
    return started;
  }

  /** Start setup silently. Elevates through PowerShell (UAC) when this process is not already an administrator. */
  _run(file) {
    const args = ['/S', '--updated', '--force-run'];
    const spawnOpts = { detached: true, stdio: 'ignore', windowsHide: true };
    const viaPowerShell = () => new Promise((resolve) => {
      const q = (x) => `'${String(x).replace(/'/g, "''")}'`;
      const cmd = `try { Start-Process -FilePath ${q(file)} -ArgumentList ${args.map(q).join(',')} -Verb RunAs -ErrorAction Stop } catch { exit 1 }`;
      let p;
      try { p = this.spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', cmd], spawnOpts); } catch { return resolve(false); }
      p.on('error', () => resolve(false));
      p.on('exit', (code) => {
        if (code !== 0) this.log('update_failed', { stage: 'install', reason: 'administrator approval declined or setup could not start' });
        resolve(code === 0);
      });
    });
    return new Promise((resolve) => {
      let p;
      try { p = this.spawnImpl(file, args, spawnOpts); } catch { return resolve(viaPowerShell()); }
      let settled = false;
      p.on('error', () => { if (!settled) { settled = true; resolve(viaPowerShell()); } }); // 740: needs elevation
      setTimeout(() => { if (!settled) { settled = true; if (p.unref) p.unref(); resolve(true); } }, 1500);
    });
  }
}

module.exports = { Updater, parseVersion, compareVersions, parseOffer, statusView, friendlyError, sha256File, URL_PREFIX, RELEASES_PAGE };
