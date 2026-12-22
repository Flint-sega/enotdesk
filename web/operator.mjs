// Браузерный оператор (spec §браузерный оператор): логин, claim, WS /signal,
// WebRTC-answer, ввод/чат/буфер/файлы — те же протоколы, что у desktop.
// Переиспользуются Electron-free модули: client/lib/* (протоколы, i18n, статистика),
// client/renderer/{dom,state}.js (хелперы и состояние без моста window.enot).
// Отличие от desktop: вместо preload-моста — fetch + нативный WebSocket этой страницы.

import { $, text, show, hide, setBusy, applyI18n, roleName } from '../client/renderer/dom.js';
import { state, operatorEndReasonText } from '../client/renderer/state.js';
import { t, setLocale, getLocale } from '../client/lib/i18n.mjs';
import { INPUT_KEYS, validateOutgoingSignal, GUEST_INVITE_RE } from '../client/lib/protocol.mjs';
import { parseChatMessage, chatMessage } from '../client/lib/chat.mjs';
import { parseClipMessage, clipMessage } from '../client/lib/clipboard-sync.mjs';
import {
  parseFileControl, createFileReceiver, createFileSender, createAcceptGate,
  fileMeta, fileAccept, makeFileId,
} from '../client/lib/file-transfer.mjs';
import { summarizeStats, formatQuality } from '../client/lib/rtc-stats.mjs';
import { wireBrowserInput } from './input-source.mjs';
import { createMachineResume, createLinkWatch, RESUME_TIMEOUT_MS } from './machine-resume.mjs';
import { bindTeam, teamRoute } from './team.js';
import { bindRecords } from './records.js';
import { bindAccount } from './account.js';

// Свой файл клиенту уходит только после его «Принять» (решение владельца 25.10):
// meta — сразу, куски — по file-accept; агент машины принимает сам и отвечает сразу.
const fileTx = createAcceptGate();

const COOKIE = 'enot_op';
// Роли страницы (B6 этап 1): аудитор входит в режим «только журнал» — история и
// журнал действий без подключения; права всё равно проверяет сервер (RBAC).
const ALLOWED_ROLES = ['admin', 'operator', 'auditor'];
const CONNECT_ROLES = ['admin', 'operator'];

// SEC-008: bearer-токен живёт только в памяти страницы — ни в cookie, ни в
// sessionStorage. Cookie enot_op несёт только роль (для выбора варианта HTML
// сервером); каждый /api и WS всё равно проверяется RBAC-ом с Bearer, поэтому
// подделанная роль даёт только вид страницы, не доступ. Перезагрузка страницы
// честно требует повторного входа.
let token = null;
let guestToken = null;
// Помощь по ссылке без аккаунта (ADR 0039): страница получает значение при отдаче,
// а смену выключателя в панели применяет сразу — и эта страница, и другие вкладки
// этого браузера (BroadcastChannel — только тот же источник). В чужом браузере
// поле исчезнет при перезагрузке; до того сервер честно откажет кодом.
let guestHelp = document.body.dataset.guestHelp === '1';
const guestHelpChannel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('enotdesk-operator');
function setGuestHelp(enabled) {
  guestHelp = enabled === true;
  document.body.dataset.guestHelp = guestHelp ? '1' : '0';
  const form = $('guest-form');
  if (form) { if (guestHelp) show(form); else hide(form); }
}
guestHelpChannel?.addEventListener('message', (e) => {
  if (e.data?.type === 'guest-help' && typeof e.data.enabled === 'boolean') setGuestHelp(e.data.enabled);
});

function parseGuestInvite(input) {
  let code = input.trim();
  if (!GUEST_INVITE_RE.test(code)) {
    try {
      const url = new URL(code);
      if (url.origin !== location.origin || url.pathname !== '/operator') return null;
      code = new URLSearchParams(url.hash.slice(1)).get('guest') ?? '';
    } catch { return null; }
  }
  return GUEST_INVITE_RE.test(code) ? code : null;
}

// Ссылка помощи в адресе строки (#guest=…): приглашение читаем один раз и
// убираем из адреса — по истории браузера и в реферере оно не расходится.
function takeGuestHash() {
  const value = new URLSearchParams(location.hash.slice(1)).get('guest');
  if (value !== null) history.replaceState(null, '', location.pathname + location.search);
  return value;
}

function readRoleCookie() {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(document.cookie ?? '');
  if (!m) return null;
  let role = m[1];
  try { role = decodeURIComponent(role); } catch { /* мусор — не роль */ }
  return ALLOWED_ROLES.includes(role) ? role : null;
}

function saveRoleCookie(role) {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${COOKIE}=${encodeURIComponent(role)}; path=/operator; SameSite=Strict${secure}`;
}

function forgetSession() {
  token = null;
  closeMachineAdd(); // одноразовый код машины не остаётся в DOM после выхода
  $('btn-nav-account')?.classList.add('hidden'); // без входа раздел аккаунта недоступен
  // «Выйти» видна всегда: до входа она уводит на главную (/downloads), владелец 20.10
  document.cookie = `${COOKIE}=; path=/operator; Max-Age=0; SameSite=Strict`;
}

async function api(method, path, body) {
  const hadToken = Boolean(token);
  const guestPath = path === '/rtc-config' || (method === 'POST' && path === `/sessions/${state.connect?.sessionId}/end`);
  const credential = guestPath && state.connect?.guest ? guestToken : token;
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  // bearer живёт в памяти страницы: после перезагрузки его нет, а истёкший
  // токен (рестарт с ротацией, смена пароля) — то же самое. Честно возвращаем
  // на форму входа вместо непонятного «Требуется авторизация» в форме.
  if (res.status === 401 && hadToken) {
    forgetSession();
    showOnly('view-login');
    text($('login-error'), t('web.session.expired'));
  }
  const json = await res.json().catch(() => null);
  // ADR 0037 (Р11): админу без обязательной 2FA сервер отвечает totp_setup_required —
  // ведём в «Аккаунт» с объяснением, а не показываем непонятную ошибку на месте
  if (res.status === 403 && json?.error?.code === 'totp_setup_required') requireTotpSetup();
  return { status: res.status, body: json };
}

function requireTotpSetup() {
  show($('account-totp-required'));
  showOnly('view-account');
}

// ---- сигналинг: нативный WebSocket вместо createSignalClient (тот mjs тянет 'ws') ----

let ws = null;
let keyErrorReset = null;
// слушатели ввода текущего сеанса: снимаются при конце сеанса — без этого
// каждый второй сеанс на той же странице дублирует ввод (ревью GLM-5.3 v0.3.0)
let inputDetach = null;
let privacyDimmed = false; // privacy MVP (v0.6): экран машины погашен
// оффер/ответ в полёте: replay 'approved' при переподключении не должен собрать второй pc
let offerStarting = false;
// RV-02-3: восстановление экрана machine-сеанса — решение принимает machine-resume.mjs
const resume = createMachineResume();
const linkWatch = createLinkWatch(); // «Проверяем связь…»: задержка пропала на 10 с (machine-сеанс)
let pcBornAt = 0; // создан текущий state.pc (makePc)
let resumeTimer = null; // контроль срока оффера machine-сеанса

function sendSignal(data) {
  const v = validateOutgoingSignal({ type: 'signal', data });
  if (!v.ok || !ws || ws.readyState !== 1) return; // некорректное не уходит, как в desktop
  ws.send(JSON.stringify({ type: 'signal', data }));
}

// Грейс-окно сигналинга (ADR 0013): сервер держит утверждённый сеанс и принимает
// переподключение теми же токенами. Длительность приходит от сервера в ready
// (graceMs, ENOT_GRACE_MS; до первого ready — дефолт 30 с). Авто-reconnect
// (живой сеанс 28.09, находка №6) — только для сеансов, дошедших до согласия:
// обрыв ДО approved сервер гасит мгновенно (fail-closed), и стучаться в убитый
// сеанс — бесполезные 4003 и ложный баннер (ревью 28.09). Окно ретраев —
// graceMs*2+10с (живой ретест 28.09: сервер обнаруживает смерть хоста ~20-30 с
// и держит грейс ещё graceMs — окно ровно graceMs истекало раньше, чем сервер
// переставал принимать возврат); настоящий конец — close 4003 от сервера.
let SIGNAL_GRACE_MS = 30_000;
let signalReconnectTimer = null;
let signalLostAt = 0;
// ready уже приходил с state:'approved' (первый вход в утверждённый сеанс или replay)
let graceEligible = false;

function stopSignalReconnect() {
  if (signalReconnectTimer) { clearTimeout(signalReconnectTimer); signalReconnectTimer = null; }
  signalLostAt = 0;
}

// №15 (ретест 28–29.09): видео-канал оператора умирал через 10-16 с (rtcGrace)
// и страница выходила из сеанса (state.connect=null) раньше, чем вернувшийся
// клиент присылал новый оффер — восстановление attended-видео было невозможно
// в принципе. По peer-reconnecting держим RTC-грейс не короче серверного
// graceMs (+ запас на детект disconnected): pc не рвём, новый оффер клиента
// доходит до живого doOperatorAnswer, который заменит pc целиком.
let rtcHoldTimer = null;
function holdRtcLinkLost() {
  const ms = SIGNAL_GRACE_MS > 0 ? SIGNAL_GRACE_MS + 10_000 : 0;
  if (ms <= 0) return; // сервер fail-closed (ENOT_GRACE_MS=0): сеанса в грейсе не будет
  if (rtcHoldTimer) clearTimeout(rtcHoldTimer);
  rtcHoldTimer = setTimeout(() => {
    rtcHoldTimer = null;
    // hold кончился, а pc так и не поднялся — в том числе если он ушёл в
    // 'failed'/'closed' ПРЯМО под hold (его ветка уважала hold и не рвала):
    // честный разрыв вместо вечного зомби-сеанса с мёртвым видео (№15 ревью v0.4.6)
    const st = state.pc?.connectionState;
    if (st === 'failed' || st === 'closed') rtcLinkLost();
  }, ms);
}
function rtcHoldActive() { return rtcHoldTimer != null; }
function clearRtcHold() {
  if (rtcHoldTimer) { clearTimeout(rtcHoldTimer); rtcHoldTimer = null; }
}

function reconnectWindowMs() {
  return SIGNAL_GRACE_MS > 0 ? SIGNAL_GRACE_MS * 2 + 10_000 : 0;
}

function signalExpired() {
  stopSignalReconnect();
  // Честный текст: «истёк грейс» — только если грейс существовал и сеанс дошёл
  // до согласия; ENOT_GRACE_MS=0 — сеанс погашен сразу, без всякого грейса
  // (ревью v0.4.3: единая семантика для таймерной и 4003-веток)
  showConnectForm(reconnectEndMessage());
}

function reconnectEndMessage() {
  if (!graceEligible) return t('web.reconnect.noGrace');
  return SIGNAL_GRACE_MS > 0 ? t('web.reconnect.expired') : t('web.reconnect.noGraceServer');
}

function scheduleSignalReconnect() {
  if (!state.connect || !graceEligible) return; // нет сеанса или сеанс не дошёл до approved
  if (!signalLostAt) signalLostAt = Date.now();
  const windowMs = reconnectWindowMs();
  if (!windowMs || Date.now() - signalLostAt >= windowMs) {
    // Окно истекло: честный конец вместо вечного баннера (дефект №1).
    signalExpired();
    return;
  }
  if (signalReconnectTimer) return;
  const delay = Math.min(1000 * 2 ** Math.floor((Date.now() - signalLostAt) / 2000), 5000);
  signalReconnectTimer = setTimeout(() => {
    signalReconnectTimer = null;
    if (state.connect && !ws) openSignal();
  }, delay);
}

function openSignal() {
  ws?.close(1000, 'reconnect');
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal`;
  const sock = new WebSocket(url);
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock || !state.connect) return;
    sock.send(JSON.stringify({
      type: 'auth', role: 'operator',
      sessionId: state.connect.sessionId, claimId: state.connect.claimId,
      token: state.connect.guest ? guestToken : token,
    }));
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg) onSignal(msg);
  };
  sock.onclose = (e) => {
    if (ws !== sock) return; // сокет закрыт ради нового (переподключение) — не мешаем
    ws = null;
    if (!state.connect) return;
    // 4003 — сервер знает, что сеанса нет: ретраиться бессмысленно, честный конец
    if (e?.code === 4003) {
      stopSignalReconnect();
      showConnectForm(reconnectEndMessage());
      return;
    }
    if (graceEligible) {
      // утверждённый сеанс: сервер держит грейс (ADR 0013) — пробуем вернуться
      // сами; ручная кнопка остаётся как запасной путь
      show($('op-reconnect'));
      text($('remote-status'), '');
      scheduleSignalReconnect();
    } else {
      // обрыв до согласия: сервер гасит сеанс мгновенно (fail-closed, ADR 0013) —
      // честное сообщение вместо 30 с ретраев в гарантированно убитый сеанс
      showConnectForm(t('web.reconnect.noGrace'));
    }
  };
}

