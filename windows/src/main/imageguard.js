'use strict';
/**
 * The on-device picture filter (same steps as 22 Web for Android, ImageGuard.kt). Every scanIntervalMs while a page is shown:
 *  1. filter_scan.js (an isolated world, so the page can't change it) lists the visible <img>, <video> and <canvas> boxes,
 *  2. capturePage() copies what is on screen (in memory only),
 *  3. each box and the whole view are classified on this computer (onnxruntime-node),
 *  4. explicit pictures are blurred (and paused); explicit content that isn't one picture (a background, a video
 *     we can't single out) covers the page and pauses media; flags are logged and reported (no pixels).
 * Screen pixels are never written to disk or uploaded.
 */
const fs = require('fs');
const path = require('path');
const F = require('./imagefilter');

const WORLD = 1022;
const SCAN_JS = fs.readFileSync(path.join(__dirname, 'filter_scan.js'), 'utf8');
const PAUSE_JS = "document.querySelectorAll('video,audio').forEach(function(m){try{m.pause()}catch(e){}});";
const blurJs = (ids) => `(function(ids){ids.forEach(function(i){
  var el=document.querySelector('[data-ed22id="'+i+'"]'); if(!el) return;
  el.dataset.ed22blur='1'; el.style.setProperty('filter','blur(40px)','important');
  if(el.tagName==='VIDEO'){try{el.pause();}catch(e){}}
});})(${JSON.stringify(ids)});`;

class Classifier {
  constructor(modelPath) {
    this.modelPath = modelPath;
    this.session = null;
  }
  async load() {
    const ort = require('onnxruntime-node');
    this.ort = ort;
    this.session = await ort.InferenceSession.create(this.modelPath, { intraOpNumThreads: 2, interOpNumThreads: 1 });
    this.input = this.session.inputNames[0];
    this.output = this.session.outputNames[0];
    return this;
  }
  /** nativeImage -> 5 probabilities */
  async classify(img) {
    const bmp = img.resize({ width: 224, height: 224, quality: 'good' }).toBitmap();
    const t = new this.ort.Tensor('float32', F.toTensorData(bmp), [1, 3, 224, 224]);
    const out = await this.session.run({ [this.input]: t });
    return Array.from(out[this.output].data);
  }
}

class ImageGuard {
  /**
   * @param {object} o
   * @param {Classifier} o.classifier
   * @param {() => ({tab, url}|null)} o.current  the tab on screen (null = nothing to scan)
   * @param {(tab) => void} o.cover             explicit content we can't blur: cover the page
   * @param {(info) => void} o.flag             a new flagged picture: {tab, url, kind, src, rect, hash, verdict}
   */
  constructor({ classifier, current, cover, flag, intervalMs = 2500, thresholds = {} }) {
    Object.assign(this, { classifier, current, cover, flag, intervalMs, thresholds, busy: false, timer: null });
    this.verdicts = new Map(); // dHash -> verdict
  }
  start() {
    if (!this.timer) this.timer = setInterval(() => this.scan().catch(() => {}), this.intervalMs);
  }
  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
  async verdictOf(img) {
    const hash = F.dHash(F.grayOf(img.resize({ width: 9, height: 8, quality: 'good' }).toBitmap()));
    let v = this.verdicts.get(hash);
    const fresh = !v;
    if (!v) {
      v = F.decide(await this.classifier.classify(img), this.thresholds);
      this.verdicts.set(hash, v);
      if (this.verdicts.size > 1000) this.verdicts.delete(this.verdicts.keys().next().value);
    }
    return { hash, v, fresh };
  }
  async scan() {
    if (this.busy) return;
    const cur = this.current();
    if (!cur || !/^https?:/i.test(cur.url) || cur.tab.covered) return;
    const { tab } = cur;
    const wc = tab.view.webContents;
    const gen = tab.gen;
    this.busy = true;
    try {
      const raw = await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: SCAN_JS }]);
      const info = JSON.parse(raw || '{}');
      const shot = await wc.capturePage();
      if (shot.isEmpty() || tab.gen !== gen) return;
      const size = shot.getSize();
      const scale = size.width / (info.vw > 0 ? info.vw : size.width);
      const blur = [];
      let viewport = null;
      for (const it of Array.isArray(info.items) ? info.items : []) {
        const x = Math.max(0, Math.round(it.x * scale)), y = Math.max(0, Math.round(it.y * scale));
        const w = Math.min(size.width, Math.round((it.x + it.w) * scale)) - x, h = Math.min(size.height, Math.round((it.y + it.h) * scale)) - y;
        if (w < 48 || h < 48) continue;
        const { hash, v, fresh } = await this.verdictOf(shot.crop({ x, y, width: w, height: h }));
        if (v.action === 'none') continue;
        if (v.action === 'blur' && it.id) blur.push(it.id);
        if (fresh) this.flag({ tab, url: cur.url, kind: it.kind || 'img', src: it.src, w, h, hash, verdict: v });
      }
      const vp = await this.verdictOf(shot);
      if (vp.v.action !== 'none') viewport = vp;
      if (tab.gen !== gen) return;
      if (blur.length) await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: blurJs(blur) }]);
      if (viewport && !blur.length) {
        // explicit content that isn't one picture we could blur (CSS background, video, ...)
        if (viewport.fresh) this.flag({ tab, url: cur.url, kind: 'viewport', src: info.bg, w: size.width, h: size.height, hash: viewport.hash, verdict: viewport.v });
        if (viewport.v.action === 'blur') {
          await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: PAUSE_JS }]).catch(() => {});
          this.cover(tab);
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { ImageGuard, Classifier, PAUSE_JS };
