// Preload окна оператора (ADR 0033, этап 2): окно показывает страницу С СЕРВЕРА
// (<сервер>/operator), поэтому мост минимальный — только «запомнить меня».
// Никакой сети, ввода, сигналинга: страница работает как в обычном браузере.
// main проверяет отправителя: окно оператора, главный фрейм, origin сервера.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('enotOperator', {
  // Признак нативного приложения Electron (ADR 0041): запрещает редиректы на сайт /downloads
  isDesktopApp: true,
  // доступно ли шифрование ОС (DPAPI/Keychain/keyring); нет — чекбокс не показывать
  credentialsAvailable: () => ipcRenderer.invoke('enot-op:credentials-available'),
  // сохранённые {login, password} для этого сервера или null; один раз за загрузку страницы
  credentialsLoad: () => ipcRenderer.invoke('enot-op:credentials-load'),
  credentialsSave: (creds) => ipcRenderer.invoke('enot-op:credentials-save', creds),
  credentialsClear: () => ipcRenderer.invoke('enot-op:credentials-clear'),
  // одноразовая предавторизация окна корпоративной консоли из RAM main-процесса
  takeConsoleInit: (nonce) => ipcRenderer.invoke('enot-op:take-console-init', nonce),
  // синхронный выход из консоли без перехода на /downloads: сбрасывает токен в main
  notifyLogout: () => ipcRenderer.invoke('enot-op:notify-logout'),
  // отдельное окно управления ПК (по аналогии с RuDesktop): токен живёт только
  // в RAM main-процесса и выдаётся ровно один раз целевому окну по nonce (SEC-008)
  openSessionWindow: (payload) => ipcRenderer.invoke('enot-op:open-session-window', payload),
  takeSessionWindowInit: (nonce) => ipcRenderer.invoke('enot-op:take-session-init', nonce),
  setWindowTitle: (title) => ipcRenderer.invoke('enot-op:set-title', title),
  closeCurrentWindow: () => ipcRenderer.invoke('enot-op:close-session-window'),
});
