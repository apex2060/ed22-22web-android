'use strict';
/**
 * SecureLog — append-only, encrypted, hash-chained activity log.
 *
 * Properties:
 *  - Append-only API: there is no delete/edit method. The only removal is the
 *    automatic rolling-retention prune (default 183 days ≈ 6 months).
 *  - Every entry is AES-256-GCM encrypted (students cannot read/edit raw files).
 *  - Every entry carries an HMAC over its contents plus the previous entry's
 *    HMAC, forming a chain. Editing, reordering, inserting or deleting any
 *    entry breaks the chain and is reported as tampering.
 *  - A signed head pointer detects truncation (deleting the newest entries).
 *  - A signed anchor records where the chain resumes after retention pruning,
 *    so pruning is distinguishable from malicious deletion.
 *
 * Files (one segment per local calendar day):
 *   <dir>/seg-YYYY-MM-DD.jsonl   encrypted entries
 *   <dir>/head.json              signed {seq, h, ts, segment}
 *   <dir>/anchor.json            signed {logId, firstSeq, prev}
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DAY_MS = 86400000;
const GENESIS = '0'.repeat(64);
const SEG_RE = /^seg-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const pad = (n) => String(n).padStart(2, '0');
function localDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function derive(key, info) {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.from('ed22-22web'), Buffer.from(info), 32));
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function atomicWrite(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

class SecureLog {
  /**
   * @param {object} o
   * @param {string} o.dir           directory for log files
   * @param {Buffer} o.key           32-byte master key
   * @param {number} [o.retentionDays=183]
   * @param {() => number} [o.now]
   */
  constructor({ dir, key, retentionDays = 183, now = () => Date.now() }) {
    if (!Buffer.isBuffer(key) || key.length < 32) throw new Error('SecureLog requires a 32-byte key');
    this.dir = dir;
    this.retentionDays = retentionDays;
    this.now = now;
    this.encKey = derive(key, 'enc');
    this.macKey = derive(key, 'mac');
    this.headPath = path.join(dir, 'head.json');
    this.anchorPath = path.join(dir, 'anchor.json');
    this.tamperEvents = [];
    this.warnings = [];
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this._init();
  }

  // ---------- signing helpers ----------
  _mac(str) {
    return crypto.createHmac('sha256', this.macKey).update(str).digest('hex');
  }
  _signObj(obj) {
    const body = JSON.stringify(obj);
    return JSON.stringify({ body, mac: this._mac(body) });
  }
  _readSigned(file) {
    if (!fs.existsSync(file)) return { missing: true };
    try {
      const { body, mac } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!safeEqualHex(mac, this._mac(body))) return { invalid: true };
      return { value: JSON.parse(body) };
    } catch {
      return { invalid: true };
    }
  }
  _entryMac(e) {
    return this._mac(`${e.v}|${e.seq}|${e.ts}|${e.seg}|${e.prev}|${e.iv}|${e.ct}|${e.tag}`);
  }

  // ---------- init / verification ----------
  _init() {
    const segs = this.listSegmentDates();
    const anchor = this._readSigned(this.anchorPath);
    const head = this._readSigned(this.headPath);

    if (anchor.missing && head.missing && segs.length === 0) {
      // Brand-new log.
      this.anchor = { logId: crypto.randomUUID(), firstSeq: 1, prev: GENESIS, createdAt: this.now() };
      atomicWrite(this.anchorPath, this._signObj(this.anchor));
      this.head = { seq: 0, h: GENESIS, ts: 0, segment: null };
      this._writeHead();
      this.append('log_created', { logId: this.anchor.logId });
      return;
    }

    if (anchor.value) {
      this.anchor = anchor.value;
    } else {
      this._tamper({ reason: anchor.missing ? 'anchor_missing' : 'anchor_invalid' });
      this.anchor = { logId: 'unknown', firstSeq: 1, prev: GENESIS };
    }

    const result = this.verify();
    this.head = result.head;

    if (head.value) {
      if (head.value.seq > result.head.seq) {
        this._tamper({ reason: 'truncated', expectedSeq: head.value.seq, foundSeq: result.head.seq });
      } else if (head.value.seq === result.head.seq && head.value.h !== result.head.h) {
        this._tamper({ reason: 'head_mismatch', seq: head.value.seq });
      }
    } else {
      this._tamper({ reason: head.missing ? 'head_missing' : 'head_invalid' });
    }
    this._writeHead();

    if (this.tamperEvents.length) {
      this.append('tamper_detected', { events: this.tamperEvents.slice(0, 50), count: this.tamperEvents.length });
    }
    this.prune();
  }

  _tamper(evt) {
    this.tamperEvents.push({ ...evt, detectedAt: this.now() });
  }

  /** Walk the whole chain. Returns {ok, head, count, perSegment}. Records tamper events. */
  verify() {
    let expectSeq = this.anchor.firstSeq;
    let prevH = this.anchor.prev;
    let head = { seq: expectSeq - 1, h: prevH, ts: 0, segment: null };
    let count = 0;
    let ok = true;
    const perSegment = {};

    for (const date of this.listSegmentDates()) {
      const lines = this._rawLines(date);
      lines.forEach((line, idx) => {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          // A torn final write after a crash looks like this; it never became the head.
          this.warnings.push({ reason: 'unparseable_line', segment: date, line: idx + 1 });
          return;
        }
        const problems = [];
        if (e.seq !== expectSeq) problems.push(`seq ${e.seq} != expected ${expectSeq}`);
        if (e.prev !== prevH) problems.push('prev hash mismatch');
        if (e.seg !== date) problems.push('entry moved between segments');
        if (!safeEqualHex(e.h, this._entryMac(e))) problems.push('mac invalid');
        if (problems.length) {
          ok = false;
          this._tamper({ reason: 'chain_break', segment: date, line: idx + 1, seq: e.seq, problems });
        }
        // Resynchronise so later segments are still verified individually.
        prevH = e.h;
        expectSeq = (Number.isInteger(e.seq) ? e.seq : expectSeq) + 1;
        head = { seq: e.seq, h: e.h, ts: e.ts, segment: date };
        perSegment[date] = { lastSeq: e.seq, lastH: e.h };
        count++;
      });
    }
    return { ok, head, count, perSegment };
  }

  // ---------- writing ----------
  _writeHead() {
    atomicWrite(this.headPath, this._signObj(this.head));
  }

  _segPath(date) {
    return path.join(this.dir, `seg-${date}.jsonl`);
  }

  /** Append an entry. This is the ONLY way data enters the log. */
  append(type, data = {}) {
    const ts = this.now();
    // Segments are monotonic: if the clock moves backwards we keep writing
    // to the newest segment so the chain stays in file order.
    let seg = localDate(ts);
    if (this.head.segment && seg < this.head.segment) seg = this.head.segment;

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encKey, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify({ type, data }), 'utf8'), cipher.final()]);
    const e = {
      v: 1,
      seq: this.head.seq + 1,
      ts,
      seg,
      prev: this.head.h,
      iv: iv.toString('base64'),
      ct: ct.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    };
    e.h = this._entryMac(e);

    const file = this._segPath(seg);
    const fd = fs.openSync(file, 'a', 0o600);
    try {
      // If a previous crash left a torn line without a newline, terminate it.
      const size = fs.fstatSync(fd).size;
      let prefix = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        const rfd = fs.openSync(file, 'r');
        fs.readSync(rfd, last, 0, 1, size - 1);
        fs.closeSync(rfd);
        if (last[0] !== 0x0a) prefix = '\n';
      }
      fs.writeSync(fd, prefix + JSON.stringify(e) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.head = { seq: e.seq, h: e.h, ts, segment: seg };
    this._writeHead();
    return e.seq;
  }

  // ---------- reading ----------
  listSegmentDates() {
    return fs
      .readdirSync(this.dir)
      .map((f) => SEG_RE.exec(f))
      .filter(Boolean)
      .map((m) => m[1])
      .sort();
  }

  _rawLines(date) {
    const file = this._segPath(date);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.length > 0);
  }

  _decrypt(e) {
    const d = crypto.createDecipheriv('aes-256-gcm', this.encKey, Buffer.from(e.iv, 'base64'));
    d.setAuthTag(Buffer.from(e.tag, 'base64'));
    const pt = Buffer.concat([d.update(Buffer.from(e.ct, 'base64')), d.final()]).toString('utf8');
    return JSON.parse(pt);
  }

  /** Decrypted entries for one segment (local date). Unreadable entries are skipped. */
  readSegment(date) {
    const out = [];
    for (const line of this._rawLines(date)) {
      try {
        const e = JSON.parse(line);
        const { type, data } = this._decrypt(e);
        out.push({ seq: e.seq, ts: e.ts, type, data });
      } catch {
        /* reported by verify() */
      }
    }
    return out;
  }

  /** SHA-256 of a segment's raw bytes, so the server can later verify a pulled copy. */
  segmentDigest(date) {
    const file = this._segPath(date);
    if (!fs.existsSync(file)) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }

  /** Iterate every decrypted entry, oldest first. */
  scan(fn) {
    for (const date of this.listSegmentDates()) for (const e of this.readSegment(date)) fn(e, date);
  }

  // ---------- retention ----------
  /** Remove whole day-segments older than retentionDays. Records the prune in the chain. */
  prune() {
    const cutoff = localDate(this.now() - this.retentionDays * DAY_MS);
    const old = this.listSegmentDates().filter((d) => d < cutoff);
    if (!old.length) return [];
    let through = null;
    for (const date of old) {
      const lines = this._rawLines(date);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const e = JSON.parse(lines[i]);
          through = { seq: e.seq, h: e.h };
          break;
        } catch {
          /* skip torn line */
        }
      }
    }
    if (through) {
      this.anchor = { ...this.anchor, firstSeq: through.seq + 1, prev: through.h, prunedAt: this.now() };
      atomicWrite(this.anchorPath, this._signObj(this.anchor));
    }
    for (const date of old) fs.unlinkSync(this._segPath(date));
    this.append('retention_prune', { segments: old, throughSeq: through && through.seq, retentionDays: this.retentionDays });
    return old;
  }

  integrity() {
    return {
      logId: this.anchor.logId,
      chainOk: this.tamperEvents.length === 0,
      tamperEventCount: this.tamperEvents.length,
      tamperEvents: this.tamperEvents.slice(0, 20),
      warnings: this.warnings.length,
      firstSeq: this.anchor.firstSeq,
      headSeq: this.head.seq,
      headHash: this.head.h,
      oldestSegment: this.listSegmentDates()[0] || null,
      retentionDays: this.retentionDays,
    };
  }
}

module.exports = { SecureLog, localDate, DAY_MS };
