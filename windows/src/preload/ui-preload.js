'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ed22', {
  newTab: (url) => ipcRenderer.send('tab:new', url),
  closeTab: (id) => ipcRenderer.send('tab:close', id),
  switchTab: (id) => ipcRenderer.send('tab:switch', id),
  go: (input) => ipcRenderer.send('nav:go', input),
  back: () => ipcRenderer.send('nav:back'),
  forward: () => ipcRenderer.send('nav:forward'),
  reload: () => ipcRenderer.send('nav:reload'),
  stop: () => ipcRenderer.send('nav:stop'),
  home: () => ipcRenderer.send('nav:home'),
  openMenu: () => ipcRenderer.send('nav:menu'),
  setPanel: (open) => ipcRenderer.send('ui:panel', open),
  coverBack: () => ipcRenderer.send('cover:back'),
  onState: (cb) => ipcRenderer.on('tabs:state', (_e, s) => cb(s)),
  onFocusAddress: (cb) => ipcRenderer.on('ui:focus-address', () => cb()),

  // sign-in gate: Quick Connect code, then choose a child
  gate: {
    get: () => ipcRenderer.invoke('gate:get'),
    redeem: (code) => ipcRenderer.invoke('gate:redeem', String(code || '')),
    pick: (studentId) => ipcRenderer.invoke('gate:pick', String(studentId || '')),
    retry: () => ipcRenderer.invoke('gate:retry'),
    signOut: () => ipcRenderer.invoke('gate:signout'),
    onState: (cb) => ipcRenderer.on('gate:state', (_e, s) => cb(s)),
  },

  // parent area (the parent PIN gates everything below)
  parent: {
    info: () => ipcRenderer.invoke('parent:info'),
    verify: (pin) => ipcRenderer.invoke('parent:verify', String(pin || '')),
    lock: () => ipcRenderer.invoke('parent:lock'),
    history: (q) => ipcRenderer.invoke('parent:history', q || {}),
    stats: (q) => ipcRenderer.invoke('parent:stats', q || {}),
    switchChild: () => ipcRenderer.invoke('parent:switchChild'),
    signOut: () => ipcRenderer.invoke('parent:signOut'),
    settings: () => ipcRenderer.invoke('parent:settings'),
    setAccess: (type, value) => ipcRenderer.invoke('parent:setAccess', String(type || ''), String(value || '')),
    moreTime: () => ipcRenderer.invoke('parent:moreTime'),
    update: () => ipcRenderer.invoke('parent:update'),
    checkUpdate: () => ipcRenderer.invoke('parent:checkUpdate'),
    restartUpdate: () => ipcRenderer.invoke('parent:restartUpdate'),
    openRelease: (url) => ipcRenderer.invoke('parent:openRelease', String(url || '')),
  },
});
