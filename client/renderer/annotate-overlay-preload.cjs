// Preload прозрачного click-through оверлея указки/рисования (ADR 0044).
// Изолирован, sandbox: true, минимальный список каналов.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('enotAnnotate', {
  onEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('enot:annotate-event', listener);
    return () => ipcRenderer.removeListener('enot:annotate-event', listener);
  },
  onClear: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('enot:annotate-clear', listener);
    return () => ipcRenderer.removeListener('enot:annotate-clear', listener);
  },
  notifyIdle: (seq) => ipcRenderer.send('enot:annotate-idle', seq),
});
