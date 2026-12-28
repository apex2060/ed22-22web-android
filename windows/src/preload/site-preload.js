'use strict';
// Tabs (web pages). Only ed22.org pages get window.ed22 (main checks the frame's URL; see src/main/sitecontext.js):
// a read-only copy, set before the page's own scripts run. main.js fires 'ed22:ready' on DOMContentLoaded.
const { contextBridge, ipcRenderer } = require('electron');

let ctx = null;
try {
  ctx = ipcRenderer.sendSync('ed22:site');
} catch {
  ctx = null;
}
if (ctx && typeof ctx === 'object') contextBridge.exposeInMainWorld('ed22', ctx);

// Typed text: same capture as Android/Linux. Sent to main; main drops parent mode, ed22.org and over-cap days.
globalThis.__web22TypedSend = (entry) => { try { ipcRenderer.send('web22:typed', entry); } catch (e) {} };
/* 22 Web typed text: reports finished text from inputs, textareas and contenteditable boxes.
   Skips password / card / one-time-code fields and every ed22.org page. The host sets globalThis.__web22TypedSend(entry). */
(function () {
  if (globalThis.__web22Typed) return;
  globalThis.__web22Typed = true;
  var SKIP = { password: 1, hidden: 1, checkbox: 1, radio: 1, file: 1, submit: 1, button: 1, reset: 1, image: 1, range: 1, color: 1 };
  var last = typeof WeakMap === 'function' ? new WeakMap() : null;
  var timers = typeof WeakMap === 'function' ? new WeakMap() : null;
  function ed22(h) { return /(^|\.)ed22\.org$/i.test(h || ''); }
  function isEdit(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    var a = el.getAttribute && el.getAttribute('contenteditable');
    return a === '' || a === 'true' || a === 'plaintext-only';
  }
  function editable(el) {
    if (!el || el.nodeType !== 1) return null;
    if (isEdit(el)) {
      while (el.parentElement && isEdit(el.parentElement)) el = el.parentElement;
      return el;
    }
    var tag = el.tagName;
    if (tag === 'TEXTAREA') return el;
    if (tag === 'INPUT') return el;
    return null;
  }
  function sensitive(el) {
    if (!el) return true;
    if (el.tagName === 'INPUT') {
      var type = String(el.getAttribute('type') || 'text').toLowerCase();
      if (SKIP[type]) return true;
    }
    var ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac.indexOf('password') >= 0 || ac.indexOf('cc-') >= 0 || ac.indexOf('one-time-code') >= 0) return true;
    var idn = (String(el.getAttribute('name') || '') + ' ' + String(el.id || '')).toLowerCase();
    return /password|passwd|cvv|cvc|cardnumber|card-number|ssn/.test(idn);
  }
  function valueOf(el) {
    if (isEdit(el)) return el.innerText || el.textContent || '';
    return el.value || '';
  }
  function cleanUrl(href) {
    try { var u = new URL(href); u.username = ''; u.password = ''; return u.href.slice(0, 500); } catch (e) { return ''; }
  }
  function send(el, preset) {
    if (!el || ed22(location.hostname) || sensitive(el)) return;
    var text = String(preset != null ? preset : valueOf(el)).replace(/\s+/g, ' ').trim();
    if (!text) return;
    if (text.length > 500) text = text.slice(0, 500);
    var url = cleanUrl(location.href);
    if (!url || !/^https?:/i.test(url)) return;
    if (last && last.get(el) === url + '\n' + text) return;
    if (last) last.set(el, url + '\n' + text);
    var entry = { text: text, url: url, host: String(location.hostname || '').toLowerCase() };
    try { if (typeof globalThis.__web22TypedSend === 'function') globalThis.__web22TypedSend(entry); } catch (e) {}
  }
  function schedule(el) {
    if (!timers) return;
    clearTimeout(timers.get(el));
    timers.set(el, setTimeout(function () { send(el); }, 2500));
  }
  document.addEventListener('input', function (e) {
    var el = editable(e.target);
    if (el && !sensitive(el)) schedule(el);
  }, true);
  document.addEventListener('change', function (e) { var el = editable(e.target); if (el) send(el); }, true);
  document.addEventListener('blur', function (e) { var el = editable(e.target); if (el) send(el); }, true);
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form || !form.querySelectorAll) return;
    var nodes = form.querySelectorAll('input, textarea, [contenteditable]');
    for (var i = 0; i < nodes.length; i++) {
      var el = editable(nodes[i]) || nodes[i];
      send(el);
    }
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var el = editable(e.target);
    if (!el || sensitive(el)) return;
    var mod = e.ctrlKey || e.metaKey;
    var multi = el.tagName === 'TEXTAREA';
    if (multi && !mod) return;
    if (!multi && e.shiftKey && !mod) return;
    var text = valueOf(el);
    send(el, text);
  }, true);
})();
