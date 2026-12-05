// Copied unchanged from 22 Web for Android (app/src/main/assets/filter_scan.js, main aab2341).
(function () {
  // Returns visible media elements for 22Web's on-device image filter.
  var vw = window.innerWidth, vh = window.innerHeight;
  window.__ed22seq = window.__ed22seq || 0;
  var out = [];
  // Real http(s) URL of what is on screen (blob:/data: are skipped; native falls back to the page URL).
  function real(u) { return /^https?:\/\//i.test(u || '') ? String(u) : ''; }
  function first(list) { for (var k = 0; k < list.length; k++) { var u = real(list[k]); if (u) return u; } return ''; }
  function mediaSrc(el) {
    var tag = el.tagName.toLowerCase(), c = [el.currentSrc, el.src];
    if (tag === 'video') {
      var s = el.querySelectorAll('source');
      for (var j = 0; j < s.length; j++) c.push(s[j].src);
      c.push(el.poster);
    }
    return tag === 'canvas' ? '' : first(c);
  }
  function bgUrl(el) {
    var re = /url\(\s*(['"]?)(.*?)\1\s*\)/g, m, bg = window.getComputedStyle(el).backgroundImage || '';
    while ((m = re.exec(bg))) { var u = real(m[2]); if (u) return u; }
    return '';
  }
  // For the whole-screen sample: the CSS background url() under the middle of the screen, if any.
  var bg = '';
  try {
    var stack = document.elementsFromPoint(vw / 2, vh / 2);
    for (var b = 0; b < stack.length && !bg; b++) bg = bgUrl(stack[b]);
  } catch (e) {}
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
    var src = mediaSrc(el);
    out.push({ id: el.dataset.ed22id, kind: el.tagName.toLowerCase(), src: src, x: r.left, y: r.top, w: r.width, h: r.height, a: r.width * r.height });
  }
  out.sort(function (a, b) { return b.a - a.a; });
  return JSON.stringify({ vw: vw, vh: vh, bg: bg, items: out.slice(0, 16) });
})();
