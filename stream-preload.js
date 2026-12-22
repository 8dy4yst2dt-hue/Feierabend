const { contextBridge, ipcRenderer } = require('electron');

// Brücke zwischen Stream-Tab und Hauptprozess (mehr darf die Seite nicht)
contextBridge.exposeInMainWorld('streamApi', {
  ready: () => ipcRenderer.send('stream-ready'),
  start: input => ipcRenderer.send('stream-start', String(input)),
  stop: () => ipcRenderer.send('stream-stop'),
  fav: (label, action) => ipcRenderer.send('stream-fav', String(label), String(action)),
  openChat: () => ipcRenderer.send('stream-open-chat'),
  set: (key, value) => ipcRenderer.send('stream-set', String(key), value),
  onState: cb => ipcRenderer.on('stream-state', (_e, s) => cb(s))
});