function showStatus(value) {
  text($('remote-status'), value);
}

// Возврат статус-строки после временных сообщений: «Подключено» — только при
// живом соединении (state.pc), иначе честный нейтральный текст без сеанса.
function restoreStatus() {
  showStatus(state.pc ? t('status.connected') : t('web.status.idle'));
}

function showKeyError(key) {
  showStatus(t('op.keyUnsupported', { key }));
  clearTimeout(keyErrorReset);
  keyErrorReset = setTimeout(restoreStatus, 2000);
}

// Клавиатура сеанса идёт НА УДАЛЁННЫЙ ЭКРАН, но фокус страницы оставался в
// поле чата/терминала оператора — и все клавиши молча печатались в панель
// (приёмка 02.10: «в чате пишу, в блокноте нет»). Клик по видео снимает фокус
// со своих полей; индикатор в stage-bar показывает текущий маршрут клавиш.
function blurOperatorField() {
  const t = document.activeElement;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) t.blur();
}
let kbMode = null;
function setKeyboardMode(mode) {
  if (mode === kbMode) return;
  kbMode = mode;
  const el = $('kb-indicator');
  if (el) el.textContent = mode === 'remote' ? t('web.kb.remote') : t('web.kb.local');
}
// Индикатор маршрута не переживает сеанс: новый сеанс до первого нажатия
// показывал маршрут прошлого (ревью GLM-5.3).
function resetKeyboardMode() {
  kbMode = null;
  const el = $('kb-indicator');
  if (el) el.textContent = '';
}

// ---- состояния страницы ----

const VIEWS = ['view-login', 'view-denied', 'view-connect', 'view-machines', 'view-team', 'view-contacts', 'view-history', 'view-audit', 'view-account', 'op-waiting', 'op-reconnect', 'op-remote'];
// Рабочий стол (20.10): подключение к клиенту слева, разделы — вкладками в
// отдельном блоке справа. Пока открыт любой из них, левый блок подключения
// остаётся на месте у ролей, которые подключаются; правый блок помнит вкладку.
const PANEL_VIEWS = ['view-contacts', 'view-machines', 'view-team', 'view-history', 'view-audit'];
const PANEL_TAB = {
  'view-contacts': 'btn-nav-contacts', 'view-machines': 'btn-nav-machines', 'view-team': 'btn-nav-team',
  'view-history': 'btn-nav-history', 'view-audit': 'btn-nav-audit',
};
let lastPanel = null;
function showOnly(...ids) {
  const panel = ids.find((id) => PANEL_VIEWS.includes(id)) ?? null;
  const inWorkspace = Boolean(panel) || ids.includes('view-connect');
  const withConnect = inWorkspace && CONNECT_ROLES.includes(currentRole);
  for (const id of VIEWS) {
    const on = ids.includes(id) || (id === 'view-connect' && withConnect);
    (on ? show : hide)($(id));
  }
  (inWorkspace ? show : hide)($('workspace'));
  $('workspace')?.classList.toggle('no-connect', !withConnect);
  if (panel) lastPanel = panel;
  for (const [view, tab] of Object.entries(PANEL_TAB)) {
    const el = $(tab);
    if (!el) continue;
    el.classList.toggle('active', view === panel);
    if (view === panel) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  }
  // подключение без раздела справа: открываем последний (или первый доступный)
  if (inWorkspace && !panel) openDefaultPanel();
}
function openDefaultPanel() {
  const allowed = (id) => { const tab = $(PANEL_TAB[id]); return tab && !tab.classList.contains('hidden'); };
  const target = (lastPanel && allowed(lastPanel)) ? lastPanel : PANEL_VIEWS.find(allowed);
  if (!target || !records) return;
  if (target === 'view-contacts') records.showContacts();
  else if (target === 'view-history') records.showHistory();
  else if (target === 'view-audit') records.showAudit();
  else if (target === 'view-machines') showMachines();
  else if (target === 'view-team') showTeam();
}

function showConnectForm(message) {
  const wasGuest = state.connect?.guest === true;
  if (wasGuest) {
    guestToken = null;
    show($('btn-logout'));
  }
  stopSignalReconnect(); // страница покидает сеанс — авто-переподключение не нужно
  graceEligible = false; // новый сеанс: право на грейс считается заново
  stopMedia();
  state.connect = null;
  pendingClip = null;
  hide($('btn-op-clip-paste')); // текст сеанса не переживает сеанс
  hideJoinCard(); // G1: пароль сеанса для коллег не переживает сеанс
  showOnly(wasGuest ? 'view-login' : 'view-connect');
  if (message) text($(wasGuest ? 'guest-error' : 'conn-error'), message);
  hide($('op-term')); // панель терминала живёт только внутри сеанса
  hide($('btn-term-retry'));
  text($('op-term-out'), '');
  text($('op-term-status'), '');
  text($('remote-status'), '');
  text($('session-timer'), '');
}

function leaveSession(reason, message) {
  const { sessionId } = state.connect ?? {};
  const guest = state.connect?.guest === true;
  const closingSocket = ws;
  const ending = sessionId ? api('POST', `/sessions/${encodeURIComponent(sessionId)}/end`).catch(() => {}) : null;
  ws = null;
  showConnectForm(message);
  if (ending && !guest) void ending.finally(() => closingSocket?.close(1000, reason));
  else closingSocket?.close(1000, reason);
}

function stopMedia() {
  // wireBrowserInput возвращает ОБЪЕКТ {detach}, не функцию: вызов inputDetach?.()
  // кидал TypeError и ломал всю stopMedia со второго сеанса на странице
  // (ревью v0.4.3 — найдено конфирмером рантайм-прогоном)
  inputDetach?.detach?.();
  inputDetach = null;
  try { state.dc?.close(); } catch { /* уже закрыт */ }
  for (const ch of Object.values(state.dcs ?? {})) { try { ch.close(); } catch { /* уже закрыт */ } }
  try { state.pc?.close(); } catch { /* уже закрыт */ }
  state.pc = null; state.dc = null; state.dcs = null; state.fileRx = null; fileTx.cancel();
  state.iceQueue = [];
  $('remote-video').srcObject = null;
  clearRtcHold(); // сеанс закрыт — hold №15 не должен переживать его
  stopResumeTimer(); // контроль повторного оффера — тоже (RV-02-3)
  resume.reset();
  videoNote = null; // статус видео не протекает в следующий сеанс (v0.6)
  showHostHidden(false); // подпись «скрыл экран» — тоже
  privacyDimmed = false;
  hide($('btn-privacy')); // privacy-кнопка не переживает сеанс
  const qp = $('quality-preset'); // пресет качества тоже не переживает сеанс
  if (qp) qp.value = '';
  hide(qp);
  resetKeyboardMode(); // индикатор клавиш не переживает сеанс
  setControl(null); // статус управления не переживает сеанс (W-C4)
  resetParticipants(); // и список участников (ADR 0035)
  stopTimers();
}

// Таймер и качество — как в desktop (session-media.js).
let sessionTimer = null;
let qualityTimer = null;
function startTimers(pc) {
  // session-timer считается от СТАРТА сеанса: re-offer (грейс-переподключение
  // хоста) пересобирает pc, но не сбрасывает счётчик длительности (ревью v0.4.3)
  if (!sessionTimer) {
    const startedAt = Date.now();
    sessionTimer = setInterval(() => {
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      text($('session-timer'), `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`);
    }, 1000);
  }
  // quality-таймер всегда перезапускается — он следит за КОНКРЕТНЫМ pc
  stopQualityTimer();
  qualityTimer = setInterval(async () => {
    try {
      const summary = summarizeStats(await pc.getStats());
      if (pc.connectionState === 'connected') {
        // статус видео-хелпера живёт ПОВЕРХ качества (v0.6, ADR 0027):
        // ошибка видео не должна затираться таймером через 2 секунды.
        // machine-сеанс: задержка была и пропала на 10 с — ICE ждёт ответов на
        // проверки живости, медиа мертво, а соединение ещё «connected» (до 47 с).
        // Краткий обрыв (перезапуск агента — 1–2 с) в порог не попадает.
        const checking = Boolean(state.connect?.machineId) && linkWatch.unconfirmed({ rttMs: summary?.rttMs });
        const quality = checking ? t('op.checkingLink') : formatQuality(t('status.connected'), summary);
        showStatus(videoNote ? `${videoNote} · ${quality}` : quality);
      }
    } catch { /* соединение закрывается — не критично */ }
  }, 2000);
}

// Статус видео-хелпера machine-сеанса (ADR 0027): null = кадры идут (чистый
// статус), строка = честная причина («видео недоступно: …»).
let videoNote = null;
function setVideoStatus(note) {
  videoNote = note;
  if (note) showStatus(note);
}
// «Скрыть экран» у клиента помощи (приёмка 21.12): чёрные кадры приходили без
// объяснения. Хост сообщает тем же статусом (machine-video: paused, а когда
// снова показывает — running); страница кладёт подпись поверх поля.
function showHostHidden(hidden) {
  if (hidden) show($('op-remote-hidden')); else hide($('op-remote-hidden'));
}
function stopTimers() {
  clearInterval(sessionTimer); clearInterval(qualityTimer);
  sessionTimer = null; qualityTimer = null;
}
function stopQualityTimer() {
  clearInterval(qualityTimer);
  qualityTimer = null;
}

// ---- WebRTC: оператор отвечает на оффер клиента (host — offerer, как в desktop) ----

