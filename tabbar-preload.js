const { contextBridge, ipcRenderer } = require('electron');

// Schmale Brücke: Tab-Leiste <-> Hauptprozess
contextBridge.exposeInMainWorld('tabsApi', {
  select: id => ipcRenderer.send('tab-select', String(id)),
  settings: (x, y) => ipcRenderer.send('settings-menu', Number(x), Number(y)),
  pip: id => ipcRenderer.send('tab-pip', String(id)),
  unload: id => ipcRenderer.send('tab-unload', String(id)),
  win: what => ipcRenderer.send('win-ctl', String(what)),
  onStats: cb => ipcRenderer.on('stats', (_e, s) => cb(s)),
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s))
});
