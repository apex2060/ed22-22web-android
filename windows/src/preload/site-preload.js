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