function makePc(iceServers, iceTransportPolicy = 'all') {
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy });
  pcBornAt = Date.now(); // RV-02-3: pc, созданный до потери агента, к новому процессу не подойдёт
  linkWatch.reset(); // новое соединение — задержка на нём ещё не измерялась
  pc.onicecandidate = (e) => { if (e.candidate) sendSignal({ candidate: e.candidate.toJSON() }); };
  // краткое дрожание сети самовосстанавливается — 10с грейс, 'failed' рвёт сразу.
  // Гвард `state.pc !== pc`: pc заменён новым оффером — его события и осиротевший
  // 10с-таймер не должны убивать НОВОЕ подключение (ревью v0.4.3, high).
  // rtcHold (№15): peer-reconnecting держит видео-сеанс до server-grace+10с —
  // вернувшийся клиент пришлёт новый оффер в живой doOperatorAnswer.
  let rtcGrace = null;
  pc.onconnectionstatechange = () => {
    if (state.pc !== pc) { if (rtcGrace) { clearTimeout(rtcGrace); rtcGrace = null; } return; }
    if (pc.connectionState === 'disconnected') {
      // Тик самовозобновляется, пока активен rtc-hold: по истечении hold
      // застрявший 'disconnected'/'failed' всё равно честно разрывается —
      // иначе сеанс с мёртвым видео висел бы вечно (ревью v0.4.4, №15)
      const tick = () => {
        rtcGrace = null;
        if (state.pc !== pc) return; // pc уже заменён — таймер чужой
        if (rtcHoldActive()) { rtcGrace = setTimeout(tick, 10_000); return; }
        rtcLinkLost();
      };
      // Гонка №15 (ревью v0.4.6): серверный peer-reconnecting при тихой
      // заморозке сети приходит позже (~20-26 с), чем выстрелил бы локальный
      // 10с-тик — hold взводим уже здесь, при живом серверном grace.
      if (!rtcHoldActive() && SIGNAL_GRACE_MS > 0) holdRtcLinkLost();
      rtcGrace ??= setTimeout(tick, 10000);
      return;
    }
    if (pc.connectionState === 'connected' && rtcGrace) { clearTimeout(rtcGrace); rtcGrace = null; }
    if (pc.connectionState === 'connected') {
      clearRtcHold(); // связь вернулась — hold больше не нужен
      stopResumeTimer(); // экран поднялся — повторный оффер не нужен (RV-02-3)
      resume.onConnected();
    }
    if (['failed', 'closed'].includes(pc.connectionState) && state.connect && !rtcHoldActive() && !resumeAfterFailure()) rtcLinkLost();
  };
  return pc;
}

function rtcLinkLost() {
  if (!state.connect) return;
  const message = operatorEndReasonText('rtc');
  // RV-02-3: сеанс машины без экрана некому закрыть — у клиента помощи нет
  // человека, аренду продлевает сам агент. Уходим, как помощник по ссылке:
  // сеанс закрывается на сервере, машина свободна для нового подключения.
  if (state.connect.guest || state.connect.machineId) leaveSession('rtc', message);
  else showConnectForm(message);
}

// ---- RV-02-3: восстановление экрана machine-сеанса ----
// Офферит оператор, поэтому новый оффер после потери медиа обязана сделать
// страница; когда именно — решает machine-resume.mjs (чистая логика с тестами).

function resumePc() {
  return state.pc
    ? { state: state.pc.connectionState, hasRemote: !!state.pc.remoteDescription, bornAt: pcBornAt }
    : null;
}
function stopResumeTimer() {
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
}
// true — экран собирается заново (повторный оффер); false — честный разрыв, как раньше
function resumeAfterFailure() {
  if (!state.connect?.machineId) return false;
  if (resume.onFailed() !== 'offer') return false; // null или 'leave'
  void resumeMachineOffer();
  return true;
}
// Контроль срока оффера: ответ агента должен прийти, а экран подняться; иначе
// оффер повторяется (machine-resume.mjs считает) либо сеанс честно закрывается —
// вместо «утверждённого» сеанса с мёртвым экраном.
function armOfferWatch() {
  stopResumeTimer();
  if (!state.connect?.machineId) return;
  resumeTimer = setTimeout(() => {
    resumeTimer = null;
    if (!state.connect?.machineId || !state.pc) return;
    const action = resume.onOfferTimeout(resumePc(), Date.now() - pcBornAt);
    if (action === 'offer') void resumeMachineOffer();
    else if (action === 'leave') rtcLinkLost(); // офферы исчерпаны
    else if (action === 'wait') armOfferWatch(); // ответ есть, связь ещё собирается
  }, RESUME_TIMEOUT_MS);
}
// Повторный оффер: прежний pc и его каналы закрываются ДО нового оффера (как в
// doOperatorAnswer) — кандидаты прежнего оффера не попадают в новый pc.
async function resumeMachineOffer() {
  if (!state.connect?.machineId || offerStarting) return;
  offerStarting = true;
  try {
    inputDetach?.detach?.();
    inputDetach = null;
    try { state.pc?.close(); } catch { /* уже закрыт */ }
    state.pc = null; state.dc = null; state.dcs = {};
    state.fileRx = null; fileTx.cancel();
    state.iceQueue = [];
    showOnly('op-remote');
    showStatus(t('op.clientReconnecting'));
    await machineOffer();
  } finally { offerStarting = false; }
}

function drainIce(pc) {
  for (const c of state.iceQueue) pc.addIceCandidate(c).catch(() => { /* устаревший кандидат */ });
  state.iceQueue = [];
}

// Ответы на офферы строго последовательно: два конкурентных вызова оставляли
// зомби-pc и таймеры на мёртвом pc (ревью v0.4.3, medium).
let answerChain = Promise.resolve();

function operatorAnswer(offerSdp) {
  const run = answerChain.catch(() => {}).then(() => doOperatorAnswer(offerSdp));
  answerChain = run.catch(() => {});
  return run;
}

async function doOperatorAnswer(offerSdp) {
  const connection = state.connect;
  if (!connection) return;
  // Чистку старого pc/каналов делаем ДО await (ревью v0.4.3): в окне
  // await rtc-config кандидаты нового оффера уходили в СТАРЫЙ pc и терялись.
  // Очередь кандидатов НЕ чистим: чужая генерация отбрасывается новым pc
  // по ufrag нативно, своя — доезжает через drainIce (wipe стирал кандидаты
  // «своего» оффера в гонке — ревью v0.4.3 доводка).
  try { state.pc?.close(); } catch { /* уже закрыт */ }
  state.pc = null;
  state.dc = null;
  state.dcs = {};
  state.fileRx = null;
  fileTx.cancel();
  const cfg = await api('GET', '/rtc-config');
  if (state.connect !== connection) return;
  const pc = makePc(cfg.body?.iceServers ?? [], cfg.body?.iceTransportPolicy);
  state.pc = pc;
  // Каналы данных приходят от клиента-офферера (ADR 0014): answer не может
  // добавлять новые m=секции — созданные здесь каналы не согласуются никогда
  // (найдено живым сеансом 25.09: видео работало, ввод/чат/файлы молчали).
  pc.ondatachannel = (e) => {
    const ch = e.channel;
    state.dcs ??= {};
    state.dcs[ch.label] = ch;
    if (ch.label === 'input') {
      state.dc = ch;
      wireControlChannel(ch); // гранты арбитража и статус видео (W-C4/W-C5)
      state.dc.onopen = () => {
        // #remote-video один на все сеансы страницы: прежние слушатели снимаем,
        // иначе каждый второй сеанс дублирует ввод (ревью GLM-5.3 v0.3.0);
        // wireBrowserInput возвращает {detach} — вызов метода, не самого объекта
        inputDetach?.detach?.();
        inputDetach = wireBrowserInput($('remote-video'), (obj) => {
          try { state.dc.send(JSON.stringify(obj)); } catch { /* канал закрывается */ }
        }, { keys: new Set(INPUT_KEYS), onUnsupported: showKeyError, onVideoPointerDown: blurOperatorField, onKeyboardRoute: setKeyboardMode });
      };
      if (state.dc.readyState === 'open') state.dc.onopen();
    } else if (ch.label === 'chat') {
      ch.onmessage = (m) => {
        const msg = parseChatMessage(m.data);
        if (msg) appendIncomingChat(msg);
      };
    } else if (ch.label === 'clip') {
      ch.onmessage = (m) => {
        const msg = parseClipMessage(m.data);
        if (msg) incomingClip(msg.text);
      };
    } else if (ch.label === 'file') {
      ch.binaryType = 'arraybuffer';
      ch.onmessage = (m) => fileMessage(ch, m.data);
    }
  };
  pc.ontrack = (e) => { $('remote-video').srcObject = e.streams[0] ?? new MediaStream([e.track]); };
  startTimers(pc);
  await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  drainIce(pc);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  sendSignal({ description: { type: 'answer', sdp: pc.localDescription.sdp } });
}

// Machine-сеанс (R09): оператор — оферер, агент отвечает answer'ом без медиа.
// W-U6 (v0.5): каналы term + chat + file. Чат и файлы в machine-сеансе —
// в одну сторону: агент показывает сообщение тостом консольному пользователю
// и сохраняет файлы в общую папку (обратных направлений в v0.5 нет).
async function machineOffer() {
  try {
    const cfg = await api('GET', '/rtc-config');
    const pc = makePc(cfg.body?.iceServers ?? []);
    // epoch-guard: 'ended' во время await обнуляет connect — не воскрешаем pc
    if (!state.connect) { try { pc.close(); } catch { /* уже закрыт */ } return; }
    state.pc = pc;
    state.iceQueue = [];
    const termCh = pc.createDataChannel('term');
    wireTermChannel(termCh);
    const chatCh = pc.createDataChannel('chat');
    chatCh.onmessage = (m) => {
      const msg = parseChatMessage(m.data);
      if (msg) appendIncomingChat(msg);
    };
    const fileCh = pc.createDataChannel('file');
    fileCh.binaryType = 'arraybuffer';
    fileCh.onmessage = (m) => fileMessage(fileCh, m.data);
    // v0.6 (ADR 0027): видео machine-сеанса — recvonly-трансивер в исходном
    // offer; агент отвечает sendonly и кладёт кадры хелпера replaceTrack'ом
    // (без ренеготиации). Канал input — ввод/privacy оператора → хелпер.
    pc.addTransceiver('video', { direction: 'recvonly' });
    const inputCh = pc.createDataChannel('input');
    wireControlChannel(inputCh); // гранты арбитража и статус видео (W-C4/W-C5)
    inputCh.onopen = () => {
      // #remote-video один на все сеансы страницы: прежние слушатели снимаем
      inputDetach?.detach?.();
      inputDetach = wireBrowserInput($('remote-video'), (obj) => {
        try { inputCh.send(JSON.stringify(obj)); } catch { /* канал закрывается */ }
      }, { keys: new Set(INPUT_KEYS), onUnsupported: showKeyError, onVideoPointerDown: blurOperatorField, onKeyboardRoute: setKeyboardMode });
    };
    if (inputCh.readyState === 'open') inputCh.onopen();
    privacyDimmed = false;
    text($('btn-privacy'), t('web.privacy.off'));
    show($('btn-privacy'));
    show($('quality-preset')); // пресет качества — только в machine-сеансе
    state.dcs = { term: termCh, chat: chatCh, file: fileCh, input: inputCh };
    pc.ontrack = (e) => {
      // ADR 0027: агент отвечает replaceTrack'ом на transceiver без трека —
      // у track нет msid, e.streams пуст; живьём на v0.6.0 (V8-приёмка).
      $('remote-video').srcObject = e.streams[0] ?? new MediaStream([e.track]);
      // кадры пошли — статус «нет видео» больше не нужен
      setVideoStatus(null);
    };
    startTimers(pc);
    // Повторное открытие терминала (R09): новый DataChannel требует
    // ренеготиации. Первый раунд — offer ниже, поэтому пока нет remote
    // description, хук молчит; дальше каждый новый канал офферится сам.
    // Агент (answerTermOffer) отвечает на каждый offer, пока жив сеанс.
    pc.onnegotiationneeded = async () => {
      if (!pc.remoteDescription) return;
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendSignal({ description: { type: 'offer', sdp: pc.localDescription.sdp } });
      } catch { /* раунд не собрался — дедлайн открытия честно отчитается */ }
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendSignal({ description: { type: 'offer', sdp: pc.localDescription.sdp } });
    armOfferWatch(); // RV-02-3: ответ агента и экран — под контролем срока
  } catch {
    // честный откат: оффер не собрался (нет rtc-config и т.п.)
    showConnectForm();
    text($('conn-error'), t('common.serverError'));
  }
}

