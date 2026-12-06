'use strict';
// Electron smoke test for window.ed22 (run: xvfb-run npx electron test/electron/site-preload.smoke.js).
// Real site-preload.js + sitecontext.siteReply in a sandboxed, context-isolated tab; https is faked with protocol.handle.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const { siteReply, buildSiteContext } = require('../../src/main/sitecontext');

const PAGE = `<!doctype html><script>
  window.__r = { early: !!window.ed22, child: window.ed22 && window.ed22.child, frozen: false, events: [] };
  try { 'use strict'; window.ed22.child.name = 'x'; } catch (e) {}
  if (window.ed22) { window.__r.frozen = window.ed22.child.name === 'Matthew' && Object.isFrozen(window.ed22) && Object.isFrozen(window.ed22.child); try { window.ed22 = 1; } catch (e) {} window.__r.replaced = window.ed22 === 1; }
  window.addEventListener('ed22:ready', (e) => window.__r.events.push(e.detail && e.detail.child && e.detail.child.id));
</script><iframe src="https://us.ed22.org/frame"></iframe>`;
const FRAME = `<!doctype html><script>parent.postMessage({frame: !!window.ed22}, '*')</script>`;

app.whenReady().then(async () => {
  const ses = session.fromPartition('smoke');
  ses.protocol.handle('https', (req) => new Response(new URL(req.url).pathname === '/frame' ? FRAME : PAGE, { headers: { 'content-type': 'text/html' } }));
  const win = new BrowserWindow({ show: false, webPreferences: { partition: 'smoke', sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, '..', '..', 'src', 'preload', 'site-preload.js') } });
  const isSite = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && (x.hostname === 'ed22.org' || x.hostname.endsWith('.ed22.org')); } catch { return false; } };
  const ctx = buildSiteContext({ session: { uid: 'p1', name: 'Ryan', studentId: 'kid1', studentName: 'Matthew', email: 'no@x' }, version: '9.9.9', historyRows: [] });
  ipcMain.on('ed22:site', (e) => { e.returnValue = siteReply(e, { isTab: (wc) => wc === win.webContents, isSite, build: () => ctx }); });
  const wc = win.webContents;
  wc.on('dom-ready', () => { if (isSite(wc.getURL())) wc.executeJavaScript("window.ed22 && window.dispatchEvent(new CustomEvent('ed22:ready', { detail: window.ed22 }))"); });
  const results = {};
  const frameMsgs = [];
  for (const url of ['https://us.ed22.org/browser', 'https://example.com/']) {
    await wc.loadURL(url);
    await new Promise((r) => setTimeout(r, 400));
    if (url.includes('ed22')) frameMsgs.push(await wc.executeJavaScript('new Promise(r => { window.addEventListener("message", e => r(e.data)); setTimeout(() => r("none"), 500); document.querySelector("iframe").src += "?again"; })'));
    results[url] = await wc.executeJavaScript('JSON.stringify(window.__r)');
  }
  console.log(JSON.stringify({ results, frameMsgs }));
  const a = JSON.parse(results['https://us.ed22.org/browser']);
  const b = JSON.parse(results['https://example.com/']);
  const ok = a.early && a.child && a.child.id === 'kid1' && a.frozen && !a.replaced && a.events.length === 1 && a.events[0] === 'kid1'
    && !b.early && b.events.length === 0 && frameMsgs[0] && frameMsgs[0].frame === false;
  console.log(ok ? 'SMOKE OK' : 'SMOKE FAIL');
  app.exit(ok ? 0 : 1);
});
