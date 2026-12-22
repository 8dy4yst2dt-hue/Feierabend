const { contextBridge, ipcRenderer } = require('electron');

// Schmale Brücke: Tab-Leiste <-> Hauptprozess
contextBridge.exposeInMainWorld('tabsApi', {
  select: id => ipcRenderer.send('tab-select', String(id)),
  settings: (x, y) => ipcRenderer.send('settings-menu', Number(x), Number(y)),
  unload: id => ipcRenderer.send('tab-unload', String(id)),
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s))
});