// ---- Арбитраж ввода (W-C4): статус и кнопки браузерного оператора ----
// Кнопки не гейтят отправку событий (хост отбрасывает не-активного сам) —
// только честный статус и служебные claim/release по input-каналу.

function setControl(granted) {
  const st = $('control-status');
  if (granted !== true && granted !== false) {
    text(st, '');
    hide($('btn-take-control'));
    hide($('btn-give-control'));
    return;
  }
  text(st, granted ? t('op.hasControl') : t('op.viewOnly'));
  (granted ? show : hide)($('btn-give-control'));
  (granted ? hide : show)($('btn-take-control'));
}

// input-канал оператора: гранты хоста и честные session-info (W-C5)
function wireControlChannel(ch) {
  ch.onmessage = (m) => {
    if (typeof m.data !== 'string') return;
    let msg = null;
    try { msg = JSON.parse(m.data); } catch { /* мусор игнорируется */ }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'input-grant') setControl(msg.granted === true);
    else if (msg.type === 'session-info' && msg.video === false) setVideoStatus(t('op.videoSlotsFull'));
    else if (msg.type === 'participants') renderParticipants(msg);
  };
}

// ---- участники сеанса (ADR 0035): кто в сеансе, у кого управление ----
// Блок появляется только по сообщению хоста — старые хосты его не шлют, и
// панель остаётся как раньше. Имена ставит хост; «вы» — по полю you.
function renderParticipants(msg) {
  const list = Array.isArray(msg.list) ? msg.list.slice(0, 16) : [];
  const box = $('op-participants');
  const ul = $('op-participants-list');
  if (!box || !ul) return;
  const me = list.find((p) => p && p.id === msg.you);
  const iControl = me?.control === true;
  ul.replaceChildren(...list.filter((p) => p && typeof p.id === 'string').map((p) => {
    const li = document.createElement('li');
    li.className = 'participant';
    const name = document.createElement('span');
    name.className = 'p-name';
    name.textContent = typeof p.name === 'string' && p.name ? p.name : t('op.participants.unnamed');
    li.append(name);
    if (p.id === msg.you) {
      const you = document.createElement('span');
      you.className = 'p-you';
      you.textContent = t('op.participants.you');
      li.append(you);
    }
    const tag = document.createElement('span');
    tag.className = p.control ? 'tag control' : 'tag';
    tag.textContent = t(p.control ? 'op.participants.control' : p.viewOnly ? 'op.participants.observer' : 'op.participants.watching');
    li.append(tag);
    // передать можно только будучи активным — тому, кто не «только смотрит»
    if (iControl && p.id !== msg.you && !p.viewOnly) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ghost';
      btn.dataset.pass = p.id;
      btn.textContent = t('op.participants.pass');
      li.append(btn);
    }
    return li;
  }));
  setObserve(me?.viewOnly === true);
  (list.length ? show : hide)(box);
}

// Подсказка описывает режим «только смотреть» — видна, только пока он включён
// (Firefox-приёмка 22.10: при снятой галочке читалось «управление вам не передаётся»)
function setObserve(on) {
  const observe = $('op-observe');
  if (observe) observe.checked = on;
  (on ? show : hide)($('op-observe-hint'));
}

function resetParticipants() {
  $('op-participants-list')?.replaceChildren();
  setObserve(false);
  hide($('op-participants'));
}

function sendControl(obj) {
  const dc = state.dcs?.input;
  if (!dc || dc.readyState !== 'open') return;
  try { dc.send(JSON.stringify(obj)); } catch { /* канал закрывается */ }
}
$('op-participants-list')?.addEventListener('click', (e) => {
  const id = e.target instanceof Element ? e.target.closest('[data-pass]')?.getAttribute('data-pass') : null;
  if (id) sendControl({ type: 'pass-input', to: id });
});
$('op-observe')?.addEventListener('change', (e) => {
  const on = e.target.checked === true;
  (on ? show : hide)($('op-observe-hint'));
  sendControl({ type: 'view-only', on });
});

function sendControlMessage(type) {
  const dc = state.dcs?.input;
  if (!dc || dc.readyState !== 'open') return;
  try { dc.send(JSON.stringify({ type })); } catch { /* канал закрывается */ }
}
$('btn-take-control')?.addEventListener('click', () => sendControlMessage('claim-input'));
$('btn-give-control')?.addEventListener('click', () => sendControlMessage('release-input'));

// ---- роутер сигналов (операторская ветка desktop app.js) ----

async function onSignal(msg) {
  switch (msg.type) {
    case 'ready':
      // вернулись (первый вход или переподключение в грейсе); сервер сообщает
      // свой graceMs — держим окно реконнекта равным серверному
      if (typeof msg.graceMs === 'number' && msg.graceMs >= 0) SIGNAL_GRACE_MS = msg.graceMs;
      if (msg.state === 'approved') graceEligible = true;
      stopSignalReconnect();
      hide($('op-reconnect'));
      break;
    case 'approved':
      // replay 'approved' при переподключении приходит повторно: без флага
      // machineOffer успевает запуститься дважды (ревью GLM-5.3 v0.3.0)
      graceEligible = true; // сеанс дошёл до согласия — обрыв WS означает грейс, не fail-closed
      if (!state.pc && !offerStarting) {
        offerStarting = true;
        try {
          if (state.connect?.machineId) {
            // machine-сеанс (R09): оператор офферит — агент без медиа отвечает answer'ом
            showOnly('op-remote');
            showStatus(t('op.waitingScreen'));
            await machineOffer();
          } else {
            showOnly('op-waiting');
            showStatus(t('op.waitingScreen'));
          }
        } finally { offerStarting = false; }
      }
      break;
    case 'file-link':
      // резервный релей (v0.4.0): файл ждёт скачивания по ссылке (TTL 3 суток)
      if (msg.url && msg.name) {
        const list = $('op-file-list');
        const a = document.createElement('a');
        a.href = msg.url;
        a.download = msg.name;
        a.textContent = t('files.relayLink', { name: msg.name });
        list.appendChild(a);
      }
      break;
    case 'signal': {
      const connection = state.connect;
      try {
        if (msg.data?.description && msg.data.description.type === 'offer') {
          // Гвард адресации (мультиоператор: offer адресован по claimId;
          // defense-in-depth — сервер уже маршрутизирует)
          if (msg.to && state.connect?.claimId && msg.to !== state.connect.claimId) return;
          await operatorAnswer(msg.data.description.sdp);
          // 'ended'/rtcLinkLost могли прийти во время await — не показываем
          // экран живого сеанса поверх честной формы (ревью v0.4.3)
          if (!connection || state.connect !== connection) return;
          showOnly('op-remote');
          showStatus(t('status.connected'));
        } else if (msg.data?.description && msg.data.description.type === 'answer'
                   && state.connect?.machineId && state.pc && !state.pc.remoteDescription) {
          // machine-сеанс: ответ агента на наш offer
          try {
            await state.pc.setRemoteDescription({ type: 'answer', sdp: msg.data.description.sdp });
          } catch (err) {
            // RV-02-3: ответ на прежний оффер (страница уже офферила заново) новому pc
            // не подходит — ждём ответ на действующий; срок держит контроль оффера
            if (!resume.active()) throw err;
            return;
          }
          drainIce(state.pc);
          if (!state.connect) return;
          showOnly('op-remote');
          showStatus(t('status.connected'));
        } else if (msg.data?.description?.type === 'answer'
                   && state.connect?.machineId && state.pc
                   && state.pc.signalingState === 'have-local-offer') {
          // ренеготиация терминала (R09): агент ответил на повторный offer.
          // Раунд best-effort: не сошёлся — сеанс жив, дедлайн открытия
          // терминала честно отчитается.
          try {
            await state.pc.setRemoteDescription({ type: 'answer', sdp: msg.data.description.sdp });
            drainIce(state.pc);
          } catch { /* устаревший/несошедшийся раунд */ }
        } else if (msg.data?.candidate) {
          const c = msg.data.candidate;
          if (state.pc && state.pc.remoteDescription) state.pc.addIceCandidate(c).catch(() => {});
          else state.iceQueue.push(c); // кандидаты в очередь до remote description
        }
      } catch {
        if (state.connect !== connection) break;
        // RV-02-3: сеанс машины, как и гостевой, без экрана не держим — уходим
        if (connection?.guest || connection?.machineId) leaveSession('rtc', t('common.serverError'));
        else showConnectForm(t('common.serverError'));
      }
      break;
    }
    case 'idle-warning':
      // клиент-хост предупреждает: нет ввода — сеанс скоро закроется. Баннер —
      // отдельный элемент: remote-status таймер качества перезаписывает каждые 2 с
      // (ревью v0.5 — предупреждение жило ~2 секунды).
      show($('op-idle-note'));
      text($('op-idle-note'), t('op.idleWarning', { sec: msg.remainingSec ?? 60 }));
      break;
    case 'idle-clear':
      hide($('op-idle-note'));
      text($('op-idle-note'), '');
      break;
    case 'machine-video':
      // «Скрыть экран» у клиента: paused — подпись вместо немого чёрного поля;
      // любой другой статус (снова running, сбой захвата) подпись снимает.
      showHostHidden(msg.state === 'paused');
      // RV-02-3: агент вернулся в грейсе и запускает видео заново — его процесс
      // новый, наш прежний pc мёртв: оффер заново (решение — в machine-resume.mjs).
      // spawning — начало start(); running без статуса хелпера — захват Linux/macOS.
      if (!offerStarting && state.connect?.machineId
          && (msg.state === 'spawning' || (msg.state === 'running' && !msg.helperState))
          && resume.onVideoStarted(resumePc()) === 'offer') void resumeMachineOffer();
      // v0.6 (ADR 0027): статус хелпера. running — видео идёт (ontrack уже
      // очистил заметку); spawning/connecting — штатный старт (v0.6 fix ревью:
      // не показывать ложное «недоступно» ~13 с); error/off — честная причина
      // поверх качества.
      if (msg.state === 'running') setVideoStatus(null);
      // клиент помощи на Wayland: изображение появится после выбора экрана в
      // системном окне GNOME; отказ или отмена захвата — честно, не «ожидаем»
      else if (msg.reason === 'wayland-portal') setVideoStatus(t('web.video.waylandPortal'));
      else if (msg.reason === 'capture-denied') setVideoStatus(t('web.video.captureDenied'));
      else if (msg.state === 'spawning' || msg.state === 'connecting') setVideoStatus(t('web.video.starting'));
      // волна 0.6.19: вне Windows захвата нет — осмысленный статус вместо
      // spawn-native-unavailable (throw koffi.load('kernel32.dll') на Linux).
      else if (msg.reason === 'video-unsupported-platform') setVideoStatus(t('web.video.unsupportedPlatform'));
      else setVideoStatus(t('web.video.unavailable', {
        reason: msg.reason ? ` (${msg.reason})` : '',
      }));
      // privacy-честность: реальное состояние дисплея машины корректирует кнопку
      if (typeof msg.helperDisplayOff === 'boolean') {
        privacyDimmed = msg.helperDisplayOff;
        text($('btn-privacy'), t(privacyDimmed ? 'web.privacy.on' : 'web.privacy.off'));
      }
      break;
    case 'peer-reconnecting':
      // клиент потерял связь, сеанс жив (грейс сервера, ADR 0013). №15: держим
      // видео-сеанс до server-grace+10с — не выходим по 10с rtc-таймеру.
      // Guard по state.connect: осиротевшая страница (уже вышедшая из сеанса,
      // но с живым ws) hold не взводит — иначе он протечёт в следующий сеанс
      // (ревью v0.4.4)
      if (msg.role !== 'operator') resume.onHostLost(); // потерян агент, не коллега (RV-02-3)
      if (state.connect) holdRtcLinkLost();
      showStatus(t('op.clientReconnecting'));
      break;
    case 'resumed': {
      stopSignalReconnect();
      hide($('op-reconnect'));
      // «Подключено» — только при живом pc: сигналинг вернулся раньше медиа
      // (новый оффер ещё в пути), заявлять успех при мёртвом pc — фейк (№13b
      // ревью v0.4.6: сервер сам устранил эту ложь для возвращающегося оператора)
      showStatus(state.pc?.connectionState === 'connected' ? t('status.connected') : t('op.clientReconnecting'));
      // RV-02-3: machine-сеанс — агент вернулся, а наш pc мёртв или его оффер
      // пропал вместе с каналом агента: оффер заново (оффер в полёте не дублируем)
      const back = state.connect ? resume.onHostBack(resumePc()) : null;
      if (back === 'offer' && !offerStarting) void resumeMachineOffer();
      break;
    }
    case 'ended': {
      if (!state.connect) break;
      stopSignalReconnect(); // сеанс завершён сервером — стучаться больше нечего
      hide($('op-idle-note')); // баннер простоя не протекает в следующий сеанс
      // Тексты завершения — от лица помощника (op.end.*): словарь end.* написан для
      // получателя помощи («Вы отклонили запрос оператора», «Создайте новый сеанс»).
      const reason = operatorEndReasonText(msg.reason);
      showConnectForm(reason);
      break;
    }
    case 'error':
      // транзиентные ошибки (rate_limited, bad_signal) управление не рвут
      showStatus(msg.message ?? t('common.serverError'));
      clearTimeout(keyErrorReset);
      keyErrorReset = setTimeout(restoreStatus, 3000);
      break;
    default:
      break;
  }
}

