(function () {
  // Returns visible media elements for 22Web's on-device image filter.
  var vw = window.innerWidth, vh = window.innerHeight;
  window.__ed22seq = window.__ed22seq || 0;
  var out = [];
  var els = document.querySelectorAll('img, video, canvas');
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    if (el.dataset.ed22blur === '1') {
      // Re-apply the blur if the page removed it, and skip re-classifying.
      if ((el.style.filter || '').indexOf('blur') < 0) el.style.setProperty('filter', 'blur(40px)', 'important');
      continue;
    }
    var r = el.getBoundingClientRect();
    if (r.width < 64 || r.height < 64) continue;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) continue;
    var cs = window.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) < 0.05) continue;
    if (!el.dataset.ed22id) el.dataset.ed22id = String(++window.__ed22seq);
    var src = el.currentSrc || el.src || '';
    if (src.indexOf('http') !== 0) src = '';
    out.push({ id: el.dataset.ed22id, kind: el.tagName.toLowerCase(), src: src, x: r.left, y: r.top, w: r.width, h: r.height, a: r.width * r.height });
  }
  out.sort(function (a, b) { return b.a - a.a; });
  return JSON.stringify({ vw: vw, vh: vh, items: out.slice(0, 16) });
})();
