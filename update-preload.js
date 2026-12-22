const { contextBridge, ipcRenderer } = require('electron');

// Brücke zwischen Update-Tab und Hauptprozess (mehr darf die Seite nicht)
contextBridge.exposeInMainWorld('updateApi', {
  ready: () => ipcRenderer.send('update-ready'),
  check: () => ipcRenderer.send('update-check'),
  snooze: days => ipcRenderer.send('update-snooze', Number(days)),
  setAuto: on => ipcRenderer.send('update-auto', !!on),
  install: () => ipcRenderer.send('update-install'),
  rollback: () => ipcRenderer.send('update-rollback'),
  restart: () => ipcRenderer.send('update-restart'),
  onState: cb => ipcRenderer.on('update-state', (_e, s) => cb(s))
});