// ---- чат / буфер / файлы (операторская сторона session-services.js) ----

function appendChat(whoKey, value, opName) {
  const log = $('op-chat-log');
  const line = document.createElement('p');
  line.className = `chat-line chat-${whoKey === 'you' ? 'me' : 'them'}`;
  const name = document.createElement('strong');
  // G2: сообщения другого оператора подписаны хостом («Оператор {name}»);
  // без имени (старый сервер не передал) — прежний ключ chat.operator
  const label = whoKey === 'operator' && opName ? t('op.messageBy', { name: opName }) : t(`chat.${whoKey}`);
  name.textContent = `${label}: `;
  line.appendChild(name);
  line.appendChild(document.createTextNode(value));
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

// Входящее сообщение чата: метка автора от хоста (G2) — 'operator' значит
// коллега-оператор, 'host' или отсутствие поля — хост (старые хосты поле
// не ставят, подпись остаётся прежней «Клиент»).
function appendIncomingChat(msg) {
  if (msg.from === 'operator') appendChat('operator', msg.text, typeof msg.name === 'string' ? msg.name : '');
  else appendChat('client', msg.text);
}

function sendChat() {
  const input = $('op-chat-input');
  const value = input.value.trim();
  if (!value) return;
  const wire = chatMessage(value);
  if (!wire) { input.value = ''; return; }
  const dc = state.dcs?.chat;
  if (!dc || dc.readyState !== 'open') return;
  try { dc.send(wire); } catch { return; }
  appendChat('you', value);
  input.value = '';
}

// Исходящий буфер: событие copy уходит в канал, только если синхронизация включена.
document.addEventListener('copy', () => {
  if (!$('clip-op-toggle').checked) return;
  const dc = state.dcs?.clip;
  if (!dc || dc.readyState !== 'open') return;
  const selected = String(document.getSelection?.() ?? '');
  const wire = clipMessage(selected);
  if (!wire) return;
  try { dc.send(wire); } catch { /* канал закрывается */ }
});

// SEC-002: входящий текст НЕ пишется в буфер оператора автоматически — это был
// hijack буфера: любая скопированная клиентом строка затирала буфер машины
// оператора. Текст держится в памяти и попадает в буфер только по явному клику
// «Вставить из сеанса».
let pendingClip = null;

function incomingClip(value) {
  pendingClip = value;
  show($('btn-op-clip-paste'));
}

function saveReceivedBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.textContent = t('files.saveLink', { name, size: (blob.size / 1048576).toFixed(1) });
  const box = $('op-file-list');
  box.appendChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Оператор: клиент шлёт файл только по своему явному действию — принимаем сами.
function fileMessage(ch, data) {
  if (typeof data === 'string') {
    const ctl = parseFileControl(data);
    if (!ctl) return;
    if (ctl.kind === 'meta') {
      state.fileRx = { rx: createFileReceiver(ctl), dc: ch, prog: null };
      try { ch.send(fileAccept(ctl.id)); } catch { /* канал закрыт */ }
      text($('file-op-status'), t('files.clientSending', { name: ctl.name }));
    } else if (ctl.kind === 'done') {
      const { rx } = state.fileRx ?? {};
      if (!rx) return;
      const blob = rx.complete();
      const name = rx.meta.name;
      state.fileRx = null;
      text($('file-op-status'), '');
      if (!blob) { text($('file-op-status'), t('files.brokenShort')); return; }
      saveReceivedBlob(blob, name);
    } else if (ctl.kind === 'accept' || ctl.kind === 'reject') {
      // ответ на наш файл: «Принять» запускает передачу, «Отклонить» снимает ожидание
      if (fileTx.onControl(ctl) === 'rejected') text($('file-op-status'), t('files.clientRejected'));
    }
    return;
  }
  const { rx } = state.fileRx ?? {};
  if (rx?.push(data)) {
    text($('file-op-status'), t('files.progress', {
      got: (rx.received / 1048576).toFixed(1),
      total: (rx.meta.size / 1048576).toFixed(1),
    }));
  }
}

async function sendFile(file) {
  if (!file) return;
  const dc = state.dcs?.file;
  if (!dc || dc.readyState !== 'open') {
    if (state.connect?.guest) {
      text($('file-op-status'), t('files.noChannel'));
      return;
    }
    // фолбэк: резервный релей сервера (TTL 3 суток), ссылка уходит хосту file-link'ом
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const res = await fetch('/api/v1/relay', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          // имя в шапке — percent-encoding: сервер делает decodeURIComponent;
          // кириллица сырыми байтами доезжала мокрей, % в имени терялся (F2)
          'x-file-name': encodeURIComponent(file.name.slice(0, 200)),
        },
        body: buf,
      });
      const body = await res.json().catch(() => null);
      if (res.status !== 201 || !body?.url) throw new Error('relay');
      ws?.send(JSON.stringify({ type: 'file-link', name: body.name, size: body.size, url: body.url }));
      text($('file-op-status'), t('files.relayLink', { name: body.name }));
    } catch {
      text($('file-op-status'), t('files.noChannel'));
    }
    return;
  }
  const id = makeFileId();
  try { dc.send(fileMeta(id, file.name, file.size)); } catch { return; }
  fileTx.wait(id, () => {
    text($('file-op-status'), t('files.sending', { name: file.name }));
    createFileSender({
      file, dc, id,
      onProgress: (sent) => text($('file-op-status'), t('files.sendingProgress', { name: file.name, pct: Math.round((sent / file.size) * 100) })),
      onSent: () => text($('file-op-status'), t('files.sent', { name: file.name })), // получатель уже нажал «Принять»
    }).start();
  });
  text($('file-op-status'), t('files.waitingAccept', { name: file.name }));
}

// ---- терминал машины (R09): DC-канал `term`, только внутри сеанса с машиной ----

// Дедлайн открытия (craft-ревью R09): канал может не открыться вовсе (мост
// агента мёртв, answer не пришёл) — без него панель навсегда висит на
// «Открываю терминал…», и отказ не виден оператору.
const TERM_OPEN_TIMEOUT_MS = 10000;

// Честный отказ вместо вечного «Открываю…»: причина и кнопка «Повторить».
function termFail(reason) {
  showStatusId(t('term.unavailableWith', { reason }));
  show($('btn-term-retry'));
}

function wireTermChannel(ch) {
  show($('op-term'));
  text($('op-term-out'), '');
  showStatusId(t('term.opening'));
  hide($('btn-term-retry'));
  let alive = false; // терминал подтвердил открытие ({opened} или вывод)
  let settled = false; // честный статус уже показан — поздние события не перебивают
  const deadline = setTimeout(() => {
    if (!settled) termFail(t('term.reasonTimeout'));
  }, TERM_OPEN_TIMEOUT_MS);
  const settle = () => { settled = true; clearTimeout(deadline); hide($('btn-term-retry')); };
  ch.onmessage = (m) => {
    let msg;
    try { msg = JSON.parse(m.data); } catch { return; } // не-JSON не проходит allowlist
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'opened':
        // честная пометка контекста исполнения (SYSTEM v1, R09.1)
        settle();
        alive = true;
        showStatusId(t('term.context', { context: typeof msg.context === 'string' ? msg.context : '?' }));
        break;
      case 'out':
        if (!alive) { settle(); alive = true; }
        termAppend(String(msg.data ?? ''));
        break;
      case 'exit':
        clearTimeout(deadline);
        showStatusId(t('term.exited', { reason: typeof msg.reason === 'string' ? msg.reason : 'exit' }));
        break;
      case 'error':
        settled = true;
        clearTimeout(deadline);
        showStatusId(t(msg.code === 'term-busy' ? 'term.busy'
          : msg.code === 'term-unavailable' ? 'term.unavailable' : 'term.failed'));
        show($('btn-term-retry'));
        break;
      default:
        break;
    }
  };
  ch.onclose = () => {
    clearTimeout(deadline);
    if (alive) showStatusId(t('term.closed'));
    else if (!settled) termFail(t('term.reasonClosed'));
  };
}

// Повторить (R09): старый канал закрывается, новый «term» требует ренеготиации —
// её ведёт onnegotiationneeded в machineOffer; не сошлось — дедлайн открытия
// снова честно отчитается.
function retryTerm() {
  const pc = state.pc;
  if (!pc || pc.connectionState === 'closed') return;
  const old = state.dcs?.term;
  if (old && old.readyState !== 'closed') { try { old.close(); } catch { /* уже закрыт */ } }
  const ch = pc.createDataChannel('term');
  state.dcs = { ...(state.dcs ?? {}), term: ch };
  wireTermChannel(ch);
}

function showStatusId(value) {
  text($('op-term-status'), value);
}

// Вывод — <pre> с потолком (хвост), чтобы живая страница не раздувалась.
function termAppend(data) {
  const out = $('op-term-out');
  const joined = out.textContent + data;
  out.textContent = joined.length > 20000 ? joined.slice(-20000) : joined;
  out.scrollTop = out.scrollHeight;
}

function sendTermLine() {
  const input = $('op-term-input');
  const dc = state.dcs?.term;
  if (!dc || dc.readyState !== 'open') return;
  const line = input.value.slice(0, 8192);
  input.value = '';
  try { dc.send(JSON.stringify({ type: 'in', data: `${line}\r` })); } catch { /* канал закрывается */ }
}

// ---- панель «Машины» (R07): список/пагинация/PIN/отзыв/удаление/терминал ----
// Только существующий machines API (spec §UI машин): нового серверного кода нет.
// Панель показывается только admin; оператор её не видит, а любой прямой запрос
// всё равно честно получит отказ сервера (403).

const MACHINES_PAGE = 25;
const PIN_MIN = 6; // новый PIN — от 6 символов (решение владельца 24.10), старые работают
const PIN_MAX = 128;
// Действия строки машины: и значения data-action, и хвосты словарных ключей
// web.machines.action.* — контракт-тест проверяет, что каждое обработано.
// favorite (W1) — звезда «избранное»: подпись зависит от состояния машины,
// поэтому её кнопка собирается отдельно в machineActionButton.
const MACHINE_ACTIONS = ['favorite', 'toast', 'wol', 'terminal', 'pin', 'pinUnlock', 'revoke', 'deleteAction'];
// Управление машиной — только admin, как на сервере (PIN, отзыв, удаление); оператору
// рабочие действия: ☆, сообщение, разбудить, терминал (решение владельца 24.10)
const ADMIN_MACHINE_ACTIONS = ['pin', 'pinUnlock', 'revoke', 'deleteAction'];
let machinesOffset = 0;
let machinesTotal = 0;
let machinesCache = []; // текущая страница: данные строк для действий по data-id
let claimMachine = null; // машина, для которой открыт терминальный claim

