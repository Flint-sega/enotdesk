// Узкий sandbox-preload для плавающего Host Mini-HUD (Волна 2).
// Нет доступа к Node, сети или window.enot — только фиксированные IPC-каналы HUD.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('enotHud', {
  onState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const h = (_event, payload) => cb(payload);
    ipcRenderer.on('enot:hud-state', h);
    return () => ipcRenderer.removeListener('enot:hud-state', h);
  },
  sendAction: (action) => ipcRenderer.send('enot:hud-action', String(action ?? '')),
  setCollapsed: (collapsed) => ipcRenderer.send('enot:hud-collapse', Boolean(collapsed)),
});
