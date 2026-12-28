// Preload: единственный мост рендерера — window.enot с явным списком методов.
// Никаких произвольных IPC: каждое имя канала фиксировано, main проверяет отправителя.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('enot', {
  getSettings: () => ipcRenderer.invoke('enot:getSettings'),
  firstRunDone: () => ipcRenderer.invoke('enot:firstRunDone'),
  setLocale: (locale) => ipcRenderer.invoke('enot:setLocale', locale),
  setTheme: (theme) => ipcRenderer.invoke('enot:setTheme', String(theme ?? '')),
  setServerUrl: (url, opts) => ipcRenderer.invoke('enot:setServerUrl', url, opts),
  request: (operation, payload) => ipcRenderer.invoke('enot:request', operation, payload),
  openSignal: (params) => ipcRenderer.invoke('enot:openSignal', params),
  sendSignal: (message) => ipcRenderer.invoke('enot:sendSignal', message),
  captureStatus: (state, reason) => ipcRenderer.invoke('enot:captureStatus', { state, reason }),
  closeSignal: () => ipcRenderer.invoke('enot:closeSignal'),
  sources: () => ipcRenderer.invoke('enot:sources'),
  onDisplaysChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('enot:displays-changed', listener);
    return () => ipcRenderer.removeListener('enot:displays-changed', listener);
  },
  selectSource: (id) => ipcRenderer.invoke('enot:selectSource', id),
  selectPrimaryScreen: (opts) => ipcRenderer.invoke('enot:selectPrimaryScreen', opts),
  setAudioCapture: (enabled) => ipcRenderer.invoke('enot:setAudioCapture', Boolean(enabled)),
  hudUpdate: (payload) => ipcRenderer.invoke('enot:hudUpdate', payload ?? {}),
  hudClose: () => ipcRenderer.invoke('enot:hudClose'),
  fmSend: (opKey, data) => ipcRenderer.invoke('enot:fm-in', { opKey, data }),
  fmConsent: (allow) => ipcRenderer.invoke('enot:fm-consent', Boolean(allow)),
  onFmOut: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:fm-out', listener);
    return () => ipcRenderer.removeListener('enot:fm-out', listener);
  },
  onFmConsentReq: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:fm-consent-req', listener);
    return () => ipcRenderer.removeListener('enot:fm-consent-req', listener);
  },
  onHudAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('enot:hud-action', listener);
    return () => ipcRenderer.removeListener('enot:hud-action', listener);
  },
  openSystemSettings: (kind) => ipcRenderer.invoke('enot:openSystemSettings', String(kind ?? '')),
  requestPermission: (kind) => ipcRenderer.invoke('enot:requestPermission', String(kind ?? '')),
  appVersion: () => ipcRenderer.invoke('enot:appVersion'),
  relayUpload: (name, buffer) => ipcRenderer.invoke('enot:relayUpload', { name, buffer }),
  downloadRelayFile: (url, name) => ipcRenderer.invoke('enot:downloadRelayFile', { url: String(url ?? ''), name: String(name ?? '') }),
  sendFileLink: (link) => ipcRenderer.invoke('enot:sendFileLink', link),
  permissions: () => ipcRenderer.invoke('enot:permissions'),
  // Единое нативное окно (ADR 0041): авторизация оператора (токен только в RAM main),
  // прямое подключение в одно окно управления ПК, политика входящего доступа и недавние.
  authState: (opts) => ipcRenderer.invoke('enot:authState', opts ?? {}),
  authLogin: (payload) => ipcRenderer.invoke('enot:authLogin', payload ?? {}),
  authLogout: () => ipcRenderer.invoke('enot:authLogout'),
  onAuthChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:auth-changed', listener);
    return () => ipcRenderer.removeListener('enot:auth-changed', listener);
  },
  connectDirect: (payload) => ipcRenderer.invoke('enot:connectDirect', payload ?? {}),
  openManagementConsole: () => ipcRenderer.invoke('enot:openManagementConsole'),
  listMachines: () => ipcRenderer.invoke('enot:listMachines'),
  listContacts: () => ipcRenderer.invoke('enot:listContacts'),
  updateSessionPolicy: (payload) => ipcRenderer.invoke('enot:updateSessionPolicy', payload ?? {}),
  setCallerName: (name) => ipcRenderer.invoke('enot:setCallerName', String(name ?? '')),
  clearRecents: () => ipcRenderer.invoke('enot:clearRecents'),
  reportHostUiState: (payload) => ipcRenderer.invoke('enot:hostUiState', payload ?? {}),
  setupHomeAgent: () => ipcRenderer.invoke('enot:setupHomeAgent'),
  // Программа оператора (ADR 0033, этап 2): отдельное окно со страницей сервера
  // <сервер>/operator; ответ {ok, reason?, version?}, статус окна — onOperatorWindow.
  openOperatorWindow: () => ipcRenderer.invoke('enot:openOperatorWindow'),
  onOperatorWindow: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:operator-window', listener);
    return () => ipcRenderer.removeListener('enot:operator-window', listener);
  },
  // Помощь по ссылке без аккаунта (ADR 0039): main разбирает ссылку и открывает
  // её в окне оператора (сервер из настроек) или в браузере (чужой сервер).
  // Ответ {ok, kind?, reason?}; приглашение в рендерере не хранится.
  guestConnect: (link) => ipcRenderer.invoke('enot:guestConnect', String(link ?? '')),
  // Чат-виджет (спека владельца 02.10): рендерер отдаёт сообщения оператора в
  // main, обратно получает ответы из виджета и события жизненного цикла.
  chatWidgetMsg: (text) => ipcRenderer.send('enot:chat-widget-msg', String(text ?? '')),
  chatWidgetEnd: () => ipcRenderer.send('enot:chat-widget-end'),
  onChatWidgetOut: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, text) => callback(text);
    ipcRenderer.on('enot:chat-widget-out', listener);
    return () => ipcRenderer.removeListener('enot:chat-widget-out', listener);
  },
  // Арбитраж ввода (W-C4): события ввода несут opKey (claimId оператора host-роли);
  // claim/release — служебные кнопки оператора; attach/drop — жизненный цикл
  // операторов host-стороны; input-active — события смены активного вводчика.
  input: (event, opKey) => ipcRenderer.invoke('enot:input', event, opKey),
  inputClaim: (opKey) => ipcRenderer.invoke('enot:input-claim', opKey),
  inputRelease: (opKey) => ipcRenderer.invoke('enot:input-release', opKey),
  inputPass: (opKey, to) => ipcRenderer.invoke('enot:input-pass', opKey, to),
  inputViewOnly: (opKey, on) => ipcRenderer.invoke('enot:input-view-only', opKey, on),
  inputAttach: (claimId) => ipcRenderer.invoke('enot:input-attach', claimId),
  inputDrop: (claimId) => ipcRenderer.invoke('enot:input-drop', claimId),
  onInputActive: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:input-active', listener);
    return () => ipcRenderer.removeListener('enot:input-active', listener);
  },
  copy: (text, opts) => ipcRenderer.invoke('enot:copy', text, opts),
  clipWatch: (enabled) => ipcRenderer.invoke('enot:clipWatch', Boolean(enabled)),
  onClipChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, text) => callback(text);
    ipcRenderer.on('enot:clip-changed', listener);
    return () => ipcRenderer.removeListener('enot:clip-changed', listener);
  },
  // Интерактивная указка и рисование на экране хоста (ADR 0044)
  annotate: (payload, meta) => ipcRenderer.invoke('enot:annotate', payload, meta),
  annotateClear: () => ipcRenderer.invoke('enot:annotateClear'),
  // Самодиагностика подключения и безопасный экспорт отчёта (ADR 0044)
  runDiagnostics: () => ipcRenderer.invoke('enot:runDiagnostics'),
  exportDiagnostics: (reportText) => ipcRenderer.invoke('enot:exportDiagnostics', String(reportText ?? '')),
  // Прозрачное SHA-256 самообновление (Волна 4)
  checkSelfUpdate: () => ipcRenderer.invoke('enot:checkSelfUpdate'),
  installUpdate: () => ipcRenderer.invoke('enot:installUpdate'),
  // Установка машины (службы агента) из клиента (ADR 0029): main скачивает
  // setup и запускает install-скрипт с UAC; ответ {ok, reason?, log?}
  installAgentService: (code) => ipcRenderer.invoke('enot:installAgentService', { code }),
  // One-click (R04): репорт {sessionId,password} на hub — сеть только в main
  // (CSP рендерера connect-src 'self' file:); ответ {ok,status}
  joinReport: (server, token, creds) => ipcRenderer.invoke('enot:joinReport', server, token, creds),
  onSignal: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('enot:signal', listener);
    return () => ipcRenderer.removeListener('enot:signal', listener);
  },
  onUpdate: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:update', listener);
    return () => ipcRenderer.removeListener('enot:update', listener);
  },
  // One-click (R04): main разобрал enotdesk://join и просит автостарт сеанса
  onJoinStart: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:onJoinStart', listener);
    return () => ipcRenderer.removeListener('enot:onJoinStart', listener);
  },
  // Deep-link enotdesk://invite#token=…: main открыл /invite в окне оператора,
  // главное окно переключается на вкладку «Оператор» (без токена)
  onInvitePrefill: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, token) => callback(token);
    ipcRenderer.on('enot:invite-prefill', listener);
    return () => ipcRenderer.removeListener('enot:invite-prefill', listener);
  },
  // Deep-link enotdesk://guest?server=…&invite=… (Волна 1): предзаполнение вкладки «Подключиться»
  onGuestLink: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:guest-link', listener);
    return () => ipcRenderer.removeListener('enot:guest-link', listener);
  },
  // Действия из системного меню трея (Волна 1): toggle-accept | restart
  onTrayAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('enot:tray-action', listener);
    return () => ipcRenderer.removeListener('enot:tray-action', listener);
  },
});