// Инвентарь (R06) приходит прямо в списке машин; поля может не быть —
// агент не прислал (например, statfs недоступен) — это честно показываем.
function inventoryParts(inv) {
  if (!inv || typeof inv !== 'object') return [t('web.machines.invNone')];
  const parts = [];
  if (typeof inv.os === 'string') parts.push(t('web.machines.invOs', { value: inv.os }));
  if (typeof inv.appVersion === 'string') parts.push(t('web.machines.invVersion', { value: inv.appVersion }));
  if (Number.isFinite(inv.uptimeSec)) parts.push(t('web.machines.invUptime', { value: fmtUptime(inv.uptimeSec) }));
  if (Number.isFinite(inv.diskFreeGb)) parts.push(t('web.machines.invDisk', { value: inv.diskFreeGb }));
  return parts.length ? parts : [t('web.machines.invNone')];
}

function fmtUptime(sec) {
  const total = Math.max(0, Math.floor(sec));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d}${t('web.machines.uDay')}`);
  if (h) parts.push(`${h}${t('web.machines.uHour')}`);
  if (m || (!d && !h)) parts.push(`${m}${t('web.machines.uMin')}`);
  return parts.join(' ');
}

function machineBadge(m) {
  const span = document.createElement('span');
  span.className = 'badge';
  if (m.revokedAt) { span.classList.add('off'); span.textContent = t('web.machines.badgeRevoked'); }
  else if (!m.registered) { span.textContent = t('web.machines.badgeNoAgent'); }
  else if (m.online) { span.classList.add('on'); span.textContent = t('web.machines.online'); }
  else if (m.lastSeenAt) { span.classList.add('off'); span.textContent = t('web.machines.offline', { date: new Date(m.lastSeenAt).toLocaleString(getLocale()) }); }
  else { span.classList.add('off'); span.textContent = t('web.machines.offlineNever'); }
  return span;
}

function machineActionButton(m, action) {
  // «Сообщение», «Разбудить» и «Терминал» — рабочие действия, остальные
  // (PIN/отзыв/удаление) помечены как опасные. Тост и терминал требуют живого
  // зарегистрированного агента; «Разбудить» — только у офлайн-машины с MAC
  // в инвентаре (будить живую нечего, без MAC — нечем).
  const danger = action !== 'terminal' && action !== 'toast' && action !== 'wol' && action !== 'favorite' && action !== 'pinUnlock';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `btn ghost sm${danger ? ' danger' : ''}`;
  btn.dataset.action = action;
  btn.dataset.id = m.id;
  if (action === 'favorite') {
    // W1: звезда «избранное» — глиф вместо слова, состояние в data-fav
    btn.textContent = m.favorite ? '★' : '☆';
    btn.dataset.fav = m.favorite ? '1' : '0';
    btn.title = t('web.machines.favTitle');
  } else {
    btn.textContent = t(`web.machines.action.${action}`);
  }
  if (action === 'terminal' || action === 'toast' || action === 'wol') btn.disabled = Boolean(m.revokedAt) || !m.registered;
  if (action === 'revoke') btn.disabled = Boolean(m.revokedAt);
  if (action === 'pinUnlock' && !m.pinLocked) btn.classList.add('hidden'); // снимать нечего
  if (action === 'wol') {
    if (!m.inventory?.macs?.length) btn.disabled = true;
    if (m.online) btn.classList.add('hidden'); // смысла нет — машина и так жива
  }
  return btn;
}

function renderMachineRows(items) {
  const box = $('machines-list');
  box.textContent = '';
  for (const m of items) {
    const row = document.createElement('div');
    row.className = 'machine-item';
    const grow = document.createElement('div');
    grow.className = 'grow';
    const title = document.createElement('div');
    title.className = 'title';
    title.appendChild(document.createTextNode(m.name));
    title.appendChild(machineBadge(m));
    if (m.hasPin) {
      const pin = document.createElement('span');
      pin.className = m.pinLocked ? 'badge off' : 'badge';
      pin.textContent = t(m.pinLocked ? 'web.machines.badgePinLocked' : 'web.machines.badgePin');
      title.appendChild(pin);
    }
    grow.appendChild(title);
    const subs = [
      m.groupName ? t('web.machines.group', { value: m.groupName }) : '',
      ...inventoryParts(m.inventory),
    ].filter(Boolean);
    for (const line of subs) {
      const sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = line;
      grow.appendChild(sub);
    }
    row.appendChild(grow);
    const actions = document.createElement('div');
    actions.className = 'machine-actions';
    for (const action of MACHINE_ACTIONS) {
      if (currentRole !== 'admin' && ADMIN_MACHINE_ACTIONS.includes(action)) continue;
      actions.appendChild(machineActionButton(m, action));
    }
    row.appendChild(actions);
    box.appendChild(row);
  }
}

async function renderMachines() {
  const res = await api('GET', `/machines?limit=${MACHINES_PAGE}&offset=${machinesOffset}&sort=recent`);
  if (res.status !== 200) {
    // отказ сервера честен: аудитор получит свой 403, остальные — свой текст
    text($('machines-error'), res.body?.error?.message ?? t('common.serverError'));
    return;
  }
  machinesTotal = res.body.total ?? res.body.items?.length ?? 0;
  machinesCache = res.body.items ?? [];
  text($('machines-error'), '');
  renderMachineRows(machinesCache);
  const empty = $('machines-empty');
  (machinesCache.length ? hide : show)(empty);
  text($('machines-page'), t('common.pageOf', { page: Math.floor(machinesOffset / MACHINES_PAGE) + 1, total: machinesTotal }));
  $('btn-machines-prev').disabled = machinesOffset === 0;
  $('btn-machines-next').disabled = machinesOffset + MACHINES_PAGE >= machinesTotal;
}

function machineActionError(res) {
  text($('machines-error'), res.body?.error?.message ?? t('common.serverError'));
}

async function machinePin(m) {
  const raw = window.prompt(t('web.machines.pinPrompt', { name: m.name }));
  if (raw === null) return; // отмена
  const pin = raw.trim();
  const body = pin ? { pin } : {}; // пустое значение — снять PIN (сервер так и понимает)
  if (pin && (pin.length < PIN_MIN || pin.length > PIN_MAX)) {
    text($('machines-error'), t('machines.pinLength'));
    return;
  }
  if (!pin && m.hasPin && !window.confirm(t('web.machines.pinClearConfirm', { name: m.name }))) return;
  const res = await api('POST', `/machines/${encodeURIComponent(m.id)}/pin`, body);
  if (res.status !== 200) machineActionError(res);
  await renderMachines();
}

async function machinePinUnlock(m) {
  if (!window.confirm(t('web.machines.pinUnlockConfirm', { name: m.name }))) return;
  const res = await api('POST', `/machines/${encodeURIComponent(m.id)}/pin/unlock`);
  if (res.status !== 200) machineActionError(res);
  await renderMachines();
}

async function machineRevoke(m) {
  if (!window.confirm(t('web.machines.revokeConfirm', { name: m.name }))) return;
  const res = await api('POST', `/machines/${encodeURIComponent(m.id)}/revoke`);
  if (res.status !== 200) machineActionError(res);
  await renderMachines();
}

async function machineDelete(m) {
  if (!window.confirm(t('web.machines.deleteConfirm', { name: m.name }))) return;
  const res = await api('DELETE', `/machines/${encodeURIComponent(m.id)}`);
  if (res.status !== 200) machineActionError(res);
  await renderMachines();
}

// W1: звезда «избранное» per-оператора — POST/DELETE /machines/:id/favorite.
async function machineFavorite(m) {
  const res = await api(m.favorite ? 'DELETE' : 'POST', `/machines/${encodeURIComponent(m.id)}/favorite`);
  if (res.status !== 200) machineActionError(res);
  await renderMachines();
}

// Сообщение на экран машины (R08): POST /machines/:id/toast — сервер держит
// запрос до ответа агента (машинный heartbeat) ограниченное время. Каждый
// исход честен: показано / отказ машины с причиной / нет подтверждения.
const TOAST_MAX = 500;

async function machineToast(m) {
  const raw = window.prompt(t('web.machines.toastPrompt', { name: m.name }));
  if (raw === null) return; // отмена
  const value = raw.trim();
  if (!value || value.length > TOAST_MAX) {
    text($('machines-error'), t('machines.toastLength'));
    return;
  }
  const res = await api('POST', `/machines/${encodeURIComponent(m.id)}/toast`, { text: value });
  if (res.status !== 200) {
    machineActionError(res); // 404/409/429 — честные тексты сервера (офлайн/отозвана/нет агента)
    return;
  }
  const outcome = res.body?.result;
  if (outcome && outcome.ok === true) text($('machines-error'), t('web.machines.toastDelivered'));
  else if (outcome && outcome.ok === false) text($('machines-error'), t('web.machines.toastFailed', { reason: outcome.reason ?? '?' }));
  else text($('machines-error'), t('web.machines.toastNoConfirm'));
}

// Разбудить (R10): POST /machines/:id/wol — сервер сам находит онлайн-машину-
// курьера в той же подсети /24 и ждёт её подтверждения. Исходы честные:
// доставлено / курьер не смог (с причиной) / подтверждения нет; отказы сервера
// (404/409/429) — его локализованные тексты, как у toast.
async function machineWol(m) {
  const res = await api('POST', `/machines/${encodeURIComponent(m.id)}/wol`, {});
  if (res.status !== 200 && res.status !== 504) {
    machineActionError(res); // офлайн-цель в порядке, отказ — по другой причине
    return;
  }
  if (res.body?.delivered === true) text($('machines-error'), t('web.machines.wolDelivered'));
  else if (res.body?.reason === 'no_confirm') text($('machines-error'), t('web.machines.wolNoConfirm'));
  else text($('machines-error'), t('web.machines.wolFailed', { reason: res.body?.reason ?? '?' }));
}

// Открытие терминала машины (R09): claim с обязательной причиной (+PIN, если
// задан) — политику проверяет сервер; дальше работает существующий flow
// machine-сеанса, терминал откроется в своей панели.
function openMachineClaim(m) {
  claimMachine = m;
  text($('machines-claim-name'), t('web.machines.claimTarget', { name: m.name }));
  (m.hasPin ? show : hide)($('machines-claim-pin-field'));
  $('machines-claim-reason').value = '';
  $('machines-claim-pin').value = '';
  text($('machines-claim-error'), '');
  show($('machines-claim'));
  $('machines-claim-reason').focus();
}

function closeMachineClaim() {
  claimMachine = null;
  hide($('machines-claim'));
}

// «Добавить машину» (admin): POST /machines отдаёт одноразовый код регистрации
// агента ровно один раз (в БД остаётся хеш). Код живёт только в карточке и
// стирается при закрытии; копирование — выделением, как у «Подключения коллег»
// (SEC-002: одна точка записи буфера на странице).
const MACHINE_NAME_MAX = 120;
const MACHINE_GROUP_MAX = 60;

function openMachineAdd() {
  closeMachineClaim();
  clearMachineAddResult();
  $('machines-add-name').value = '';
  $('machines-add-group').value = '';
  text($('machines-add-error'), '');
  show($('machines-add-form'));
  show($('machines-add'));
  $('machines-add-name').focus();
}

function clearMachineAddResult() {
  text($('machines-add-code'), '');
  text($('machines-add-server'), '');
  text($('machines-add-done'), '');
  hide($('machines-add-result'));
}

function closeMachineAdd() {
  clearMachineAddResult();
  hide($('machines-add'));
}

async function submitMachineAdd() {
  const name = $('machines-add-name').value.trim();
  const group = $('machines-add-group').value.trim();
  if (!name || name.length > MACHINE_NAME_MAX) { text($('machines-add-error'), t('machines.nameLength')); return; }
  if (group.length > MACHINE_GROUP_MAX) { text($('machines-add-error'), t('machines.groupLength')); return; }
  const btn = $('btn-machines-add-submit');
  setBusy(btn, true, t('web.machines.addBusy'));
  try {
    const res = await api('POST', '/machines', group ? { name, group } : { name });
    if (res.status !== 201 || typeof res.body?.code !== 'string') {
      text($('machines-add-error'), res.body?.error?.message ?? t('common.serverError'));
      return;
    }
    text($('machines-add-error'), '');
    hide($('machines-add-form'));
    const until = new Date(res.body.expiresAt).toLocaleString(getLocale());
    text($('machines-add-done'), t('web.machines.addDone', { name: res.body.machine?.name ?? name, date: until }));
    text($('machines-add-code'), res.body.code);
    text($('machines-add-server'), location.origin);
    $('machines-add-code').title = t('web.machines.joinCopyHint');
    $('machines-add-server').title = t('web.machines.joinCopyHint');
    show($('machines-add-result'));
    void renderMachines(); // новая машина в списке со статусом «нет агента»
  } finally {
    setBusy(btn, false);
  }
}

// G1 (мультиоператор машинных сеансов): после успешного claim сервер отдаёт
// пароль сеанса — карточка «Подключение коллег» показывает ID и пароль, чтобы
// передать их коллеге для обычной join-формы (ID + пароль). Значения
// выделяются кликом целиком (user-select:all + Range) — копирование без
// clipboard-API, чтобы не размножать точки записи буфера (SEC-002).
function showJoinCard(sessionId, password) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  if (typeof password !== 'string' || !password) return;
  text($('op-join-id'), sessionId);
  text($('op-join-pass'), password);
  $('op-join-id').title = t('web.machines.joinCopyHint');
  $('op-join-pass').title = t('web.machines.joinCopyHint');
  show($('op-join-card'));
}

function hideJoinCard() {
  text($('op-join-id'), '');
  text($('op-join-pass'), '');
  hide($('op-join-card'));
}

function selectNodeContents(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = document.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

for (const id of ['op-join-id', 'op-join-pass', 'machines-add-code', 'machines-add-server']) {
  $(id)?.addEventListener('click', (e) => selectNodeContents(e.currentTarget));
}

function showTeam() {
  showOnly('view-team');
  void teamRoute({ api, t, getMe, getLocale });
}

function showMachines() {
  if (state.connect) return; // во время сеанса панель машин недоступна
  closeMachineClaim();
  closeMachineAdd(); // код новой машины не переживает уход с панели
  showOnly('view-machines');
  void renderMachines();
}

// ---- роли: видимость разделов как у серверных прав ----
// адресная книга — admin/operator, история — все, журнал — admin/auditor,
// машины и команда — admin; «К подключению» — тем, кто подключается.
// Вкладки панели по ролям (21.12: при редизайне 20.10 у аудитора не осталось
// ни одной видимой вкладки — журнал обещан ему ADR 0033 и WEB-OPERATOR):
const PANEL_TABS = ['btn-nav-contacts', 'btn-nav-machines', 'btn-nav-team', 'btn-nav-history', 'btn-nav-audit'];
const ROLE_TABS = {
  admin: ['btn-nav-contacts', 'btn-nav-machines', 'btn-nav-team', 'btn-nav-history', 'btn-nav-audit'],
  operator: ['btn-nav-contacts', 'btn-nav-machines', 'btn-nav-history'],
  auditor: ['btn-nav-history', 'btn-nav-audit'],
};
let records = null;
let account = null; // смена пароля и 2FA (ADR 0033, этап 3)
let currentRole = null;
let currentUserId = null; // своя строка в «Команде» — без кнопок «Отключить/Удалить»
const getMe = () => currentUserId;
function applyRoleUi(role) {
  currentRole = role;
  const staff = CONNECT_ROLES.includes(role);
  show($('btn-nav-account')); // аккаунт — у любой вошедшей роли
  const tabs = ROLE_TABS[role] ?? [];
  for (const id of PANEL_TABS) (tabs.includes(id) ? show : hide)($(id));
  (role === 'admin' ? show : hide)($('btn-machines-add'));
  // «Машины» — операция поддержки, как на сервере: список, подключение, сообщение и WoL
  // у admin и operator; управление машиной — см. ADMIN_MACHINE_ACTIONS
  for (const id of ['conn-contact-field', 'btn-history-back', 'btn-audit-back', 'btn-contacts-back']) (staff ? show : hide)($(id));
  if (staff) void records.loadContactsIntoSelect();
}
function showLanding(role) {
  if (CONNECT_ROLES.includes(role)) {
    showOnly('view-connect');
    showStatus(t('web.status.idle'));
  } else {
    records.showHistory(); // аудитор: подключения нет, стартовый экран — история
  }
}

// ---- «запомнить меня» (только окно оператора desktop, ADR 0033 этап 2) ----
// Мост window.enotOperator даёт preload desktop-приложения: пароль хранится
// шифротекстом ОС (DPAPI/Keychain/keyring) и привязан к адресу этого сервера.
// В обычном браузере моста нет — поле скрыто, страница работает как раньше.
const desk = typeof window.enotOperator === 'object' && window.enotOperator ? window.enotOperator : null;

async function initRemember() {
  if (!desk) return;
  try {
    if (!(await desk.credentialsAvailable())) return;
    show($('field-login-remember'));
    // В программе оператора desktop галочка включена по умолчанию (владелец 20.10:
    // «чтоб не вводить каждый раз — просто войти»): пароль хранит шифрование ОС
    // (Keychain/DPAPI/keyring), снять галочку — забыть сохранённое при входе.
    $('login-remember').checked = true;
    const saved = await desk.credentialsLoad();
    if (saved && typeof saved.login === 'string' && typeof saved.password === 'string') {
      $('login-login').value = saved.login;
      $('login-password').value = saved.password;
      $('btn-login')?.focus(); // всё подставлено — осталось нажать «Войти» (или Enter)
    }
  } catch { /* хранилище недоступно — вход без «запомнить меня» */ }
}

function rememberAfterLogin() {
  if (!desk || $('field-login-remember').classList.contains('hidden')) return;
  const op = $('login-remember').checked
    ? desk.credentialsSave({ login: $('login-login').value.trim(), password: $('login-password').value })
    : desk.credentialsClear();
  Promise.resolve(op).catch(() => {});
  // пароль не задерживается в поле после входа
  $('login-password').value = '';
}

// ---- действия страницы ----

function wire() {
  $('guest-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('btn-guest');
    if (!guestHelp || token || state.connect || button.disabled || $('btn-login')?.disabled) return;
    const input = $('guest-link');
    const invite = parseGuestInvite(input.value);
    if (!invite) {
      text($('guest-error'), t('guest.invalid'));
      return;
    }
    setBusy(button, true);
    try {
      const result = await api('POST', '/guest/claim', { invite });
      if (result.status !== 201) {
        // текст — из словаря страницы: её язык может отличаться от языка сервера
        const code = result.body?.error?.code;
        text($('guest-error'), code === 'guest_help_disabled' ? t('guest.disabled')
          : result.status === 404 ? t('guest.invalid')
            : (result.body?.error?.message ?? t('common.serverError')));
        return;
      }
      input.value = '';
      text($('guest-error'), '');
      text($('op-chat-log'), '');
      guestToken = result.body.token;
      state.connect = { sessionId: result.body.sessionId, claimId: result.body.claimId, guest: true, machineId: null };
      hide($('btn-logout'));
      showOnly('op-waiting');
      openSignal();
    } catch {
      if (state.connect?.guest) showConnectForm(t('common.serverError'));
      else text($('guest-error'), t('common.serverError'));
    } finally {
      setBusy(button, false);
    }
  });
  $('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btn-login');
    if (guestToken || $('btn-guest').disabled || btn.disabled) return;
    setBusy(btn, true, t('web.login.busy'));
    try {
      // 2FA: код уходит, только когда поле уже показано (сервер ответил
      // totp_required) — тот же контракт, что у desktop-оператора.
      const totp = $('field-login-totp').classList.contains('hidden') ? '' : $('login-totp').value.trim();
      const res = await api('POST', '/auth/login', {
        login: $('login-login').value, password: $('login-password').value,
        ...(totp ? { totp } : {}),
      });
      if (res.status === 401 && res.body?.error?.code === 'totp_required') {
        show($('field-login-totp'));
        $('login-totp').focus();
        text($('login-error'), t('op.totpRequired'));
        return;
      }
      if (res.status !== 200) {
        text($('login-error'), res.body?.error?.message ?? t('common.serverError'));
        return;
      }
      if (!ALLOWED_ROLES.includes(res.body.user.role)) {
        forgetSession();
        showOnly('view-denied');
        return;
      }
      // SEC-008: токен — только в памяти этой страницы, потому после входа
      // страницу НЕ перезагружаем: UI переключаем на месте.
      token = res.body.token;
      saveRoleCookie(res.body.user.role);
      text($('op-user-name'), res.body.user.name);
      text($('op-user-role'), roleName(res.body.user.role));
      account.setUser(res.body.user);
      currentUserId = res.body.user.id;
      applyRoleUi(res.body.user.role);
      text($('login-error'), '');
      // одноразовый код не должен пережить вход (повторный вход начнёт с чистого поля)
      $('login-totp').value = '';
      hide($('field-login-totp'));
      rememberAfterLogin();
      if (res.body.user.totpSetupRequired) requireTotpSetup();
      else showLanding(res.body.user.role);
    } finally {
      setBusy(btn, false);
    }
  });

  $('connect-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btn-claim');
    setBusy(btn, true, t('web.connect.busy'));
    try {
      const id = $('conn-id').value.trim();
      const password = $('conn-password').value;
      // Пустой пароль — вход в сеанс, уже закреплённый за этим оператором
      // (one-click: авто-claim от хаба); свой claimId отдаёт /connect.
      // Чужой/несуществующий ID — честный отказ сервера.
      let res;
      if (password) {
        // контакт из адресной книги (необязателен, как в desktop)
        const contactId = $('conn-contact').value || undefined;
        res = await api('POST', `/sessions/${encodeURIComponent(id)}/claim`, { password, ...(contactId ? { contactId } : {}) });
      } else {
        res = await api('GET', `/sessions/${encodeURIComponent(id)}/connect`);
      }
      if (res.status !== 201 && res.status !== 200) {
        // 403 аудитора, 401 без прав, неверный ID/пароль — тексты сервера, как в desktop
        text($('conn-error'), res.body?.error?.message ?? t('common.serverError'));
        return;
      }
      state.connect = { sessionId: res.body.sessionId, claimId: res.body.claimId, machineId: res.body.machineId ?? null };
      text($('op-chat-log'), ''); // лог чата не переживает сеанс (приёмка C+D, minor UI)
      text($('conn-error'), '');
      showOnly('op-waiting');
      openSignal();
    } finally {
      setBusy(btn, false);
    }
  });

  $('btn-cancel')?.addEventListener('click', () => leaveSession('cancel'));
  $('btn-end')?.addEventListener('click', () => leaveSession('end'));

  // Privacy MVP (v0.6, ADR 0027): погасить/вернуть экран машины через канал
  // input (хелпер выполняет SC_MONITORPOWER). Кнопка появляется при открытии
  // input-канала machine-сеанса (см. machineOffer), гаснет в stopMedia.
  $('btn-privacy')?.addEventListener('click', () => {
    const inputCh = state.dcs?.input;
    if (!inputCh || inputCh.readyState !== 'open') return;
    privacyDimmed = !privacyDimmed;
    try { inputCh.send(JSON.stringify({ display: privacyDimmed ? 'off' : 'on' })); } catch { /* канал закрывается */ }
    text($('btn-privacy'), t(privacyDimmed ? 'web.privacy.on' : 'web.privacy.off'));
  });

  // W2: пресет качества — {quality:'high|medium|low'} по input-каналу, хост
  // маппит в параметры хелпера ({cmd:'quality',jpegQ,maxFps}). Пустое «Качество»
  // — сброс вида, команду не шлём (параметры остаются до конца сеанса).
  $('quality-preset')?.addEventListener('change', () => {
    const inputCh = state.dcs?.input;
    if (!inputCh || inputCh.readyState !== 'open') return;
    const value = $('quality-preset').value;
    if (!value) return;
    try { inputCh.send(JSON.stringify({ quality: value })); } catch { /* канал закрывается */ }
  });

  $('btn-reconnect')?.addEventListener('click', () => {
    if (!state.connect) return;
    // Отсчёт грейса НЕ сбрасываем (ревью 28.09): ручная попытка — не продление
    // окна; на успехе его гасит 'ready'.
    hide($('op-reconnect'));
    openSignal(); // повторный auth теми же токенами — сервер разыграет replay
  });

  $('btn-chat-send')?.addEventListener('click', () => sendChat());
  $('op-chat-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendChat(); }
  });

  $('btn-op-clip-paste')?.addEventListener('click', async () => {
    const value = pendingClip;
    if (!value) return;
    try {
      // единственное место записи буфера оператора — явное действие человека
      await navigator.clipboard.writeText(value);
      pendingClip = null;
      hide($('btn-op-clip-paste'));
    } catch { /* нет разрешения — текст остаётся доступен кнопке */ }
  });

  $('btn-op-file')?.addEventListener('click', () => $('op-file-input').click());
  $('op-file-input')?.addEventListener('change', () => {
    const file = $('op-file-input').files?.[0];
    $('op-file-input').value = '';
    sendFile(file);
  });

  $('btn-term-send')?.addEventListener('click', () => sendTermLine());
  $('btn-term-retry')?.addEventListener('click', () => retryTerm());
  $('op-term-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendTermLine(); }
  });
  $('btn-term-close')?.addEventListener('click', () => {
    const dc = state.dcs?.term;
    if (!dc || dc.readyState !== 'open') return;
    try { dc.send(JSON.stringify({ type: 'close' })); } catch { /* канал закрывается */ }
  });

  // Панель «Машины» (R07): делегирование клика по строкам, пагинация, claim.
  $('machines-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button[data-action]');
    if (!btn || btn.disabled) return;
    const m = machinesCache.find((x) => x.id === btn.dataset.id);
    if (!m) return;
    const action = btn.dataset.action;
    if (action === 'toast') void machineToast(m);
    else if (action === 'wol') void machineWol(m);
    else if (action === 'favorite') void machineFavorite(m);
    else if (action === 'terminal') openMachineClaim(m);
    else if (action === 'pin') void machinePin(m);
    else if (action === 'pinUnlock') void machinePinUnlock(m);
    else if (action === 'revoke') void machineRevoke(m);
    else if (action === 'deleteAction') void machineDelete(m);
  });

  $('btn-machines-prev')?.addEventListener('click', () => {
    machinesOffset = Math.max(0, machinesOffset - MACHINES_PAGE);
    void renderMachines();
  });
  $('btn-machines-next')?.addEventListener('click', () => {
    if (machinesOffset + MACHINES_PAGE < machinesTotal) machinesOffset += MACHINES_PAGE;
    void renderMachines();
  });
  $('btn-machines-refresh')?.addEventListener('click', () => void renderMachines());

  $('machines-claim-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!claimMachine) return;
    const btn = $('btn-machines-claim');
    setBusy(btn, true, t('web.machines.claimBusy'));
    try {
      const body = { reason: $('machines-claim-reason').value.trim() };
      if (claimMachine.hasPin) body.pin = $('machines-claim-pin').value;
      const res = await api('POST', `/machines/${encodeURIComponent(claimMachine.id)}/claim`, body);
      if (res.status !== 201) {
        // reason_required / pin_required / bad_pin / machine_revoked — тексты сервера
        text($('machines-claim-error'), res.body?.error?.message ?? t('common.serverError'));
        return;
      }
      const { sessionId, claimId, machineId, password } = res.body;
      closeMachineClaim();
      text($('machines-error'), '');
      // дальше — существующий flow machine-сеанса: approved → терминал
      state.connect = { sessionId, claimId, machineId: machineId ?? claimMachine.id };
      text($('op-chat-log'), ''); // лог чата не переживает сеанс (приёмка C+D, minor UI)
      // G1: пароль сеанса — коллега подключается join-формой по ID+паролю
      showJoinCard(sessionId, password);
      showOnly('op-waiting');
      openSignal();
    } finally {
      setBusy(btn, false);
    }
  });
  $('btn-machines-claim-cancel')?.addEventListener('click', () => closeMachineClaim());
  $('btn-machines-add')?.addEventListener('click', () => openMachineAdd());
  $('machines-add-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitMachineAdd();
  });
  $('btn-machines-add-cancel')?.addEventListener('click', () => closeMachineAdd());
  $('btn-machines-add-close')?.addEventListener('click', () => closeMachineAdd());

  $('btn-nav-machines')?.addEventListener('click', () => showMachines());
  $('btn-nav-team')?.addEventListener('click', () => {
    closeMachineClaim();
    showTeam();
  });
  $('btn-nav-connect')?.addEventListener('click', () => {
    closeMachineClaim();
    showConnectForm();
  });
  // Панель команды: монтируем один раз (формы/кнопки внутри view-team).
  bindTeam({
    api, t, showOnly, getMe, getLocale, onOpenMachines: () => showMachines(),
    // выключатель помощи по ссылке сработал на сервере — применяем сразу и сообщаем другим вкладкам
    onGuestHelpChange: (enabled) => { setGuestHelp(enabled); guestHelpChannel?.postMessage({ type: 'guest-help', enabled }); },
  });

  // B6 этап 1: адресная книга, история, журнал (паритет с desktop)
  records = bindRecords({ api, t, getLocale, showOnly, $, getRole: () => currentRole });
  account = bindAccount({ api, t, showOnly, $, onBack: () => { hide($('account-totp-required')); showLanding(currentRole); } });
  $('btn-nav-account').addEventListener('click', () => account.show());
  $('btn-nav-contacts')?.addEventListener('click', () => records.showContacts());
  $('btn-nav-history')?.addEventListener('click', () => records.showHistory());
  $('btn-nav-audit')?.addEventListener('click', () => records.showAudit());
  $('btn-contacts-back')?.addEventListener('click', () => showConnectForm());
  $('btn-history-back')?.addEventListener('click', () => showConnectForm());
  $('btn-audit-back')?.addEventListener('click', () => showConnectForm());

  // Drag&drop файла на экран сеанса, как в desktop.
  const zone = $('op-remote');
  zone?.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('drop-hover'); });
  zone?.addEventListener('dragleave', () => zone.classList.remove('drop-hover'));
  zone?.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drop-hover');
    sendFile(e.dataTransfer?.files?.[0]);
  });

  $('btn-fullscreen')?.addEventListener('click', () => {
    $('remote-video').requestFullscreen?.().catch(() => { /* пользователь отказал */ });
  });
  $('btn-fit')?.addEventListener('click', () => {
    const video = $('remote-video');
    const cover = video.classList.toggle('fit-cover');
    text($('btn-fit'), cover ? t('web.session.fitFit') : t('web.session.fitFill'));
  });

  // До входа «Выйти» — уход с панели на главную; после входа — завершение
  // сессии на сервере и возврат к форме входа.
  $('btn-logout')?.addEventListener('click', async () => {
    if (!token) {
      location.assign('/downloads');
      return;
    }
    await api('POST', '/auth/logout').catch(() => {});
    forgetSession();
    location.replace('/operator');
  });

  $('lang-select')?.addEventListener('change', (e) => {
    localStorage.setItem('enot-locale', e.target.value);
    location.reload(); // статичная страница: перезагрузка мгновенна и честна
  });
}

// ---- запуск ----

(async function boot() {
  // Локаль: сохранённый выбор сильнее серверного (Accept-Language), фолбэк en.
  const baked = document.body.dataset.locale;
  const saved = localStorage.getItem('enot-locale');
  setLocale(saved === 'ru' || saved === 'en' ? saved : (baked === 'en' ? 'en' : 'ru'));
  document.documentElement.lang = getLocale();
  applyI18n();
  const lang = $('lang-select');
  if (lang) lang.value = getLocale();
  wire();
  // Ссылка помощи (#guest=…) в адресе строки: и при загрузке, и когда её
  // вставляют в уже открытую страницу — окно оператора в приложении повторно
  // открывает ту же страницу, меняется только hash, перезагрузки нет.
  let linkDisabled = false;
  const linkValue = takeGuestHash();
  if (linkValue !== null && !guestHelp) linkDisabled = true; // выключена администратором
  if (guestHelp) show($('guest-form'));
  window.addEventListener('hashchange', () => {
    const value = takeGuestHash();
    if (value === null) return;
    if (!guestHelp) { text($('login-error'), t('guest.disabled')); return; }
    if (state.connect) return; // живой сеанс ссылка не прерывает
    if (token) {
      // приглашение действует только для помощи без аккаунта — вошедшему оно не нужно
      showLanding(currentRole);
      text($('conn-error'), t('guest.loggedIn'));
      return;
    }
    const invite = parseGuestInvite(value);
    text($('guest-error'), invite ? '' : t('guest.invalid'));
    if (invite) $('guest-link').value = invite;
    $('btn-guest').focus();
  });

  // Страница отдаётся сервером по роли из cookie; bearer в памяти мог не
  // дожить до перезагрузки — сверяемся с /auth/me и показываем честное состояние.
  const me = await api('GET', '/auth/me');
  if (me.status === 200) {
    const user = me.body.user;
    text($('op-user-name'), user.name);
    text($('op-user-role'), roleName(user.role));
    if (!ALLOWED_ROLES.includes(user.role)) {
      forgetSession();
      showOnly('view-denied');
      return;
    }
    // Панель машин — только admin (spec §UI машин); оператор её не видит.
    account.setUser(user);
    currentUserId = user.id;
    applyRoleUi(user.role);
    if (user.totpSetupRequired) requireTotpSetup();
    else showLanding(user.role);
    if (linkValue !== null) text($('conn-error'), t(guestHelp ? 'guest.loggedIn' : 'guest.disabled'));
    return;
  }
  // Токена в памяти нет (перезагрузка страницы) или он истёк. Cookie хранит
  // только роль — действовать без токена всё равно нельзя (RBAC держит),
  // поэтому честно показываем вход: с сообщением, если роль в cookie была.
  const hadRole = Boolean(readRoleCookie());
  forgetSession();
  showOnly('view-login');
  if (linkDisabled) text($('login-error'), t('guest.disabled'));
  else {
    if (hadRole) text($('login-error'), t('web.session.expired'));
    if (guestHelp && linkValue !== null) {
      const invite = parseGuestInvite(linkValue);
      if (invite) $('guest-link').value = invite;
      else text($('guest-error'), t('guest.invalid'));
      $('btn-guest').focus();
    }
  }
  void initRemember();
})();
