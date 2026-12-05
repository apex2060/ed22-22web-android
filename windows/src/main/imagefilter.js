'use strict';
/**
 * Picture filter decisions, the same as 22 Web for Android (core/ImageFilter.kt):
 * model = GantMan nsfw_model 1.2.0 MobileNetV2 1.4 224x224 (the Android .tflite converted to ONNX, same outputs),
 * 5 softmax outputs: drawings, hentai, neutral, porn, sexy. explicit = hentai + porn.
 *   explicit >= blur (0.80)                       -> blur on screen + report ("blurred")
 *   explicit >= report (0.50) or sexy >= 0.85     -> report only ("reported")
 * Reports carry addresses and scores only, never pixels (filter-check/1, what /project/mobile/cloud/filterCheck accepts).
 */
const CLASSES = ['drawings', 'hentai', 'neutral', 'porn', 'sexy'];
const SCHEMA = 'org.ed22.22web.filter-check/1';
const MODEL_NAME = 'gantman-nsfw-mobilenet_v2_140_224';
const MAX_URL = 2048;
const DAY_MS = 86400000;

const r3 = (v) => Math.round(v * 1000) / 1000;

function decide(probs, t = {}) {
  const th = { blur: 0.8, report: 0.5, suggestive: 0.85, ...t };
  const scores = {};
  CLASSES.forEach((c, i) => (scores[c] = r3(probs[i])));
  const explicit = probs[1] + probs[3];
  const suggestive = probs[4];
  const action = explicit >= th.blur ? 'blur' : explicit >= th.report || suggestive >= th.suggestive ? 'report' : 'none';
  return { action, explicit, suggestive, scores };
}

/** 64-bit difference hash from a 9x8 grayscale thumbnail (72 values 0..255, row-major), 16 hex chars. */
function dHash(gray) {
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    bits <<= 1n;
    if (gray[y * 9 + x] > gray[y * 9 + x + 1]) bits |= 1n;
  }
  return bits.toString(16).padStart(16, '0');
}

const httpUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim().slice(0, MAX_URL) : null);

/** The filter-check/1 body (same fields as Android ImageFilter.buildFilterCheck). */
function buildFilterCheck({ device, ts, pageUrl, host, category, kind, src, widthPx, heightPx, hash, verdict, logSeq }) {
  return {
    schema: SCHEMA,
    ts: new Date(ts).toISOString(),
    device,
    page: { url: httpUrl(pageUrl), host, category },
    image: { kind, src: httpUrl(src) || httpUrl(pageUrl), widthPx, heightPx, dHash: hash },
    model: { name: MODEL_NAME, scores: verdict.scores, explicit: r3(verdict.explicit), suggestive: r3(verdict.suggestive) },
    action: verdict.action === 'blur' ? 'blurred' : 'reported',
    logSeq,
    pixelsIncluded: false,
  };
}

/** At most maxPerHour reports, and one per picture (dHash) a day. */
class RateLimiter {
  constructor(maxPerHour = 30, now = () => Date.now()) {
    Object.assign(this, { maxPerHour, now, sent: [], seen: new Map() });
  }
  allow(key) {
    const t = this.now();
    const s = this.seen.get(key);
    if (s !== undefined && t - s < DAY_MS) return false;
    while (this.sent.length && t - this.sent[0] > 3600000) this.sent.shift();
    if (this.sent.length >= this.maxPerHour) return false;
    this.sent.push(t);
    this.seen.set(key, t);
    if (this.seen.size > 2000) this.seen.delete(this.seen.keys().next().value);
    return true;
  }
}

/** filterCheck HTTP status -> 'ok' (stored) | 'auth' (new token, retry) | 'retry' | 'drop'. 404 = this computer has no device doc yet: retry. */
function resultOf(status) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401) return 'auth';
  if (status === 0 || status === 404 || status === 429 || status >= 500) return 'retry';
  return 'drop';
}

/** BGRA bitmap (w*h*4) -> Float32 NCHW [1,3,224,224] RGB 0..1 (the ONNX model's input; Android feeds NHWC of the same values). */
function toTensorData(bgra, size = 224) {
  const n = size * size;
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    out[i] = bgra[i * 4 + 2] / 255;
    out[n + i] = bgra[i * 4 + 1] / 255;
    out[2 * n + i] = bgra[i * 4] / 255;
  }
  return out;
}

/** BGRA 9x8 bitmap -> 72 gray values (same weights as Android). */
function grayOf(bgra) {
  const g = new Array(72);
  for (let i = 0; i < 72; i++) g[i] = Math.floor((bgra[i * 4 + 2] * 299 + bgra[i * 4 + 1] * 587 + bgra[i * 4] * 114) / 1000);
  return g;
}


/**
 * Reports waiting to go to /project/mobile/cloud/filterCheck, saved in a file so they survive restarts and offline time.
 * auth() -> {token, device} (the explorerAuth session for this computer: token has the explorerDevice claim = device).
 */
class FilterQueue {
  constructor({ file, url, auth, resetAuth, fetchImpl, fs = require('fs'), now = () => Date.now(), max = 300, maxAgeMs = 7 * DAY_MS }) {
    Object.assign(this, { file, url, auth, resetAuth, fetchImpl, fs, now, max, maxAgeMs, busy: false });
    try { this.items = JSON.parse(fs.readFileSync(file, 'utf8')).items || []; } catch { this.items = []; }
  }
  _save() {
    try { this.fs.writeFileSync(this.file, JSON.stringify({ v: 1, items: this.items }), { mode: 0o600 }); } catch { /* best effort */ }
  }
  add(body) {
    this.items.push({ at: this.now(), body });
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    this._save();
  }
  /** Sends what it can; stops at the first failure that is not this report's fault. Returns counts. */
  async flush() {
    if (this.busy) return { sent: 0, dropped: 0, left: this.items.length };
    this.busy = true;
    let sent = 0, dropped = 0;
    try {
      this.items = this.items.filter((i) => this.now() - i.at < this.maxAgeMs);
      while (this.items.length) {
        const item = this.items[0];
        let status = 0;
        try {
          const a = await this.auth();
          const body = JSON.stringify(item.body);
          const res = await this.fetchImpl(this.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}`, 'X-Ed22-Device': a.device },
            body,
          });
          status = res.status;
        } catch { status = 0; }
        const r = resultOf(status);
        if (r === 'ok') { this.items.shift(); sent++; continue; }
        if (r === 'drop') { this.items.shift(); dropped++; continue; }
        if (r === 'auth' && this.resetAuth) this.resetAuth();
        break;
      }
    } finally {
      this._save();
      this.busy = false;
    }
    return { sent, dropped, left: this.items.length };
  }
}

module.exports = { FilterQueue, CLASSES, SCHEMA, MODEL_NAME, decide, dHash, buildFilterCheck, RateLimiter, resultOf, toTensorData, grayOf, httpUrl };
