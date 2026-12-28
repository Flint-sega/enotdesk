// EnotDesk main-процесс: окно/процесс, конфигурация, токены, WS-сигналинг,
// ворота нативного ввода по реальному WS-состоянию, выбор источника захвата.
// Рендереру доступен только context-isolated мост window.enot (preload.cjs).

import { app, BrowserWindow, ipcMain, session, desktopCapturer, screen, clipboard, systemPreferences, Menu, Tray, nativeImage, dialog, Notification, powerSaveBlocker, safeStorage, shell, nativeTheme } from 'electron';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import WebSocket from 'ws';
import { createApi } from './lib/api.mjs';
import { createSignalClient } from './lib/signal.mjs';
import { createInputGate } from './lib/protocol.mjs';
import { createNativeInput, loadPlatformAdapter } from './lib/native-input.mjs';
import { createInputPipeline } from './lib/input-pipeline.mjs';
import { createInputArbiter } from './lib/input-arbiter.mjs';
import { INPUT_KEYS, GUEST_INVITE_RE, GUEST_GRANT_TOKEN_RE } from './lib/protocol.mjs';
import { normalizeHostId, formatHostId, sanitizeCallerName } from './lib/connect-input.mjs';
import { macSettingsUrl, resolvePrimaryScreen, resolveDisplayMediaRequest, displayBounds } from './lib/capture-policy.mjs';
import { supportsSystemAudio } from './lib/audio-policy.mjs';
import { parseVideoProfileCommand } from './lib/video-profile.mjs';
import { sanitizeFileName } from './lib/file-transfer.mjs';
import { createFileManagerHost } from './lib/file-manager-host.mjs';
import { normalizeServerUrl } from './lib/server-url.mjs';
import { resolveServerUrl, isFirstRun as isFirstStartup, DEFAULT_SERVER_URL } from './lib/first-run.mjs';
import { safeCode, resolveInstallSource, installWorkRoot, runElevatedAgentInstall, RESULT_OK as INSTALL_RESULT_OK } from './lib/agent-install.mjs';
import { parseJoinLink, reportJoin, joinServerDecision } from './lib/join.mjs';
import { parseInviteLink, parseGuestDeepLink } from './lib/invite-link.mjs';
import { buildTrayState } from './lib/tray-state.mjs';
import { createAgent, createAgentApi, createIceServersFetcher } from './lib/agent.mjs';
import { createAgentInputSink } from './lib/agent-input.mjs';
import { createBridgeRelay, BRIDGE_IPC } from './agent-bridge/relay.mjs';
import { createTermHost } from './lib/term.mjs';
import { showToast } from './lib/notify.mjs';
import { createMachineServices } from './lib/machine-services.mjs';
import { createOpCredentialsStore } from './lib/op-credentials.mjs';
import { operatorWindowUrls, isAllowedNavigation, probeOperatorServer, isTrustedOperatorFrame, rememberAllowed, guestInviteTarget } from './lib/operator-window.mjs';
import {
  onIncoming as chatWidgetOnIncoming,
  onCollapse as chatWidgetOnCollapse,
  onExpand as chatWidgetOnExpand,
  shouldNotify as chatWidgetShouldNotify,
} from './lib/chat-widget.mjs';
import { createSessionSpawner, helperLaunchPlan } from './lib/session-spawn.mjs';
import { updateMarkerPath } from './lib/win-service.mjs';
import { createVideoHost } from './lib/video-host.mjs';
import { inputEventToCommands } from './lib/input-translate.mjs';
import { resolveConsoleUser, noNewPrivs } from './lib/console-user.mjs';
import { UPDATE_REPO, updateFeedUrl, notifyFeedName, updateDecision, updateInstallDecision, agentUpdatePolicy } from './lib/updater.mjs';
import { checkManifestUpdate, downloadAndVerifyUpdate, applyDownloadedUpdate } from './lib/self-update.mjs';
import { isNewerVersion } from './lib/version-check.mjs';
import { t, setLocale } from './lib/i18n.mjs';
import { createSvcDiag, envDiagSlice, maskJoinTokens } from './lib/svc-diag.mjs';
import { secureProgramDataDir, isPlainFile } from './lib/programdata-acl.mjs';
import { createKeepAwake } from './lib/keep-awake.mjs';
import { createBootLog } from './lib/boot-log.mjs';
import { linuxOzonePlatform } from './lib/ozone.mjs';
import { protocolTarget } from './lib/protocol-handler.mjs';
import { WEBRTC_MDNS_FEATURE, withDisabledFeature } from './lib/chromium-features.mjs';
import { gdmVideoStatus } from './lib/gdm-status.mjs';
import { applyDesktopEntry } from './lib/desktop-entry.mjs';
import { createClipEchoGuard } from './lib/clipboard-sync.mjs';
import { parseAnnotateMessage, createAnnotateRateLimiter } from './lib/annotate.mjs';
import { formatDiagnosticsReport, tailLogLines } from './lib/diagnostics.mjs';

// Вехи старта (мс от начала процесса, performance.now): смоук печатает их строкой
// SMOKE timing — замер «до/после» оптимизаций запуска без внешних инструментов.
const bootMarks = { imports: Math.round(performance.now()) };

// Диагностика Windows-службы (W-U2): первый маркер каждого запуска процесса —
// ДО ветки службы. Если svc-ветка НЕ вошла, а эта строка в логе есть —
// Environment REG_MULTI_SZ не доставлен процессу (гипотеза №1) либо диспетчер
// отверг таблицу (№2б); различаем по следующим строкам.
const svcDiag = createSvcDiag();
// Волна F (P2-5): первая строка диагностики больше не пишется в ProgramData
// ДО выставления прав — она буферизуется. В svc-ветке сброс идёт ПОСЛЕ
// secureProgramDataDir (SYSTEM не пишет в ProgramData до ACL); на остальных
// путях сброс сразу после ветки службы (у ребёнка родитель уже выставил ACL,
// у GUI-клиента — прежнее поведение, SYSTEM там нет).
const pendingSvcDiag = [];
const svcDiagDefer = (tag, msg) => { pendingSvcDiag.push([tag, msg]); };
// argv может нести join-ссылку с одноразовым токеном — в лог он не идёт
// (контракт svc-diag: секреты не пишутся, ревью v0.4.4)
svcDiagDefer('main', `pid=${process.pid} exec="${process.execPath}" argv=${maskJoinTokens(JSON.stringify(process.argv))} env[${envDiagSlice()}]`);

// Локаль (лаба 05.10 + ревизия 06.10): принудительный --lang=en-US здесь
// ЗАПРЕЩЁН. app.getLocale() до ready возвращает пустую строку у ВСЕХ (проба на
// пинненном Electron 44.3.0), фолбэк «пустой locale → en-US» срабатывал на
// каждом запуске и убивал ru.pak. Настоящий корень краша был в составе pak'ов
// ([ru, en] без en-US.pak — см. build/electron-builder.yml): с полным набором
// pak'ов Chromium сам выбирает локаль системы и фолбэчит в en-US.

// Решения, принятые до создания boot-лога (setPath userData ниже): попадут
// в boot-лог сразу после его создания — svc-diag вне Windows глухой, а эти
// решения обязаны оставлять след на Linux (философия «окно не молчит»).
const earlyNotes = [];
// Wayland-сессии (лаба 05.10): Electron 44 переменную ELECTRON_OZONE_PLATFORM_HINT
// игнорирует и без флага падает при старте на Wayland. Явно ведём клиент через
// Xwayland (на X11-сессиях флаг no-op). Пользовательский --ozone-platform не перекрываем.
// Агент без графического сеанса — headless (см. client/lib/ozone.mjs).
try {
  if (process.platform === 'linux' && !app.commandLine.hasSwitch('ozone-platform')) {
    const ozone = linuxOzonePlatform({ agent: process.env.EDESK_AGENT === '1', env: process.env });
    app.commandLine.appendSwitch('ozone-platform', ozone);
    // без дисплея GPU-процесс не инициализируется и сыплет ошибками EGL/ANGLE —
    // окон у агента нет, ускорение ему не нужно
    if (ozone === 'headless') app.commandLine.appendSwitch('disable-gpu');
    earlyNotes.push(ozone === 'headless'
      ? 'linux: --ozone-platform=headless (агент без DISPLAY: видео и ввод недоступны)'
      : 'linux: --ozone-platform=x11 (без флага Electron 44 падает на Wayland-сессиях)');
  }
} catch { /* commandLine недоступен до ready — живём как есть */ }

// Окно брандмауэра Windows при сеансе (лаба 23.10): слушатель mDNS (UDP 5353) у
// WebRTC выключаем — см. client/lib/chromium-features.mjs. Пользовательские
// --disable-features с командной строки сохраняются.
try {
  const current = app.commandLine.getSwitchValue('disable-features');
  app.commandLine.appendSwitch('disable-features', withDisabledFeature(current, WEBRTC_MDNS_FEATURE));
  earlyNotes.push(`webrtc: --disable-features=${WEBRTC_MDNS_FEATURE} (без слушателя mDNS и окна брандмауэра)`);
} catch { /* commandLine недоступен — живём как есть */ }

// 0C-6: Иммутабельный elevated-установщик службы Windows (без .cmd из %TEMP%).
if (process.platform === 'win32' && process.argv.includes('--install-agent-service')) {
  process.exit(runElevatedAgentInstall());
}

// Родительский режим Windows-службы (EDESK_AGENT_SVC=1, дефект №4): процесс
// запущен SCM'ом как службу — Electron не инициализируем, работаем тонкой
// SCM-обёрткой (win-service.mjs), которая держит живым дочерний агент (тот же
// exe с EDESK_AGENT=1). Без StartServiceCtrlDispatcher SCM убивает процесс
// по 1053 (живой сеанс 28.09, W-U2). Ветка стоит ДО любого обращения к app.
if (process.env.EDESK_AGENT_SVC === '1' && process.platform === 'win32') {
  // P2-5 (ревью 22.10) + 0C-6: до первой записи от SYSTEM — права на ProgramData\EnotDesk.
  // При acl.ok === false в ProgramData ничего не пишем и помечаем дочернему агенту fail-closed.
  const acl = secureProgramDataDir();
  if (acl.ok) {
    for (const [tag, msg] of pendingSvcDiag.splice(0)) svcDiag.write(tag, msg);
    svcDiag.write('svc', 'svc-ветка вошла (EDESK_AGENT_SVC=1 доставлен)');
    svcDiag.write('svc', `ProgramData\\EnotDesk: права выставлены${acl.moved ? `; подменённая папка отодвинута в ${acl.moved}` : ''}${acl.removed.length ? `; удалены ссылки: ${acl.removed.join(', ')}` : ''}`);
  } else {
    pendingSvcDiag.splice(0);
    console.error(`[enotdesk-svc] ProgramData\\EnotDesk ACL failed (шаг ${acl.step}): ${acl.error}`);
  }
  try {
    const { runAsScmParent } = await import('./lib/win-service.mjs');
    await runAsScmParent({
      childArgv: process.argv.slice(1),
      childEnv: {
        EDESK_AGENT_SVC: '', // ребёнок — обычный агент, не родитель
        ...(acl.ok ? {} : { EDESK_PROGRAMDATA_UNSAFE: '1' }),
      },
      log: console,
      diag: acl.ok ? svcDiag : { write: () => false },
    });
  } catch (e) {
    console.error(`[enotdesk-svc] родительский цикл упал: ${e.message}`);
    if (acl.ok) svcDiag.write('svc', `родительский цикл упал: ${e.message}`);
    process.exit(1);
  }
  if (acl.ok) svcDiag.write('svc', 'диспетчер вернулся — служба остановлена, exit 0');
  process.exit(0); // диспетчер вернулся — служба остановлена
}
// Дошли сюда на запуске SCM'ом — значит EDESK_AGENT_SVC не доставлен: процесс
// пошёл как обычный GUI-клиент, SCM не дождётся отчёта (7009/1053).
// Ребёнок службы (EDESK_AGENT=1, SESSIONNAME=Services унаследованы) сюда тоже
// доходит штатно — это НЕ сигнал о недоставке (ревью v0.4.4).
for (const [tag, msg] of pendingSvcDiag.splice(0)) svcDiag.write(tag, msg);
if (process.platform === 'win32' && process.env.EDESK_AGENT !== '1' && process.argv.some((a) => /EnotDesk\.exe/i.test(a)) && process.env.SESSIONNAME === 'Services') {
  svcDiag.write('main', `ВНИМАНИЕ: svc-ветка НЕ вошла, запущены как служба. env[${envDiagSlice()}]`);
}

const SMOKE = process.env.EDESK_SMOKE === '1';
// Страховка пустого окна (приёмка R-1, 21.12): за это время страница главного окна
// должна загрузиться; иначе — одна повторная загрузка, затем диалог вместо пустого окна.
const WINDOW_LOAD_TIMEOUT_MS = 30_000;
// Режим агента-службы (EDESK_AGENT=1): без окна, логи честные в stdout.
// Отдельный userData-профиль даёт агенту свой single-instance-замок, поэтому
// служба и обычный клиент работают на одной машине одновременно.
const AGENT = process.env.EDESK_AGENT === '1';
if (AGENT) app.setPath('userData', path.join(app.getPath('userData'), 'agent'));
// Установленная (NSIS в Program Files) Windows-сборка против портативной:
// electron-builder portable выставляет PORTABLE_EXECUTABLE_FILE, установочная —
// нет. Решает политику автообновления (ADR 0029: установленная обновляется
// сама после подтверждения, портативная — только уведомление).
const WIN_INSTALLED = process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE;
// EDESK_SMOKE_FIRSTRUN=1 (вместе с EDESK_SMOKE=1): изолированный профиль без
// settings.json — честный прогон и скриншот первого запуска, данные не трогаем.
if (SMOKE && process.env.EDESK_SMOKE_FIRSTRUN === '1') {
  app.setPath('userData', path.join(app.getPath('userData'), 'smoke-firstrun'));
}

// Версия продукта: в упаковке — app.getVersion(); в dev Electron отдаёт свою версию,
// поэтому один раз при старте читаем фактическую из корневого package.json.
const pkg = (() => {
  try {
    return createRequire(import.meta.url)('../package.json');
  } catch (e) {
    // не выдумываем версию: футер просто не покажется, но сбой виден в логе
    console.error('Не удалось прочитать версию из корневого package.json (футер останется без версии):', e.message);
    return {};
  }
})();

// Boot-лог окна (v0.6.4, приём RustDesk): always-on файловый журнал жизни
// окна/приложения — «окно не молчит» не должно требовать маркера или живого
// stdout. svc-diag остаётся расширенной Windows-диагностикой по маркеру.
// Создаётся после финального setPath userData: агент/смоук живут в своих профилях.
const bootLog = createBootLog({ userDataDir: app.getPath('userData') });
bootLog.write('main', `pid=${process.pid} platform=${process.platform} version=${app.isPackaged ? app.getVersion() : (pkg.version ?? '?')} argv=${maskJoinTokens(JSON.stringify(process.argv))}`);
for (const note of earlyNotes.splice(0)) bootLog.write('main', note);

// Вшитый при сборке адрес сервера (R03): electron-builder extraMetadata кладёт
// ключ в package.json внутри app.asar (build/electron-builder.yml), dev-прогон
// может задать его переменной окружения. Пустая строка = «не задано».
const BAKED_SERVER_URL = pkg.ENOT_BAKED_SERVER_URL || process.env.ENOT_BAKED_SERVER_URL || null;

// ТЕСТОВЫЕ флаги (только сборки для живой приёмки, в prod-релизах отсутствуют):
// ENOT_AUTO_SESSION=1 — клиент сам создаёт сеанс при старте (ID/пароль стабильны,
// пока процесс жив; новый — при перезапуске); ENOT_AUTO_CONSENT=1 — claim
// оператора подтверждается автоматически (без диалога согласия). Включаются
// вшиванием в package.json при сборке (-c.extraMetadata.ENOT_AUTO_*).
// ВАЖНО: extraMetadata может записать значение ЧИСЛОМ (1, не '1') — сравнение
// только строкой молча ломало флаги (сборка-тест 28.09, авто-согласие не
// срабатывало); приводим к строке.
const TEST_AUTO_SESSION = String(pkg.ENOT_AUTO_SESSION) === '1';
const TEST_AUTO_CONSENT = String(pkg.ENOT_AUTO_CONSENT) === '1';
// Видео машинного сеанса без хелпера — захват getDisplayMedia в скрытом мосту:
// Linux (ADR 0031) и macOS (ADR 0038). EDESK_AGENT_VIDEO=off — выключатель.
const BRIDGE_CAPTURE = (process.platform === 'linux' || process.platform === 'darwin') && process.env.EDESK_AGENT_VIDEO !== 'off';

let win = null;
let settingsPath = null;
const VALID_ACCESS_MODES = new Set(['password_or_confirm', 'confirm_always', 'password_only']);
let appTray = null;
let trayUiState = { hostState: 'idle', acceptEnabled: true };

let settings = {
  serverUrl: DEFAULT_SERVER_URL,
  allowInsecureHttp: false,
  locale: null,
  theme: null,
  hostId: null,
  hostSecret: null,
  callerName: '',
  accessMode: 'password_or_confirm',
  allowIdOnly: true,
  recentConnections: [],
};
function effectiveTheme() {
  if (settings.theme === 'dark' || settings.theme === 'light') return settings.theme;
  try { return nativeTheme?.shouldUseDarkColors === false ? 'light' : 'dark'; } catch { return 'dark'; }
}
function themeBg(theme) {
  return theme === 'light' ? '#F6F7F5' : '#0B1014';
}
// Первый запуск: был ли settings.json до старта (заполняется в loadSettings ДО
// записи файла) и подтвердил ли его рендерер («Продолжить»).
let settingsFileExistedAtBoot = true;
let firstRunConfirmed = false;
const firstRun = () => isFirstStartup({ settingsFileExisted: settingsFileExistedAtBoot, confirmed: firstRunConfirmed });

// Закреплённый ID ПК (просьба владельца, приёмка 02.10): 9 цифр, генерируется
// один раз и живёт в settings.json — переустановка/снос профиля меняет его,
// перезапуски нет. Пароль помощи — наоборот, новый на каждый запуск приложения
// (в памяти процесса). Оператор подключается по hostId; сервер находит живой
// сеанс ПК по нему (миграция v8).
function generateHostId() {
  return String(100000000 + crypto.randomInt(900000000));
}
function generateHostSecret() {
  return crypto.randomBytes(24).toString('base64url');
}
function launchPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}
let helpPassword = launchPassword();
let nextSessionForJoin = false;
let lastHostToken = null;
function rotateHelpPassword() {
  helpPassword = launchPassword();
  return helpPassword;
}

// Один экземпляр на машину: второй запуск просто уходит, а этот получает
// second-instance и показывает окно. Заодно закрывает обход «одно окно —
// одна роль» двойным запуском портативки. EDESK_ALLOW_MULTI=1 — явный
// тестовый обход для проверки двух ролей на одном компьютере.
const allowMulti = process.env.EDESK_ALLOW_MULTI === '1';
const gotLock = allowMulti || app.requestSingleInstanceLock();
if (!gotLock) app.quit();

// One-click (R04): протокол enotdesk://join регистрирует только упакованное
// приложение. dev/SMOKE не должны мусорить в системе и перехватывать ссылки
// у установленной сборки; агент-службе (без окна и клиентских сеансов) он не нужен.
const PROTOCOL_REGISTERED = !SMOKE && !AGENT && app.isPackaged;
// Портатив не регистрирует свою временную распаковку (A-10, 24.10): см. lib/protocol-handler.mjs
const protocolExe = protocolTarget({ platform: process.platform, env: process.env, exists: fs.existsSync });
if (PROTOCOL_REGISTERED) {
  if (protocolExe) app.setAsDefaultProtocolClient('enotdesk', protocolExe, []);
  else app.setAsDefaultProtocolClient('enotdesk');
}

// Join-ссылка может прийти до готовности окна: argv на win/linux (запуск по
// ссылке) и 'open-url' на macOS до ready. Парсим отложенно — после loadSettings,
// рендереру отправляем после загрузки окна (flushPendingJoin на did-finish-load).
let pendingRawJoin = null;
let pendingJoin = null;
let pendingInviteToken = null; // строка-токен из parseInviteLink — ждёт загрузки окна
let pendingGuestLink = null;   // { server, invite, link } из parseGuestDeepLink (Волна 1)
let winLoaded = false;

function applyInviteLink(raw) {
  const parsed = parseInviteLink(raw);
  if (!parsed) return false;
  pendingInviteToken = parsed.token;
  if (win && !win.isDestroyed()) {
    // Тот же гвард, что у join (приёмка 02.10): живой сеанс не прерываем и
    // свёрнутое клиентом окно не выдёргиваем; префилл уйдёт на did-finish-load.
    if (!gate.isOpen()) {
      if (win.isMinimized()) win.restore();
      win.show();
    }
    flushPendingInvite();
  }
  return true;
}

function applyJoinLink(raw) {
  if (AGENT) {
    console.log('[enotdesk] join-ссылка игнорируется: режим службы агента');
    return false;
  }
  const parsed = parseJoinLink(raw);
  if (!parsed) return false; // не join-ссылка (может быть invite) — молча, решает вызывающий
  // 0C-1 + P1-4: никогда не прерываем активный сеанс и не обходим экран первого запуска
  if (gate.isOpen() || firstRun()) {
    bootLog.write('join', 'join-ссылка проигнорирована: активный сеанс или первый запуск');
    return false;
  }
  // Чужой сервер — только после явного «да» человека в системном диалоге main-процесса
  // (рендерер и страница его не подделают); http не через loopback — только через
  // настройки (ревью безопасности 1.13, 24.10). Тот же сервер — без вопросов.
  const decision = joinServerDecision({ linkServer: parsed.server, currentServer: settings.serverUrl });
  if (decision !== 'same') {
    void confirmJoinServer(parsed, decision).then((yes) => { if (yes) startJoin(parsed); });
    return true;
  }
  startJoin(parsed);
  return true;
}

async function confirmJoinServer(parsed, decision) {
  const host = (() => { try { return new URL(parsed.server).host; } catch { return parsed.server; } })();
  const parent = win && !win.isDestroyed() ? win : undefined;
  try {
    if (decision === 'reject') {
      await dialog.showMessageBox(parent, { type: 'warning', message: t('join.serverHttpRejected', { host }), buttons: ['OK'], noLink: true });
      return false;
    }
    const r = await dialog.showMessageBox(parent, {
      type: 'question',
      message: t('join.serverConfirm', { host }),
      detail: t('join.serverConfirmDetail', { host }),
      buttons: [t('join.serverConfirmYes'), t('join.serverConfirmNo')],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    return r.response === 0;
  } catch {
    return false; // диалог недоступен — сервер не меняем
  }
}

function startJoin(parsed) {
  // 0C-1 + P1-4: не разрываем уже активный утверждённый сеанс и не меняем состояние
  // до завершения первого запуска; для join-сеанса принудительно ротируем пароль и
  // отключаем autoApprovePassword, чтобы хост всегда явно подтверждал подключение.
  if (gate.isOpen() || firstRun()) {
    bootLog.write('join', 'startJoin отклонён: активный сеанс или первый запуск');
    return;
  }
  if (api.hostSessionId && api.hostToken) {
    const old = api;
    old.request('session.end', { sessionId: old.hostSessionId, asHost: true }).catch(() => {});
  }
  settings.serverUrl = parsed.server;
  const saved = saveSettings();
  if (!saved.ok) console.error(`[enotdesk] join: не удалось сохранить адрес сервера: ${saved.error}`);
  api = makeApi();
  // Волна F + ADR 0041: смена сервера — как в enot:setServerUrl — сбрасываем auth,
  // закрываем окно оператора и окна сеансов прежнего сервера, останавливаем старый сигнал.
  finishSignal();
  rotateHelpPassword();
  nextSessionForJoin = true;
  const nextOrigin = operatorWindowUrls(settings.serverUrl)?.origin ?? null;
  if (desktopAuth && desktopAuth.origin !== nextOrigin) setDesktopAuth(null);
  if (operatorOrigin && operatorWindowUrls(settings.serverUrl)?.origin !== operatorOrigin) closeOperatorWindow();
  for (const entry of [...sessionWindows.values()]) {
    if (entry.origin !== nextOrigin && entry.win && !entry.win.isDestroyed()) entry.win.destroy();
  }
  pendingJoin = { server: settings.serverUrl, token: parsed.token };
  if (win && !win.isDestroyed()) {
    if (!gate.isOpen()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  }
  flushPendingJoin();
}

function flushPendingInvite() {
  if (!pendingInviteToken) return;
  // Гард ДО потребления (ревью GLM-5.3: токен съедался, пока win ещё null при
  // старте, и did-finish-load получал уже пусто): не готово окно — ждём.
  if (!win || win.isDestroyed() || !winLoaded) return;
  const token = pendingInviteToken;
  pendingInviteToken = null;
  // ADR 0033: форма принятия приглашения — серверная страница /invite в окне
  // оператора; рендерер по событию только переключается на вкладку «Оператор»
  // (токен приглашения в главный рендерер не уходит).
  win.webContents.send('enot:invite-prefill');
  void openOperatorWindow({ inviteToken: token });
}

function applyGuestDeepLink(raw) {
  if (AGENT) return false;
  const parsed = parseGuestDeepLink(raw);
  if (!parsed) return false;
  if (firstRun()) {
    bootLog.write('guest', 'enotdesk://guest проигнорирован: не завершён первый запуск');
    return false;
  }
  const decision = joinServerDecision({ linkServer: parsed.server, currentServer: settings.serverUrl });
  const deliver = () => {
    const link = `${parsed.server}/operator#guest=${parsed.invite}`;
    pendingGuestLink = { server: parsed.server, invite: parsed.invite, link };
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    flushPendingGuest();
  };
  if (decision !== 'same') {
    void confirmJoinServer(parsed, decision).then((yes) => { if (yes) deliver(); });
    return true;
  }
  deliver();
  return true;
}

function flushPendingGuest() {
  if (!pendingGuestLink || !win || win.isDestroyed() || !winLoaded) return;
  sendToRenderer('enot:guest-link', pendingGuestLink);
  pendingGuestLink = null;
}

function flushPendingJoin() {
  flushPendingInvite(); // invite-ссылка едет в тот же did-finish-load
  flushPendingGuest();
  if (!pendingJoin || !win || win.isDestroyed() || !winLoaded) return;
  sendToRenderer('enot:onJoinStart', pendingJoin);
  pendingJoin = null;
}

function processPendingJoinLink() {
  if (!pendingRawJoin || !app.isReady()) return;
  const raw = pendingRawJoin;
  pendingRawJoin = null;
  // macOS open-url приносит join, invite и guest (enotdesk://guest?…)
  if (!applyJoinLink(raw) && !applyGuestDeepLink(raw)) applyInviteLink(raw);
}

app.on('second-instance', (_event, argv) => {
  if (win && !win.isDestroyed()) {
    // Та же гвард: сеанс идёт — не вырываем свёрнутое клиентом окно наверх
    if (!gate.isOpen()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  }
  // Повторный запуск с join/guest/invite-ссылкой (win/linux) доставляется первому инстансу
  const link = (argv ?? []).find((a) => typeof a === 'string' && (parseJoinLink(a) || parseGuestDeepLink(a) || parseInviteLink(a)));
  if (link && !applyJoinLink(link) && !applyGuestDeepLink(link) && !applyInviteLink(link)) {
    console.log('[enotdesk] получена некорректная ссылка — проигнорирована');
  }
});

// macOS: ссылка приходит через open-url — и до ready (сохраняем до loadSettings),
// и в живом приложении (обрабатываем сразу)
app.on('open-url', (event, url) => {
  event.preventDefault();
  pendingRawJoin = url;
  processPendingJoinLink();
});

// win/linux: ссылка в argv первого запуска (применяется после ready)
const STARTUP_JOIN_LINK = process.argv.slice(1).find((a) => typeof a === 'string' && parseJoinLink(a)) ?? null;
const STARTUP_GUEST_LINK = process.argv.slice(1).find((a) => typeof a === 'string' && parseGuestDeepLink(a)) ?? null;
const STARTUP_INVITE_LINK = process.argv.slice(1).find((a) => typeof a === 'string' && parseInviteLink(a)) ?? null;

// Токены и hostSecret живут только здесь (main). Рендереру не возвращаются.
// 0C-1 + 0B-2 + Волна 1: для join-ссылки всегда confirm_always (autoApprovePassword: false);
// для обычного сеанса — выбранный пользователем accessMode (по умолчанию password_or_confirm).
const hostCredentials = () => {
  const effectiveMode = nextSessionForJoin ? 'confirm_always' : settings.accessMode;
  return {
    hostId: settings.hostId,
    ...(settings.hostSecret ? { hostSecret: settings.hostSecret } : {}),
    ...(lastHostToken ? { previousHostToken: lastHostToken } : {}),
    password: helpPassword,
    accessMode: effectiveMode,
    allowIdOnly: effectiveMode !== 'password_only',
    autoApprovePassword: !nextSessionForJoin && effectiveMode !== 'confirm_always',
  };
};
const makeApi = () => createApi({ baseUrl: settings.serverUrl, hostCredentials });
let api = makeApi();
const keepAwake = createKeepAwake();

// Сигналинг и ворота ввода
let signal = null;
let heartbeatTimer = null;
let reconnectTimer = null;      // грейс-переподключение сигналинга (scheduleSignalReconnect)
let reconnectStartedAt = 0;     // начало текущего грейс-окна
let reconnectGraceMs = null;    // graceMs от сервера (ready-сообщение); null = ещё не известно
let powerBlockerId = null;      // предотвращение засыпания на время активного host-сеанса
const gate = createInputGate();
let signalRole = null;
// Волна 3: песочница Файлового менеджера attended-хоста (по умолчанию fmAllowed === false).
const hostFm = createFileManagerHost({
  mode: 'attended',
  platform: process.platform,
  trashItem: (p) => shell.trashItem(p),
  isGateOpen: () => gate.isOpen() && signalRole === 'host',
  onConsentRequest: (info) => sendToRenderer('enot:fm-consent-req', info),
  log: console,
});
// Таймаут бездействия (v0.4.0): нет инъекции ввода N минут в утверждённом
// сеансе хоста → предупреждение и завершение. ENOT_IDLE_MINUTES, 0 — выкл.
const IDLE_MINUTES = Math.max(0, Number(process.env.ENOT_IDLE_MINUTES ?? 30));
let lastInputAt = 0;
let idleWarned = false; // уже показывали предупреждение о скором завершении
// Арбитраж ввода мультиоператора (W-C4): активный вводчик один, решение — только
// в main (конвенция продукта). Рендерер получает события смены и сам рассылает
// grants по input-каналам операторов (каналы живут в рендерере host-стороны).
const inputArbiter = createInputArbiter({
  onChange: (activeOp, operators, participants) => sendToRenderer('enot:input-active', { claimId: activeOp, operators, participants }),
});
let droppedInputCount = 0; // события не-активных операторов (svc-diag, без тел событий)
let droppedInputLoggedAt = 0;
// Последняя ошибка загрузки koffi — попадает в честный статус ввода клиента
let lastKoffiError = null;
// koffi грузится лениво: permissions()/status() его не трогают, только старт host-сеанса
// или первый реальный ввод; нет пакета — честный инертный режим.
const nativeInput = createNativeInput({
  getAdapter: () => {
    let koffi;
    try { koffi = createRequire(import.meta.url)('koffi'); } catch (e) {
      // честная причина в статусе клиента: SAC/антивирус блокирует koffi.node,
      // portable-распаковка, ABI-несовпадение — видно без доступа к машине
      lastKoffiError = 'koffi-require-failed: ' + (e?.message ?? e);
      return { available: false, platform: process.platform, reason: lastKoffiError };
    }
    const ad = loadPlatformAdapter(koffi);
    if (!ad.available && lastKoffiError) return { ...ad, reason: lastKoffiError };
    return ad;
  },
});
// Единая проводка ввода: те же ворота и диспетчер, что проверяет тест шва
const inputPipeline = createInputPipeline({ gate, nativeInput });
let selectedSource = null; // {id, name, bounds:{width,height}, hwnd|null, source} физические пиксели
// Wayland (GNOME): каждый desktopCapturer.getSources открывает системное окно
// «поделиться экраном» и ждёт человека — выбранный там источник переиспользуем
const isWaylandSession = () => process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY;
let windowRectAt = 0;      // момент последнего обновления rect окна-источника

function loadSettings() {
  let savedUrl = null;
  settingsPath = path.join(app.getPath('userData'), 'settings.json');
  // Первый запуск считаем по отсутствию файла ДО его записи: закреплённый ID ПК
  // сохраняется сразу (ниже), и позже файл уже есть у всех.
  settingsFileExistedAtBoot = fs.existsSync(settingsPath);
  try {
    // Срезаем BOM, если файл писался Windows PowerShell 5.1 (Set-Content -Encoding
    // UTF8 ставит BOM, JSON.parse на нём падает — ревью 28.09).
    const text = fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(text);
    if (typeof raw.serverUrl === 'string' && raw.serverUrl) savedUrl = raw.serverUrl;
    settings.allowInsecureHttp = raw.allowInsecureHttp === true;
    settings.locale = raw.locale === 'ru' || raw.locale === 'en' ? raw.locale : null; // null = по системе
    settings.theme = raw.theme === 'dark' || raw.theme === 'light' ? raw.theme : null; // null = по теме ОС
    // Закреплённый ID ПК: читаем сохранённый (иначе генерировался бы заново
    // при каждом запуске — ровно то, чего владелец не хочет)
    if (/^\d{9}$/.test(raw.hostId ?? '')) settings.hostId = raw.hostId;
    if (typeof raw.hostSecret === 'string' && raw.hostSecret.length >= 16 && raw.hostSecret.length <= 256) {
      settings.hostSecret = raw.hostSecret;
    }
    settings.callerName = sanitizeCallerName(raw.callerName);
    settings.accessMode = VALID_ACCESS_MODES.has(raw.accessMode) ? raw.accessMode : 'password_or_confirm';
    settings.allowIdOnly = settings.accessMode !== 'password_only';
    if (Array.isArray(raw.recentConnections)) {
      settings.recentConnections = raw.recentConnections
        .filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && r.id.length <= 64 && ['id', 'link', 'machine'].includes(r.kind))
        .slice(0, 10)
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          label: typeof r.label === 'string' ? r.label.slice(0, 80) : r.id,
          at: typeof r.at === 'string' ? r.at.slice(0, 40) : '',
        }));
    }
  } catch {
    // первый запуск — файл настроек ещё не существует
    bootLog.write('config', `settings.json не читается (${settingsPath}) — продолжаем с дефолтами`);
  }
  // Порядок резолва (spec §первый запуск): сохранённый → enotdesk-server.txt
  // рядом с exe → вшитый при сборке → дефолт. saved и provisioned-источники
  // проходят normalizeServerUrl при каждом старте (SEC-006/SEC-007): невалидный
  // адрес честно отбрасывается до дефолта; галочка allowInsecureHttp из настроек
  // распространяется только на saved.
  const resolvedServer = resolveServerUrl({
    saved: savedUrl,
    savedAllowInsecureHttp: settings.allowInsecureHttp,
    execPath: process.execPath,
    baked: BAKED_SERVER_URL,
  });
  settings.serverUrl = resolvedServer.url;
  bootLog.write('config', `serverUrl=${resolvedServer.url} (источник: ${resolvedServer.source})`);
  setLocale(settings.locale); // строки main-процесса — тоже из словаря (null оставляет ru по умолчанию)
  // Закреплённый ID ПК + секрет владения (0B-2): генерируются один раз и сохраняются.
  let needSaveIdentity = false;
  if (!/^\d{9}$/.test(settings.hostId ?? '')) {
    settings.hostId = generateHostId();
    needSaveIdentity = true;
  }
  if (!settings.hostSecret || settings.hostSecret.length < 16) {
    settings.hostSecret = generateHostSecret();
    needSaveIdentity = true;
  }
  if (needSaveIdentity) saveSettings();
  api = makeApi();
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Не удалось сохранить настройки: ${e.message}` };
  }
}

// История недавних подключений (без паролей и токенов, не более 10 записей, ADR 0041)
function pushRecentConnection({ id, kind, label }) {
  if (!id || !['id', 'link', 'machine'].includes(kind)) return;
  const cleanId = String(id).slice(0, 64);
  const cleanLabel = String(label || cleanId).slice(0, 80);
  const next = [
    { id: cleanId, kind, label: cleanLabel, at: new Date().toISOString() },
    ...(settings.recentConnections ?? []).filter((r) => !(r.kind === kind && r.id === cleanId)),
  ].slice(0, 10);
  settings.recentConnections = next;
  saveSettings();
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Автообновление (история 34): только упакованное приложение — dev, EDESK_SMOKE
// и агент-служба не проверяют ничего. Проверка раз в сутки; фид — generic-провайдер
// electron-updater на GitHub Releases (latest*.yml к релизу прикладывает release.yml).
// electron-updater — мягкая зависимость: если пакета нет, честно логируем и остаёмся
// на уведомлениях по фиду (fetch + чистый парсер updater.mjs), установку не подменяем.
// Windows: установленная сборка (NSIS) обновляется как mac/linux; портативный .exe —
// только уведомление со ссылкой на страницу релизов (update.manualBanner), ADR 0029.
const UPDATE_CHECK_MS = 24 * 60 * 60 * 1000;
// Активный updater (нужен в will-quit) и подтверждённое к установке обновление.
let activeUpdater = null;
let updateOnQuitVersion = null;

function startUpdater() {
  if (SMOKE || AGENT || !app.isPackaged) return;
  const feedUrl = updateFeedUrl(UPDATE_REPO);
  const notify = (payload) => sendToRenderer('enot:update', payload);
  // mac без подписи (флаг сборки ENOT_MAC_SELF_UPDATE не вшит) и Linux без
  // AppImage (ADR 0043) — только уведомление по общему latest.yml.
  const macSelfUpdate = pkg.ENOT_MAC_SELF_UPDATE === true || pkg.ENOT_MAC_SELF_UPDATE === 'true';
  const linuxAppImage = Boolean(process.env.APPIMAGE);
  const installPolicy = updateInstallDecision({
    platform: process.platform,
    winInstalled: WIN_INSTALLED,
    macSelfUpdate,
    linuxAppImage,
  });
  let autoUpdater = null;
  if (installPolicy.autoDownload) {
    try { autoUpdater = createRequire(import.meta.url)('electron-updater').autoUpdater; } catch { autoUpdater = null; }
  }
  if (!autoUpdater) {
    const feedFile = notifyFeedName(process.platform, { macSelfUpdate, linuxAppImage });
    bootLog.write('update', `только уведомления о версиях: фид ${feedUrl}${feedFile}`);
    const check = async () => {
      try {
        const res = await fetch(feedUrl + feedFile);
        const d = updateDecision({ current: app.getVersion(), feedText: res.ok ? await res.text() : null });
        if (d.update) notify({ version: d.version, auto: false });
      } catch { /* баннер не критичен, следующий цикл через сутки */ }
    };
    void check();
    setInterval(check, UPDATE_CHECK_MS);
    return;
  }
  // SEC-010: mac/linux и установленная Windows-сборка качают заранее, но
  // «применить при выходе» — только после явного подтверждения человеком
  // (диалог на update-downloaded ниже). Дефолт — не ставить. Портативный
  // .exe Windows самоустановку не поддерживает (запущенный самораспаковщик
  // не заменить) — только уведомление.
  autoUpdater.autoDownload = installPolicy.autoDownload;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableWebInstaller = true;
  // Решения updater'а (в т.ч. отказ ставить при выходе, ошибки запуска
  // установщика через elevate.exe) видны только в его логгере — у GUI-приложения
  // stdout нет (находка 10.10: подтверждённое обновление молча не ставилось,
  // и причин в следах не оставалось). Пишем в boot-лог, тег update.
  autoUpdater.logger = {
    info: (m) => bootLog.write('update', String(m)),
    warn: (m) => bootLog.write('update', String(m)),
    error: (m) => bootLog.write('update', String(m)),
    debug: () => {},
  };
  activeUpdater = autoUpdater;
  try {
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
  } catch (e) {
    console.error(`[enotdesk] не удалось задать фид обновлений: ${e.message}`);
    return;
  }
  autoUpdater.on('update-available', (info) => {
    const version = String(info?.version ?? '');
    if (isNewerVersion(app.getVersion(), version)) notify({ version, auto: autoUpdater.autoDownload });
  });
  autoUpdater.on('update-downloaded', async (info) => {
    const version = String(info?.version ?? '');
    console.log(`[enotdesk] обновление ${version} скачано`);
    bootLog.write('update', `обновление ${version} скачано`);
    // electron-updater ставит свой quit-хук сразу ПОСЛЕ возврата из этого
    // обработчика (BaseUpdater.executeDownload: emit 'update-downloaded' →
    // addQuitHandler) и регистрирует его только если флаг autoInstallOnAppQuit
    // равен true в ЭТОТ момент. На win/linux держим false нарочно: его путь
    // «тихая установка при любом выходе с кодом 0» не отличает согласие от
    // закрытого окна — окно, закрытое при открытом диалоге, это НЕ согласие
    // (ревью 10.10; ранее U-4, приёмка 09.10: флаг только после диалога делал
    // хук и подтверждение мёртвыми). Установка в продукте одна — will-quit
    // ниже по updateOnQuitVersion, который ставится лишь явным
    // «Обновить сейчас».
    // macOS — иначе: MacUpdater не имеет quit-хука и использует тот же флаг
    // как триггер Squirrel-фетча в момент emit (MacUpdater.js: «if
    // (this.autoInstallOnAppQuit) nativeUpdater.checkForUpdates()»); false
    // убивает весь mac-путь (ревью 10.10, P2-1). Цена: Squirrel.Mac, получив
    // фетч, применит обновление при следующем перезапуске независимо от
    // диалога — жёсткое согласие на darwin технически недостижимо, диалог
    // управляет нашей немедленной установкой (quitAndInstall). Осознанное
    // отступление, mac-фаза отложена (ВМ104).
    autoUpdater.autoInstallOnAppQuit = process.platform === 'darwin';
    let confirmed = false;
    if (installPolicy.askConfirm) {
      try {
        const r = await dialog.showMessageBox({
          type: 'info',
          message: t('update.installAsk', { version }),
          buttons: [t('update.installConfirm'), t('update.installLater')],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        confirmed = r.response === 0;
      } catch { /* диалог недоступен — остаёмся на уведомлении */ }
    }
    if (!confirmed) {
      autoUpdater.autoInstallOnAppQuit = false;
      bootLog.write('update', `обновление ${version}: подтверждения нет — только уведомление`);
      notify({ version, auto: false });
      return;
    }
    // Согласие получено: установку при закрытии приложения выполняет will-quit
    // по updateOnQuitVersion. Флаг true возвращаем на случай, если будущая
    // версия electron-updater зарегистрирует хук в другой момент — тогда она
    // увидит явное согласие, а не тишину.
    updateOnQuitVersion = version;
    autoUpdater.autoInstallOnAppQuit = true;
    if (gate.isOpen()) {
      // Идёт сеанс — не рвём его кнопкой обновления: применится при следующем
      // закрытии приложения (will-quit: updateOnQuitVersion → quitAndInstall).
      bootLog.write('update', `обновление ${version}: сеанс активен — применится при закрытии`);
      notify({ version, auto: true });
      return;
    }
    // «Обновить сейчас»: честный выход (before-quit снимет сеанс), в will-quit —
    // тихая установка с перезапуском приложения (см. will-quit ниже).
    bootLog.write('update', `обновление ${version}: выход для установки`);
    app.quit();
  });
  autoUpdater.on('error', (e) => {
    const msg = String(e?.message ?? e);
    console.log(`[enotdesk] проверка обновлений не удалась: ${msg}`);
    // У GUI stdout нет: ошибки updater'а (отказ elevate/UAC при тихой установке,
    // сеть, проверка подписи) иначе невидимы вовсе (находка 10.10)
    bootLog.write('update', `ошибка updater'а: ${msg}`);
  });
  // Первый чек — через 10 с: сетевой fetch и планировщик диффа уходят с
  // критического пути старта окна (волна 0.6.19; суточный интервал и семантика
  // SEC-010 не меняются; выход раньше таймера — чека просто не было).
  const firstUpdateCheck = setTimeout(() => {
    autoUpdater.checkForUpdates().catch((e) => console.log(`[enotdesk] проверка обновлений не удалась: ${e?.message ?? e}`));
  }, 10_000);
  if (firstUpdateCheck.unref) firstUpdateCheck.unref();
  setInterval(() => { autoUpdater.checkForUpdates().catch(() => { /* ошибки приходят в 'error' */ }); }, UPDATE_CHECK_MS);
}

// Headless updater агента (W-11): служба не открывает окно и не может спросить
// человека, поэтому скачивает обновление автоматически, а устанавливает его
// только в момент, когда текущего machine-сеанса нет. Для Windows NSIS
// `quitAndInstall` запускает тот же установщик с хуками остановки/лечения SCM;
// для Linux работает только настоящий AppImage, а не распакованное дерево.
function startAgentUpdater(agent) {
  if (SMOKE || !AGENT || !app.isPackaged) return () => {};
  const policy = agentUpdatePolicy({
    platform: process.platform,
    packaged: app.isPackaged,
    winInstalled: WIN_INSTALLED,
    winSigned: pkg.ENOT_WIN_SIGNED === true || pkg.ENOT_WIN_SIGNED === 'true',
    appImage: Boolean(process.env.APPIMAGE),
    macSelfUpdate: pkg.ENOT_MAC_SELF_UPDATE === true || pkg.ENOT_MAC_SELF_UPDATE === 'true',
  });
  if (!policy.enabled) {
    bootLog.write('update', `агент: фоновое обновление отключено (${policy.reason})`);
    return () => {};
  }
  const feedUrl = updateFeedUrl(UPDATE_REPO);
  let autoUpdater;
  try { autoUpdater = createRequire(import.meta.url)('electron-updater').autoUpdater; } catch { autoUpdater = null; }
  if (!autoUpdater) {
    bootLog.write('update', 'агент: electron-updater недоступен — обновление вручную');
    return () => {};
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.logger = {
    info: (m) => bootLog.write('update', String(m)),
    warn: (m) => bootLog.write('update', String(m)),
    error: (m) => bootLog.write('update', String(m)),
    debug: () => {},
  };
  try {
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
  } catch (e) {
    bootLog.write('update', `агент: не удалось задать фид (${e?.message ?? e})`);
    return () => {};
  }

  let downloaded = null;
  let installing = false;
  let idleTimer = null;
  // Маркер «идёт установка обновления» (Windows, ProgramData\EnotDesk\update-in-progress):
  // quitAndInstall гасит этот процесс и запускает установщик — пока маркер свеж,
  // SCM-родитель (win-service.mjs) не перезапускает ребёнка поверх установщика.
  // Снимается при ошибке установки (onError/синхронный throw) и на старте агента.
  const markerPath = updateMarkerPath();
  const markUpdateInProgress = (on, why) => {
    if (!markerPath) return; // не Windows — родитель перезапускает без окна
    try {
      if (on) {
        fs.mkdirSync(path.dirname(markerPath), { recursive: true });
        if (!isPlainFile(markerPath)) throw new Error('untrusted-marker');
        fs.writeFileSync(markerPath, `${pkg.version ?? ''}\n${new Date().toISOString()}\n`);
      } else {
        fs.rmSync(markerPath, { force: true });
      }
      bootLog.write('update', `агент: маркер установки ${on ? 'выставлен' : 'снят'} (${why})`);
    } catch (e) {
      bootLog.write('update', `агент: маркер установки не ${on ? 'выставлен' : 'снят'} (${e?.message ?? e})`);
    }
  };
  markUpdateInProgress(false, 'старт агента'); // мог остаться от прошлой установки
  const installWhenIdle = () => {
    if (!downloaded || installing) return;
    const state = agent?.status?.();
    if (state?.session) {
      bootLog.write('update', `агент: версия ${downloaded} скачана, установка ждёт завершения сеанса`);
      return;
    }
    installing = true;
    bootLog.write('update', `агент: версия ${downloaded} скачана, активных сеансов нет — запускаю установку`);
    try {
      markUpdateInProgress(true, `версия ${downloaded}`);
      autoUpdater.quitAndInstall(true, true);
    } catch (e) {
      installing = false;
      markUpdateInProgress(false, `quitAndInstall ошибка (${e?.message ?? e})`);
      bootLog.write('update', `агент: quitAndInstall ошибка (${e?.message ?? e})`);
    }
  };
  const onAvailable = (info) => {
    const version = String(info?.version ?? '');
    if (version) bootLog.write('update', `агент: доступна версия ${version}`);
  };
  const onDownloaded = (info) => {
    downloaded = String(info?.version ?? '');
    bootLog.write('update', `агент: обновление ${downloaded || '?'} скачано`);
    installWhenIdle();
    if (!idleTimer) idleTimer = setInterval(installWhenIdle, 15_000);
  };
  const onError = (e) => {
    bootLog.write('update', `агент: ошибка updater (${e?.message ?? e})`);
    if (installing) {
      // асинхронный сбой electron-updater при quitAndInstall уходит сюда — флаг
      // «идёт установка» не должен залипать навсегда
      installing = false;
      markUpdateInProgress(false, 'ошибка updater');
    }
  };
  autoUpdater.on('update-available', onAvailable);
  autoUpdater.on('update-downloaded', onDownloaded);
  autoUpdater.on('error', onError);
  const check = () => { autoUpdater.checkForUpdates().catch((e) => onError(e)); };
  const first = setTimeout(check, 10_000);
  if (first.unref) first.unref();
  const daily = setInterval(check, UPDATE_CHECK_MS);
  if (daily.unref) daily.unref();
  return () => {
    clearTimeout(first);
    clearInterval(daily);
    if (idleTimer) clearInterval(idleTimer);
    autoUpdater.removeListener?.('update-available', onAvailable);
    autoUpdater.removeListener?.('update-downloaded', onDownloaded);
    autoUpdater.removeListener?.('error', onError);
  };
}

function stopSignal() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectStartedAt = 0;
  reconnectGraceMs = null;
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (powerBlockerId !== null) { try { powerSaveBlocker.stop(powerBlockerId); } catch { /* уже снят */ } powerBlockerId = null; }
  if (signal) { signal.close(); signal = null; }
  gate.close();
  if (gate.needInputReset()) nativeInput.end();
  signalRole = null;
  selectedSource = null; // разрешение 'media' привязано к источнику: сеанс кончился — гейт закрыт
  listedSources = new Map();
  try { configureDisplayMediaHandler(false); } catch { /* до ready или без defaultSession */ }
  nativeInput.resetAdapter(); // koffi мог быть заблокирован SAC в прошлом сеансе — пробуем снова
  inputArbiter.reset(); // операторы сеанса ушли вместе с ним (W-C4)
}

// Сеанс помощи закончился для этого окна — решением сервера или оператора,
// обрывом, таймаутом, кнопкой «Завершить»: запрет сна живёт ровно с сеансом
// (иначе Windows не засыпает, пока клиент открыт, — ревью 20.12). Сам stopSignal()
// остаётся чистым: им же перезапускают сигналинг внутри того же сеанса
// (startSignal), и там запрет сна снимать нельзя.
function finishSignal() {
  const wasHost = signalRole === 'host' || gate.isOpen();
  stopClipWatcher();
  destroyAnnotateOverlay();
  destroySessionHud();
  hostFm.setAllowed(false);
  annotateLimiter.reset();
  hostStreamPaused = false;
  captureWithAudio = false;
  keepAwake.release();
  stopSignal();
  // 0C-2: ротируем одноразовый helpPassword после завершения host-сеанса
  if (wasHost) {
    rotateHelpPassword();
    lastHostToken = null;
  }
}

// Heartbeat хоста раз в 5 с. Заодно — проверка жизни соединения (ping/pong, см.
// signal.mjs): «тихо мёртвый» сокет раньше не давал close-события минутами, и ворота
// ввода оставались открытыми после того, как сервер уже завершил сеанс по грейсу.
function startHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    if (!signal) return;
    if (!signal.alive()) {
      bootLog.write('main', 'сигналинг не отвечает на ping — соединение мертво, разрываем');
      signal.terminate();
      return;
    }
    signal.heartbeat();
  }, 5000);
}

// Грейс-переподключение сигналинга (ADR 0013, живой сеанс 28.09 / W-A9): физический
// обрыв сети не даёт ни серверу close-события, ни клиенту — сокет «тихо мёртв».
// Вместо мгновенного локального конца утверждённого сеанса участник рвётся теми же
// токенами в течение грейс-окна; сервер отвечает replay'ем approved. Окно берётся
// из graceMs в ready-сообщении сервера (ENOT_GRACE_MS, по умолчанию 30 с); 0 =
// fail-closed на сервере — клиент не переподключается вовсе. При неудаче —
// честный локальный конец.
function scheduleSignalReconnect(auth, role) {
  // Окно ретраев длиннее серверного грейса (живой ретест 28.09, Wi-Fi-цикл):
  // сервер обнаруживает «тихую смерть» хоста ~20-30 с (лизинг + ping) и держит
  // грейс ещё graceMs — итого до ~graceMs*2. Клиент с окном ровно graceMs сдавался,
  // пока сервер ещё принимал бы возврат. Настоящий конец — не по таймеру, а по
  // факту: close 4003 от сервера означает «сеанса нет» → честный конец сразу.
  // graceMs=0 (ENOT_GRACE_MS=0) — серверный fail-closed: не ретраимся вовсе.
  const windowMs = reconnectGraceMs == null
    ? 30_000
    : (reconnectGraceMs > 0 ? reconnectGraceMs * 2 + 10_000 : 0);
  if (!windowMs || windowMs <= 0) {
    // сервер настроен fail-closed (ENOT_GRACE_MS=0) — грейса нет и не будет
    sendToRenderer('enot:signal', { type: 'ended', reason: 'signal-lost' });
    finishSignal();
    api.clearSessionTokens();
    return;
  }
  if (!reconnectStartedAt) reconnectStartedAt = Date.now();
  if (Date.now() - reconnectStartedAt > windowMs) {
    reconnectStartedAt = 0;
    sendToRenderer('enot:signal', { type: 'ended', reason: 'signal-lost' });
    finishSignal();
    api.clearSessionTokens();
    return;
  }
  if (reconnectTimer) return;
  const delay = Math.min(1000 * 2 ** Math.floor((Date.now() - reconnectStartedAt) / 2000), 5000);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (!signalRole) return; // stopSignal отменил переподключение
    try {
      signal = createSignalClient({ url: new URL('/signal', settings.serverUrl).toString().replace(/^http/, 'ws') });
      wireSignal(signal, auth, role);
      const ready = await signal.open(auth);
      // ready уже дошёл до ворот через wireSignal (emit синхронно до продолжения
      // await): повторная подача здесь выполнялась ПОСЛЕ replay-батча ready+approved
      // и сбрасывала approved утверждённого сеанса (гонка ready+approved).
      reconnectGraceMs = typeof ready.graceMs === 'number' ? ready.graceMs : reconnectGraceMs;
      reconnectStartedAt = 0;
      if (role === 'host') {
        startHeartbeat();
        if (powerBlockerId === null) powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      }
    } catch (e) {
      if (e?.closeCode === 4003) {
        // сервер честно ответил «сеанса нет» — ретраиться бессмысленно
        reconnectStartedAt = 0;
        sendToRenderer('enot:signal', { type: 'ended', reason: 'signal-lost' });
        finishSignal();
        api.clearSessionTokens();
        return;
      }
      scheduleSignalReconnect(auth, role);
    }
  }, delay);
}

function wireSignal(client, auth, role) {
  client.onMessage((msg) => {
    gate.onSignal(msg);
    if (gate.needInputReset()) nativeInput.end();
    if (msg.type === 'approved') {
      lastInputAt = Date.now();
      idleWarned = false;
    }
    if (msg.type === 'claim' && msg.claimId) {
      if (msg.autoApproved === true) {
        // Прямой вход по ID + одноразовому паролю (ADR 0042): информируем владельца ПК
        // системным уведомлением (в окне одновременно открывается экран «Подключён»).
        try {
          if (!SMOKE && Notification.isSupported()) {
            const op = msg.operator ?? {};
            const who = op.guest === true
              ? (op.callerName || (op.name && op.name !== 'Guest' ? op.name : t(msg.mode === 'password' ? 'guest.passwordHelper' : 'guest.name')))
              : (op.name || t('client.noOperator'));
            new Notification({
              title: t('client.autoConnectedNotifTitle'),
              body: t('client.autoConnectedNotifBody', { name: who }),
            }).show();
          }
        } catch { /* ОС без поддержки уведомлений — не критично */ }
      } else if (TEST_AUTO_CONSENT) {
        // Тестовая сборка (ENOT_AUTO_CONSENT): claim подтверждается автоматически —
        // живая приёмка без человека у клиента. Прод-сборки флаг не содержат.
        api.request('session.decision', { sessionId: auth.sessionId, claimId: msg.claimId, allow: true })
          .catch(() => { /* ретрай придёт реплеем approved при переподключении */ });
      }
    }
    if (msg.type === 'ended' || msg.type === 'socket-closed') {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      // Сокетный обрыв при живом утверждённом сеансе — грейс-переподключение.
      // Обе роли: у оператора гейт по построению закрыт (protocol.mjs открывает
      // его только host'у), поэтому критерий — сама роль, а не gate.isOpen()
      // (ревью 28.09: иначе оператор не переподключался никогда).
      // 'ended' (решение сервера) и обрывы до согласия — как раньше, fail closed.
      if (msg.type === 'socket-closed' && (role === 'host' ? gate.isOpen() : gate.approvedOnce())) {
        // Ввод глохнет вместе с транспортом — ворота закрыты до реплея approved.
        gate.close();
        if (gate.needInputReset()) nativeInput.end();
        // rtc-reset — ТОЛЬКО host-роли: его pc пересобирается с новым offer'ом
        // (реплей approved). У оператора pc независим от сигналинга (P2P/TURN) —
        // закрыть его нечем восстановить: хост не пере-офферит из-за возврата
        // оператора, сеанс умер бы целиком (ревью v0.4.3, high).
        if (role === 'host') sendToRenderer('enot:signal', { type: 'rtc-reset' });
        scheduleSignalReconnect(auth, role);
        return;
      }
      // Разрыв сигналинга завершает сеанс локально, fail closed (R15.2/R16)
      sendToRenderer('enot:signal', { type: 'ended', reason: msg.type === 'ended' ? msg.reason : 'signal-lost' });
      finishSignal();
      api.clearSessionTokens();
      return;
    }
    sendToRenderer('enot:signal', msg);
  });
}

function startSignal(params) {
  const { role, sessionId } = params;
  if (signal && signalRole && signalRole !== role) {
    throw new Error('В этом окне уже идёт сеанс помощи. Одно окно EnotDesk работает только в одной роли — завершите текущий сеанс или используйте второе устройство.');
  }
  stopSignal();
  signalRole = role;
  lastInputAt = Date.now();
  if (role === 'host') nativeInput.load(); // подготовка нативного ввода к реальному сеансу
  signal = createSignalClient({ url: new URL('/signal', settings.serverUrl).toString().replace(/^http/, 'ws') });
  const auth = { role, sessionId, hostToken: api.hostToken };
  wireSignal(signal, auth, role);
  return signal.open(auth).then((ready) => {
    // ready уже дошёл до ворот через wireSignal (emit синхронно до .then):
    // повторная подача здесь сбрасывала бы approved (гонка ready+approved).
    reconnectGraceMs = typeof ready.graceMs === 'number' ? ready.graceMs : null;
    if (role === 'host') {
      startHeartbeat();
      // Активный сеанс помощи: не даём ОС/Электрону усыплять приложение и душить
      // таймеры/рендер (класс зависаний из находки №9 — окно перестаёт отвечать
      // и рисовать, heartbeat'ы встают).
      if (powerBlockerId === null) powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
    return ready;
  }).catch((e) => {
    // неудачное открытие WS не должно зажимать роль: иначе окно навсегда
    // отвечает «уже идёт сеанс» при смене роли (ревью GLM-5.3 v0.3.0)
    finishSignal();
    throw e;
  });
}

// Захват: main валидирует выбранный источник и хранит границы дисплея (R01.2/R19i)
// Wayland: список уже выбран человеком в окне GNOME — selectSource берёт источник
// отсюда, иначе окно открывалось второй раз (стенд 24.10, «Сменить экран»)
let listedSources = new Map();
async function listSources() {
  const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
  listedSources = new Map(isWaylandSession() ? sources.map((s) => [s.id, s]) : []);
  const displays = screen.getAllDisplays();
  const primaryId = displays.length ? String(screen.getPrimaryDisplay().id) : '';
  return sources.map((s) => {
    const d = displays.find((item) => String(item.id) === String(s.display_id));
    return {
      id: s.id,
      name: s.name,
      displayId: String(s.display_id ?? ''),
      ...(d ? {
        width: Math.round(d.size.width * (d.scaleFactor || 1)),
        height: Math.round(d.size.height * (d.scaleFactor || 1)),
        primary: String(d.id) === primaryId,
      } : {}),
    };
  });
}

// Масштаб координат ИНЪЕКЦИИ: SendInput (Windows) и XTest (X11) работают в
// физических пикселях, CGEvent (macOS) — в глобальных ЛОГИЧЕСКИХ поинтах:
// на Retina умножение на scaleFactor уводило инъекцию с 2× смещением
// (ревью v0.4.4, подтверждено замером CGDisplayBounds)
const coordScale = (display) => (process.platform === 'darwin' ? 1 : display.scaleFactor);

// Настройка display-media хендлера с безопасной обёрткой (ADR 0041):
// - всегда переиспользуем уже выбранный DesktopCapturerSource (без двойного getSources);
// - все ветки защищены от reject — callback вызывается гарантированно;
// - резервный macOS system picker включается только по явному запросу пользователя.
let captureWithAudio = false;

function configureDisplayMediaHandler(useSystemPicker = false) {
  const picker = Boolean(useSystemPicker && process.platform === 'darwin');
  session.defaultSession.setDisplayMediaRequestHandler((_opts, callback) => {
    resolveDisplayMediaRequest({
      selectedSource,
      withAudio: captureWithAudio,
      platform: process.platform,
      getSources: () => desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }),
    }).then((res) => {
      if (!res.video) selectedSource = null;
      callback(res);
    }).catch(() => {
      selectedSource = null;
      callback({});
    });
  }, { useSystemPicker: picker });
}

async function selectSource(id) {
  configureDisplayMediaHandler(false);
  const listed = listedSources.get(id);
  const sources = listed ? [listed] : await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
  const src = sources.find((s) => s.id === id);
  if (!src) return { ok: false, code: 'source-unavailable' };
  const displays = screen.getAllDisplays();
  if (!displays.length) return { ok: false, code: 'no-displays' };
  const display = displays.find((d) => String(d.id) === String(src.display_id)) ?? displays[0];
  // origin: смещение дисплея на виртуальном столе (не-основной монитор) — без него
  // инъекция уезжает в основной монитор (ревью GLM-5.3 v0.3.0)
  const k = coordScale(display);
  let bounds = {
    width: Math.round(display.size.width * k),
    height: Math.round(display.size.height * k),
    originX: Math.round(display.bounds.x * k),
    originY: Math.round(display.bounds.y * k),
  };
  const displayBoundsDip = {
    x: Math.round(display.bounds.x),
    y: Math.round(display.bounds.y),
    width: Math.round(display.bounds.width),
    height: Math.round(display.bounds.height),
  };
  // Окно-источник (дефект №5, живой сеанс 28.09): оператор видит окно, а координаты
  // ввода маппились на весь дисплей — клики уезжали мимо. Берём прямоугольник окна
  // по HWND из id ('window:HWND:…'); не удалось — честный откат на границы дисплея.
  if (String(src.id).startsWith('window:')) {
    const hwnd = Number(String(src.id).split(':')[1]);
    if (Number.isFinite(hwnd) && hwnd > 0) {
      const wr = nativeInput.windowRect(hwnd);
      if (wr) bounds = { width: wr.w, height: wr.h, originX: wr.x, originY: wr.y };
      selectedSource = { id: src.id, displayId: String(src.display_id ?? ''), name: src.name, bounds, displayBoundsDip, hwnd, source: src, useSystemPicker: false };
      syncAnnotateOverlayBounds();
      return { ok: true, name: src.name };
    }
  }
  selectedSource = { id: src.id, displayId: String(src.display_id ?? ''), name: src.name, bounds, displayBoundsDip, hwnd: null, source: src, useSystemPicker: false };
  syncAnnotateOverlayBounds();
  return { ok: true, name: src.name };
}

// One-click UX: согласие клиента = сразу весь основной экран, без выбора источника.
// На macOS при пустом списке источников возвращает честный код 'screen-permission-denied'
// и поддерживает резервный режим системного окна macOS (useSystemPicker: true).
async function selectPrimaryScreen(opts = {}) {
  const useSystemPicker = opts?.useSystemPicker === true;
  const displays = screen.getAllDisplays();
  const primary = displays.length ? screen.getPrimaryDisplay() : null;
  const res = await resolvePrimaryScreen({
    platform: process.platform,
    displays,
    primaryDisplay: primary,
    useSystemPicker,
    getSources: () => desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
    getScreenAccessStatus: () => {
      try { return systemPreferences.getMediaAccessStatus('screen'); } catch { return 'unknown'; }
    },
  });
  if (!res.ok) {
    configureDisplayMediaHandler(false);
    return res;
  }
  const matchedDisplay = displays.find((d) => String(d.id) === String(res.displayId)) ?? primary ?? displays[0];
  const displayBoundsDip = matchedDisplay ? {
    x: Math.round(matchedDisplay.bounds.x),
    y: Math.round(matchedDisplay.bounds.y),
    width: Math.round(matchedDisplay.bounds.width),
    height: Math.round(matchedDisplay.bounds.height),
  } : null;
  selectedSource = {
    id: res.id,
    displayId: res.displayId,
    name: res.name,
    bounds: res.bounds,
    displayBoundsDip,
    hwnd: null,
    source: res.source,
    useSystemPicker: res.useSystemPicker,
  };
  configureDisplayMediaHandler(res.useSystemPicker);
  syncAnnotateOverlayBounds();
  return { ok: true, id: res.id, name: res.name, useSystemPicker: res.useSystemPicker };
}

function permissionsReport() {
  const wayland = isWaylandSession();
  const report = {
    platform: process.platform,
    wayland,
    displaysCount: screen.getAllDisplays().length,
    nativeInput: nativeInput.status(),
    inputKeys: [...INPUT_KEYS], // единый источник истины: рендерер не дублирует allowlist
    screenCapture: 'unknown',
    accessibility: null,
  };
  if (process.platform === 'darwin') {
    try {
      report.screenCapture = systemPreferences.getMediaAccessStatus('screen');
    } catch {
      report.screenCapture = 'unknown';
    }
    try {
      report.accessibility = systemPreferences.isTrustedAccessibilityClient(false);
    } catch {
      report.accessibility = null;
    }
  }
  if (wayland) {
    report.controlNote = t('client.waylandInputNote');
  }
  return report;
}

// ---------------------------------------------------------------------------
// Чат-виджет клиента (спека владельца 02.10): маленькое окно в углу; появляется
// при сообщении оператора, пользователь может свернуть; свёрнутому — уведомление
// ОС (троттл). Транспорт чата живёт в главном рендерере (DC), виджет — only UI:
// сообщения заходят сюда и разворачиваются в рендерер/виджет.
// ---------------------------------------------------------------------------
let chatWidgetWin = null;
let chatWidgetState = { visible: false, collapsed: false, unread: 0 };
let chatWidgetLastNotify = 0;
// loadFile асинхронен: сообщения оператора, пришедшие до did-finish-load,
// очередь дольёт после загрузки — иначе первое сообщение терялось безвозвратно
// (тот же класс гонки, что flushPendingJoin у главного окна; ревью GLM-5.3).
let chatWidgetLoaded = false;
const chatWidgetQueue = [];

function positionChatWidget(w) {
  try {
    const parent = win && !win.isDestroyed() ? win.getBounds() : screen.getPrimaryDisplay().workArea;
    w.setPosition(parent.x + parent.width - w.getBounds().width - 12, parent.y + parent.height - w.getBounds().height - 12);
  } catch { /* экран мог пропасть — позиция останется дефолтной */ }
}

function createChatWidget() {
  if (chatWidgetWin && !chatWidgetWin.isDestroyed()) return chatWidgetWin;
  chatWidgetWin = new BrowserWindow({
    width: 320, height: 420, minWidth: 260, minHeight: 120,
    parent: win && !win.isDestroyed() ? win : undefined,
    show: false, frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true,
    title: 'EnotDesk — чат',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'renderer', 'chat-widget-preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false, spellcheck: false,
    },
  });
  positionChatWidget(chatWidgetWin);
  // Харденинг чат-виджета (ACCEPTANCE P3): запрет навигации и всплывающих окон,
  // автоуборка при краше рендерера без утечки зомби-окна.
  chatWidgetWin.webContents.on('will-navigate', (ev) => ev.preventDefault());
  chatWidgetWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  chatWidgetWin.webContents.on('render-process-gone', (_ev, details) => {
    bootLog.write('chat-widget', `render-process-gone ${JSON.stringify(details)}`);
    destroyChatWidget();
  });
  chatWidgetWin.on('closed', () => { chatWidgetWin = null; chatWidgetLoaded = false; });
  chatWidgetWin.webContents.once('did-finish-load', () => {
    chatWidgetLoaded = true;
    const queued = chatWidgetQueue.splice(0);
    for (const m of queued) chatWidgetWin?.webContents.send('enot:chat-widget-msg', m);
    chatWidgetPushState();
  });
  chatWidgetWin.loadFile(path.join(import.meta.dirname, 'renderer', 'chat-widget.html'));
  return chatWidgetWin;
}

function destroyChatWidget() {
  if (chatWidgetWin && !chatWidgetWin.isDestroyed()) chatWidgetWin.destroy();
  chatWidgetWin = null;
  chatWidgetLoaded = false;
  chatWidgetQueue.length = 0;
  chatWidgetState = { visible: false, collapsed: false, unread: 0 };
}

// ---------------------------------------------------------------------------
// Host Mini-HUD (Волна 2): компактная плавающая пилюля 360×48 (сворачивается
// в 48×48) в верхней части экрана во время активного сеанса. Строгий харденинг:
// sandbox: true, contextIsolation: true, nodeIntegration: false, CSP без inline,
// will-navigate & setWindowOpenHandler deny, автоуборка в finishSignal/quit.
// ---------------------------------------------------------------------------
let sessionHudWin = null;
let sessionHudLoaded = false;
let sessionHudLastState = null;

function positionSessionHud(w, width = 360) {
  try {
    const wa = screen.getPrimaryDisplay().workArea;
    const x = Math.round(wa.x + (wa.width - width) / 2);
    const y = Math.round(wa.y + 12);
    w.setBounds({ x, y, width, height: 48 });
  } catch { /* дефолтная позиция */ }
}

function createSessionHud() {
  if (SMOKE || AGENT) return null;
  if (sessionHudWin && !sessionHudWin.isDestroyed()) return sessionHudWin;
  sessionHudWin = new BrowserWindow({
    width: 360, height: 48,
    show: false, frame: false, resizable: false, movable: true,
    alwaysOnTop: true, skipTaskbar: true, focusable: true,
    title: 'EnotDesk HUD',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'renderer', 'session-hud-preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false, spellcheck: false,
    },
  });
  positionSessionHud(sessionHudWin, 360);
  sessionHudWin.webContents.on('will-navigate', (ev) => ev.preventDefault());
  sessionHudWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  sessionHudWin.webContents.on('render-process-gone', (_ev, details) => {
    bootLog.write('session-hud', `render-process-gone ${JSON.stringify(details)}`);
    destroySessionHud();
  });
  sessionHudWin.on('closed', () => { sessionHudWin = null; sessionHudLoaded = false; });
  sessionHudWin.webContents.once('did-finish-load', () => {
    sessionHudLoaded = true;
    if (sessionHudLastState && sessionHudWin && !sessionHudWin.isDestroyed()) {
      sessionHudWin.webContents.send('enot:hud-state', sessionHudLastState);
      sessionHudWin.showInactive();
    }
  });
  sessionHudWin.loadFile(path.join(import.meta.dirname, 'renderer', 'session-hud.html')).catch(() => destroySessionHud());
  return sessionHudWin;
}

function updateSessionHud(payload = {}) {
  if (SMOKE || AGENT || !gate.isOpen() || signalRole !== 'host') return;
  const st = {
    theme: effectiveTheme(),
    operator: typeof payload.operator === 'string' ? payload.operator.slice(0, 80) : '—',
    startedAt: Number.isFinite(payload.startedAt) ? payload.startedAt : Date.now(),
    paused: payload.paused === true,
    audioLive: payload.audioLive === true,
    labels: {
      pause: t(payload.paused ? 'client.showScreen' : 'client.hideScreen'),
      audio: t(payload.audioLive ? 'hud.muteAudio' : 'hud.unmuteAudio'),
      chat: t('hud.chat'),
      end: t('client.endSession'),
      collapse: t('hud.collapse'),
      expand: t('hud.expand'),
    },
  };
  sessionHudLastState = st;
  const w = createSessionHud();
  if (w && sessionHudLoaded && !w.isDestroyed()) {
    w.webContents.send('enot:hud-state', st);
    if (!w.isVisible()) w.showInactive();
  }
}

function destroySessionHud() {
  if (sessionHudWin && !sessionHudWin.isDestroyed()) {
    try { sessionHudWin.destroy(); } catch { /* уже закрыто */ }
  }
  sessionHudWin = null;
  sessionHudLoaded = false;
  sessionHudLastState = null;
}

// ---------------------------------------------------------------------------
// Прозрачный click-through оверлей указки и рисования поверх экрана (ADR 0044)
// Работает даже в режиме «Только смотреть», на Wayland и без Accessibility macOS:
// ничего не инжектит в ОС, живёт строго внутри gate.isOpen() и гасится при паузе.
// ---------------------------------------------------------------------------
const annotateLimiter = createAnnotateRateLimiter();
let annotateOverlayWin = null;
let annotateOverlayLoaded = false;
const annotateOverlayQueue = [];
let annotateSeq = 0;
let hostStreamPaused = false;
let displaysDebounce = null;

function clearDisplaysDebounce() {
  if (displaysDebounce) {
    clearTimeout(displaysDebounce);
    displaysDebounce = null;
  }
}

function activeDisplayDipBounds() {
  if (selectedSource?.displayBoundsDip?.width > 0 && selectedSource?.displayBoundsDip?.height > 0) {
    return selectedSource.displayBoundsDip;
  }
  try {
    const primary = screen.getPrimaryDisplay();
    if (primary?.bounds) {
      return {
        x: Math.round(primary.bounds.x),
        y: Math.round(primary.bounds.y),
        width: Math.round(primary.bounds.width),
        height: Math.round(primary.bounds.height),
      };
    }
  } catch { /* экран недоступен */ }
  return null;
}

let lastOverlayBoundsDip = null;

function syncAnnotateOverlayBounds() {
  if (!annotateOverlayWin || annotateOverlayWin.isDestroyed()) return;
  const b = activeDisplayDipBounds();
  if (!b) return;
  // 0C-4: пропускаем лишний setBounds если геометрия дисплея не менялась
  if (
    lastOverlayBoundsDip
    && lastOverlayBoundsDip.x === b.x
    && lastOverlayBoundsDip.y === b.y
    && lastOverlayBoundsDip.width === b.width
    && lastOverlayBoundsDip.height === b.height
  ) return;
  lastOverlayBoundsDip = b;
  try { annotateOverlayWin.setBounds(b, false); } catch { /* окно закрывается */ }
}

function createAnnotateOverlay() {
  if (annotateOverlayWin && !annotateOverlayWin.isDestroyed()) return annotateOverlayWin;
  const b = activeDisplayDipBounds();
  if (!b) return null;
  annotateOverlayLoaded = false;
  annotateOverlayWin = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, 'renderer', 'annotate-overlay-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  annotateOverlayWin.setIgnoreMouseEvents(true, { forward: false });
  try { annotateOverlayWin.setAlwaysOnTop(true, 'screen-saver'); } catch { /* платформа */ }
  if (process.platform === 'darwin') {
    try { annotateOverlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* best-effort */ }
  }
  annotateOverlayWin.webContents.on('will-navigate', (ev) => ev.preventDefault());
  annotateOverlayWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  annotateOverlayWin.webContents.on('render-process-gone', (_ev, details) => {
    bootLog.write('annotate-overlay', `render-process-gone ${JSON.stringify(details)}`);
    destroyAnnotateOverlay();
  });
  annotateOverlayWin.on('closed', () => {
    annotateOverlayWin = null;
    annotateOverlayLoaded = false;
    lastOverlayBoundsDip = null;
    annotateOverlayQueue.length = 0;
  });
  annotateOverlayWin.webContents.once('did-finish-load', () => {
    annotateOverlayLoaded = true;
    const queued = annotateOverlayQueue.splice(0);
    for (const item of queued) {
      if (annotateOverlayWin && !annotateOverlayWin.isDestroyed()) {
        annotateOverlayWin.webContents.send('enot:annotate-event', item);
      }
    }
  });
  annotateOverlayWin.loadFile(path.join(import.meta.dirname, 'renderer', 'annotate-overlay.html'));
  return annotateOverlayWin;
}

function clearAnnotateOverlay() {
  annotateSeq += 1;
  annotateOverlayQueue.length = 0;
  if (!annotateOverlayWin || annotateOverlayWin.isDestroyed()) return;
  try {
    if (annotateOverlayLoaded) annotateOverlayWin.webContents.send('enot:annotate-clear');
    annotateOverlayWin.hide();
  } catch { /* окно закрывается */ }
}

function destroyAnnotateOverlay() {
  annotateOverlayQueue.length = 0;
  if (annotateOverlayWin && !annotateOverlayWin.isDestroyed()) {
    try { annotateOverlayWin.destroy(); } catch { /* уже закрыто */ }
  }
  annotateOverlayWin = null;
  annotateOverlayLoaded = false;
  lastOverlayBoundsDip = null;
}

// ---------------------------------------------------------------------------
// Наблюдатель OS-буфера обмена хоста (ADR 0044): активен ТОЛЬКО во время
// утверждённого сеанса хоста (gate.isOpen()) и при включённой галочке в UI.
// Защищён от эхо-петли через createClipEchoGuard.
// ---------------------------------------------------------------------------
const clipEchoGuard = createClipEchoGuard();
let clipWatchTimer = null;
let clipWatchEnabled = false;

function stopClipWatcher() {
  clipWatchEnabled = false;
  if (clipWatchTimer) {
    clearInterval(clipWatchTimer);
    clipWatchTimer = null;
  }
  clipEchoGuard.reset();
}

function startClipWatcher() {
  if (clipWatchTimer || hostStreamPaused) return;
  try { clipEchoGuard.seed(clipboard.readText()); } catch { /* буфер недоступен */ }
  clipWatchTimer = setInterval(() => {
    if (!clipWatchEnabled || !gate.isOpen() || signalRole !== 'host' || hostStreamPaused) return;
    let current;
    try { current = clipboard.readText(); } catch { return; }
    if (clipEchoGuard.shouldEmit(current)) {
      sendToRenderer('enot:clip-changed', current);
    }
  }, 1000);
  if (clipWatchTimer.unref) clipWatchTimer.unref();
}

// ---------------------------------------------------------------------------
// Самодиагностика подключения (ADR 0044): проверка /health, WS /signal,
// статуса TURN/RTC, прав ОС и безопасный хвост enotdesk-boot.log (все секреты
// вырезаются в diagnostics.mjs).
// ---------------------------------------------------------------------------
function probeWsSignal(baseUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let wsUrl;
    try {
      wsUrl = new URL('/signal', baseUrl).toString().replace(/^http/, 'ws');
    } catch (err) {
      resolve({ ok: false, latencyMs: 0, detail: err?.message ?? 'bad-url' });
      return;
    }
    const started = performance.now();
    let settled = false;
    let ws = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.terminate?.(); } catch { /* уже закрыт */ }
      resolve({ ...result, latencyMs: Math.round(performance.now() - started) });
    };
    const timer = setTimeout(() => done({ ok: false, detail: 'timeout' }), timeoutMs);
    try {
      ws = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs });
      ws.once('open', () => {
        try { ws.close(1000, 'diag'); } catch { /* ok */ }
        done({ ok: true, detail: 'upgrade 101' });
      });
      ws.once('error', (err) => done({ ok: false, detail: String(err?.message ?? err) }));
      ws.once('unexpected-response', (_req, res) => done({ ok: false, detail: `HTTP ${res?.statusCode ?? '?'}` }));
    } catch (err) {
      done({ ok: false, detail: String(err?.message ?? err) });
    }
  });
}

async function runDiagnosticsSnapshot() {
  const generatedAt = new Date().toISOString();
  const version = app.isPackaged ? app.getVersion() : (pkg.version ?? '?');
  const checks = [];

  // 1. HTTP(S) /api/v1/health
  const hStart = performance.now();
  let healthOk = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(new URL('/api/v1/health', settings.serverUrl), { signal: ctrl.signal, redirect: 'error' });
      const latencyMs = Math.round(performance.now() - hStart);
      const body = await res.json().catch(() => null);
      if (res.ok && body?.ok) {
        healthOk = true;
        const extras = [`v${body.version ?? '?'}`];
        if (typeof body.guestHelp === 'boolean') extras.push(`guestHelp=${body.guestHelp}`);
        if (body.minClientVersion) extras.push(`minClient=${body.minClientVersion}`);
        checks.push({ id: 'health', label: t('diag.checkHealth'), status: 'ok', latencyMs, detail: extras.join(', ') });
      } else {
        checks.push({ id: 'health', label: t('diag.checkHealth'), status: 'fail', latencyMs, detail: `HTTP ${res.status}` });
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    checks.push({ id: 'health', label: t('diag.checkHealth'), status: 'fail', latencyMs: Math.round(performance.now() - hStart), detail: String(err?.message ?? err) });
  }

  // 2. WebSocket /signal
  const wsRes = await probeWsSignal(settings.serverUrl, 4000);
  checks.push({
    id: 'ws',
    label: t('diag.checkSignal'),
    status: wsRes.ok ? 'ok' : 'fail',
    latencyMs: wsRes.latencyMs,
    detail: wsRes.detail,
  });

  // 3. ICE / TURN (0C-8: hostToken передаётся только при активном approved-сеансе gate.isOpen())
  const diagUrls = operatorWindowUrls(settings.serverUrl);
  const rtcToken = (desktopAuth?.token && diagUrls && desktopAuth.origin === diagUrls.origin)
    ? desktopAuth.token
    : ((gate.isOpen() && api.hostToken) ? api.hostToken : null);
  if (rtcToken && healthOk) {
    const rStart = performance.now();
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        const res = await fetch(new URL('/api/v1/rtc-config', settings.serverUrl), {
          headers: { authorization: `Bearer ${rtcToken}` },
          signal: ctrl.signal,
          redirect: 'error',
        });
        const latencyMs = Math.round(performance.now() - rStart);
        const body = await res.json().catch(() => null);
        if (res.ok && Array.isArray(body?.iceServers)) {
          let stun = 0;
          let turn = 0;
          for (const srv of body.iceServers) {
            const urls = Array.isArray(srv?.urls) ? srv.urls : [srv?.urls];
            for (const u of urls) {
              if (typeof u !== 'string') continue;
              if (u.startsWith('turn:') || u.startsWith('turns:')) turn += 1;
              else if (u.startsWith('stun:')) stun += 1;
            }
          }
          checks.push({
            id: 'rtc',
            label: t('diag.checkRtc'),
            status: turn > 0 ? 'ok' : 'warn',
            latencyMs,
            detail: `STUN=${stun}, TURN=${turn}, policy=${body.iceTransportPolicy ?? 'all'}`,
          });
        } else {
          checks.push({ id: 'rtc', label: t('diag.checkRtc'), status: 'warn', latencyMs, detail: `HTTP ${res.status}` });
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      checks.push({ id: 'rtc', label: t('diag.checkRtc'), status: 'warn', latencyMs: Math.round(performance.now() - rStart), detail: String(err?.message ?? err) });
    }
  } else {
    checks.push({ id: 'rtc', label: t('diag.checkRtc'), status: 'info', detail: t('diag.rtcNeedsSession') });
  }

  // 4. Права ОС и нативный ввод
  const perms = permissionsReport();
  const permIssues = [];
  if (perms.platform === 'darwin' && perms.screenCapture !== 'granted') permIssues.push(`screen=${perms.screenCapture}`);
  if (perms.platform === 'darwin' && perms.accessibility !== true) permIssues.push('accessibility=off');
  if (perms.wayland) permIssues.push('wayland');
  if (perms.nativeInput?.checked && !perms.nativeInput.available) permIssues.push(`input=${perms.nativeInput.reason ?? 'unavailable'}`);
  checks.push({
    id: 'perms',
    label: t('diag.checkPerms'),
    status: permIssues.length ? 'warn' : 'ok',
    detail: permIssues.length ? permIssues.join(', ') : `${perms.platform} OK`,
  });

  let bootLogTail = '';
  try {
    if (bootLog.logFile) {
      bootLogTail = tailLogLines(await fs.promises.readFile(bootLog.logFile, 'utf8'));
    }
  } catch { /* недоступен — оставим пустым */ }

  const snapshot = {
    generatedAt,
    version,
    electron: process.versions.electron,
    node: process.versions.node,
    locale: settings.locale,
    theme: settings.theme,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    displaysCount: perms.displaysCount,
    serverUrl: settings.serverUrl,
    allowInsecureHttp: settings.allowInsecureHttp,
    checks,
    permissions: perms,
    bootLogTail,
  };
  const reportText = formatDiagnosticsReport(snapshot, settings.locale);
  return { ok: true, generatedAt, checks, reportText };
}

function chatWidgetPushState() {
  if (chatWidgetWin && !chatWidgetWin.isDestroyed() && chatWidgetLoaded) {
    chatWidgetWin.webContents.send('enot:chat-widget-state', chatWidgetState);
  }
}

function pushChatWidgetMsg(payload) {
  if (chatWidgetWin && !chatWidgetWin.isDestroyed() && chatWidgetLoaded) {
    chatWidgetWin.webContents.send('enot:chat-widget-msg', payload);
  } else {
    chatWidgetQueue.push(payload);
  }
}

function chatWidgetIncoming(text) {
  if (!api.hostSessionId) return; // виджет сессионный: вне сеанса транспорта нет
  chatWidgetState = chatWidgetOnIncoming(chatWidgetState);
  const w = createChatWidget();
  if (!w.isVisible()) w.showInactive();
  positionChatWidget(w);
  pushChatWidgetMsg({ who: 'operator', text: String(text).slice(0, 2000) });
  chatWidgetPushState();
  // Троттл из lib (юнит-тесты гоняют именно её): уведомляем только в свёрнутом виде.
  const now = Date.now();
  if (chatWidgetShouldNotify({ collapsed: chatWidgetState.collapsed, lastNotifiedAt: chatWidgetLastNotify, nowMs: now })) {
    chatWidgetLastNotify = now;
    try { new Notification({ title: 'EnotDesk', body: t('notify.chat', {}) }).show(); } catch { /* нет уведомлений — не критично */ }
  }
}

// ---------- окно оператора (ADR 0033, этап 2) ----------
// Desktop-оператор = браузерная программа /operator С СЕРВЕРА в отдельном окне.
// Закалка: sandbox + contextIsolation, своя сессия в памяти (partition без
// persist: cookie и storage не переживают выход — модель SEC-008 браузерного
// оператора), навигация только внутри origin сервера, новые окна запрещены,
// из разрешений — только запись буфера и полноэкранный режим. Мост preload —
// только «запомнить меня» (operator-preload.cjs).
let operatorWin = null;
let operatorOrigin = null;     // origin сервера, чью страницу показывает окно
let operatorUrl = null;        // адрес, который окно показывает сейчас (перезагрузка после краша)
let operatorCredsLoaded = false; // креды отдаются странице один раз за загрузку
const OPERATOR_PARTITION = 'enot-operator';
let operatorSessionReady = false;
// Отдельные окна управления ПК: каждое подключённое устройство открывается в
// своём окне, пока главное окно остаётся свободным.
const sessionWindows = new Map(); // webContents.id -> { win, origin, guest }
const pendingSessionPayloads = new Map(); // nonce -> { payload, ownerWebContentsId, timer }
const pendingConsolePayloads = new Map(); // nonce -> { payload, ownerWebContentsId, timer }
// Токен оператора для единого главного окна живёт ТОЛЬКО в RAM main-процесса (SEC-008)
let desktopAuth = null; // { token, user: { id, login, name, role, totpEnabled }, origin }
const MAX_SESSION_WINDOWS = 12;
const SESSION_PAYLOAD_TTL_MS = 30_000;

function setDesktopAuth(next) {
  desktopAuth = next;
  sendToRenderer('enot:auth-changed', {
    authenticated: Boolean(next),
    user: next?.user ?? null,
  });
}

function clearPendingConsoleFor(wcId) {
  for (const [k, entry] of pendingConsolePayloads) {
    if (entry.ownerWebContentsId === wcId) {
      clearTimeout(entry.timer);
      pendingConsolePayloads.delete(k);
    }
  }
}

function closeAllSessionWindows({ onlyOperator = false } = {}) {
  for (const [k, entry] of pendingSessionPayloads) {
    if (onlyOperator && entry.payload?.guestToken) continue;
    clearTimeout(entry.timer);
    pendingSessionPayloads.delete(k);
  }
  for (const [wcId, entry] of [...sessionWindows]) {
    if (onlyOperator && entry.guest) continue;
    if (entry.win && !entry.win.isDestroyed()) entry.win.destroy();
    sessionWindows.delete(wcId);
  }
}

function operatorStatus(payload) { sendToRenderer('enot:operator-window', payload); }

function prepareOperatorSession() {
  const ses = session.fromPartition(OPERATOR_PARTITION);
  if (operatorSessionReady) return ses;
  operatorSessionReady = true;
  const allowed = (permission) => permission === 'clipboard-sanitized-write' || permission === 'fullscreen';
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed(permission));
  // захват экрана оператору не нужен — отказ без вопросов
  ses.setDisplayMediaRequestHandler((_req, callback) => callback({}));
  // CSV-экспорт, принятые файлы, скриншоты и записи: системный диалог «Сохранить как»
  // привязывается к конкретному окну (консоль оператора или окно управления ПК).
  ses.on('will-download', (_event, item, webContents) => {
    const owner = webContents ? BrowserWindow.fromWebContents(webContents) : null;
    const parent = (owner && !owner.isDestroyed()) ? owner : (operatorWin && !operatorWin.isDestroyed() ? operatorWin : null);
    if (!parent) { item.cancel(); return; }
    dialog.showSaveDialog(parent, { title: item.getFilename(), defaultPath: item.getFilename() })
      .then(({ canceled, filePath }) => {
        if (!canceled && filePath) item.setSavePath(filePath);
        else item.cancel();
      })
      .catch(() => { try { item.cancel(); } catch { /* уже отменено */ } });
  });
  return ses;
}

let operatorKeepError = false;
function closeOperatorWindow({ keepError = false, closeSessions = false } = {}) {
  operatorKeepError = keepError;
  if (closeSessions && !keepError) closeAllSessionWindows();
  if (operatorWin && !operatorWin.isDestroyed()) operatorWin.destroy();
  operatorWin = null;
  operatorOrigin = null;
}

// Открыть (или поднять) окно оператора. inviteToken — deep-link
// enotdesk://invite#token=…: окно открывает серверную форму принятия.
// guestInvite — помощь по ссылке без аккаунта (ADR 0039): окно открывает
// /operator#guest=…, страницу берёт приглашение из адреса сама.
async function openOperatorWindow({ inviteToken, guestInvite, consolePayload } = {}) {
  const urls = operatorWindowUrls(settings.serverUrl);
  if (!urls) {
    const res = { ok: false, reason: 'server-unreachable' };
    operatorStatus({ state: 'error', ...res });
    return res;
  }
  const stableUrl = inviteToken ? urls.invite(inviteToken) : (guestInvite ? urls.guest(guestInvite) : urls.operator);
  const registerConsoleNonce = (wcId) => {
    if (!consolePayload?.token || !consolePayload?.user?.role) return null;
    clearPendingConsoleFor(wcId);
    const nonce = crypto.randomBytes(24).toString('base64url');
    const timer = setTimeout(() => { pendingConsolePayloads.delete(nonce); }, SESSION_PAYLOAD_TTL_MS);
    timer.unref?.();
    pendingConsolePayloads.set(nonce, {
      ownerWebContentsId: wcId,
      timer,
      payload: { token: consolePayload.token, user: consolePayload.user },
    });
    return `${urls.operator}#console-win=${nonce}`;
  };
  if (operatorWin && !operatorWin.isDestroyed() && operatorOrigin === urls.origin) {
    const nextTarget = inviteToken
      ? urls.invite(inviteToken)
      : (guestInvite ? urls.guest(guestInvite) : registerConsoleNonce(operatorWin.webContents.id));
    if (nextTarget) {
      operatorUrl = stableUrl;
      operatorWin.loadURL(nextTarget).catch(() => { /* did-fail-load уже сообщил */ });
    }
    if (operatorWin.isMinimized()) operatorWin.restore();
    operatorWin.focus();
    operatorStatus({ state: 'open' });
    return { ok: true };
  }
  // Закрываем только прежнее окно консоли (не живые окна управления ПК, ревью P0-2)
  const originChanged = Boolean(operatorOrigin && operatorOrigin !== urls.origin);
  closeOperatorWindow({ closeSessions: false });
  if (originChanged) {
    for (const entry of [...sessionWindows.values()]) {
      if (entry.origin !== urls.origin && entry.win && !entry.win.isDestroyed()) entry.win.destroy();
    }
  }
  operatorStatus({ state: 'checking' });
  const probe = await probeOperatorServer(settings.serverUrl);
  bootLog.write('operator', `проба сервера: ${probe.ok ? 'ok' : probe.reason}${probe.version ? ` (версия ${probe.version})` : ''}`);
  if (!probe.ok) {
    operatorStatus({ state: 'error', ...probe });
    return probe;
  }
  const ses = prepareOperatorSession();
  // язык страницы — язык приложения (сервер выбирает его по Accept-Language)
  const lang = settings.locale === 'en' ? 'en-US,en' : (settings.locale === 'ru' ? 'ru-RU,ru' : app.getLocale());
  ses.setUserAgent(ses.getUserAgent(), lang);
  operatorOrigin = urls.origin;
  operatorCredsLoaded = false;
  operatorWin = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 360,
    minHeight: 480,
    title: 'EnotDesk',
    backgroundColor: '#020D0B',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, 'operator-preload.cjs'),
      partition: OPERATOR_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  const thisWin = operatorWin;
  const wc = operatorWin.webContents;
  const target = inviteToken
    ? urls.invite(inviteToken)
    : (guestInvite ? urls.guest(guestInvite) : (registerConsoleNonce(wc.id) ?? urls.operator));
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  const guardNav = (e, url) => { if (!isAllowedNavigation(url, operatorOrigin)) e.preventDefault(); };
  wc.on('will-navigate', guardNav);
  wc.on('will-redirect', guardNav);
  // и вложенные рамки: will-navigate видит только главную (ревью 1.13 P2-16; CSP /operator
  // рамки и так не пускает — это запас прочности)
  wc.on('will-frame-navigate', (e) => { if (!isAllowedNavigation(e.url, operatorOrigin)) e.preventDefault(); });
  wc.on('will-attach-webview', (e) => e.preventDefault());
  // новая загрузка страницы — новая разовая выдача сохранённых кредов
  wc.on('did-navigate', () => { operatorCredsLoaded = false; });
  wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 ABORTED: отменённая нами навигация
    bootLog.write('operator', `did-fail-load ${code} ${desc}`);
    operatorStatus({ state: 'error', reason: 'server-unreachable' });
    closeOperatorWindow({ keepError: true });
  });
  wc.on('render-process-gone', (_e, details) => {
    bootLog.write('operator', `render-process-gone ${JSON.stringify(details)}`);
    // cleaned — штатная выгрузка (закрытие окна, смена процесса), а не краш
    if (details.reason === 'cleaned' || operatorWin !== thisWin) return;
    void offerReloadAfterCrash(thisWin, 'crash.operator.message', 'crash.operator.detail', () => {
      if (thisWin.isDestroyed()) return;
      thisWin.loadURL(operatorUrl).catch(() => { /* did-fail-load уже сообщил */ });
    });
  });
  wc.on('context-menu', (_e, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { label: t('menu.copy'), role: 'copy', enabled: params.editFlags.canCopy },
      { label: t('menu.paste'), role: 'paste', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { label: t('menu.selectAll'), role: 'selectAll' },
    ]).popup({ window: operatorWin });
  });
  operatorWin.on('closed', () => {
    clearPendingConsoleFor(wc.id);
    const keepError = operatorKeepError;
    operatorKeepError = false;
    if (operatorWin === thisWin) { operatorWin = null; operatorOrigin = null; operatorUrl = null; }
    if (!keepError) operatorStatus({ state: 'closed' });
  });
  // Для краш-перезагрузки храним чистый URL без одноразового #console-win=<nonce> (ревью P2-4)
  operatorUrl = stableUrl;
  operatorWin.loadURL(target).catch(() => { /* did-fail-load уже сообщил */ });
  operatorStatus({ state: 'open', version: probe.version });
  return { ok: true, version: probe.version };
}

// Отдельное окно управления удалённым ПК (RuDesktop-модель): запускается как из
// главного окна напрямую (по ссылке, ID, ID+паролю или машине), так и из консоли
// оператора. Получает одноразовый init-payload через RAM main-процесса по nonce.
function openOperatorSessionWindow(raw, explicitOrigin = null) {
  const origin = explicitOrigin || operatorOrigin || operatorWindowUrls(settings.serverUrl)?.origin || null;
  if (!origin) return { ok: false, reason: 'no-origin' };
  if (sessionWindows.size >= MAX_SESSION_WINDOWS) return { ok: false, reason: 'too-many-windows' };
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'bad-payload' };
  const token = typeof raw.token === 'string' && raw.token.length > 0 && raw.token.length <= 512 ? raw.token : null;
  const guestToken = typeof raw.guestToken === 'string' && GUEST_GRANT_TOKEN_RE.test(raw.guestToken) ? raw.guestToken : null;
  const connect = raw.connect && typeof raw.connect === 'object' ? raw.connect : null;
  const sessionId = typeof connect?.sessionId === 'string' && connect.sessionId.length > 0 && connect.sessionId.length <= 64 ? connect.sessionId : null;
  const claimId = typeof connect?.claimId === 'string' && connect.claimId.length > 0 && connect.claimId.length <= 128 ? connect.claimId : null;
  const machineId = typeof connect?.machineId === 'string' && connect.machineId.length > 0 && connect.machineId.length <= 64 ? connect.machineId : null;
  const isGuest = Boolean(guestToken);
  const autoApproved = connect?.autoApproved === true;
  const targetName = typeof raw.targetName === 'string' ? raw.targetName.trim().slice(0, 120) : '';
  const user = raw.user && typeof raw.user === 'object'
    ? {
        id: typeof raw.user.id === 'string' ? raw.user.id.slice(0, 64) : '',
        name: typeof raw.user.name === 'string' ? raw.user.name.slice(0, 120) : '',
        role: typeof raw.user.role === 'string' ? raw.user.role.slice(0, 32) : '',
      }
    : null;
  const joinCard = raw.joinCard && typeof raw.joinCard === 'object'
    && typeof raw.joinCard.sessionId === 'string' && typeof raw.joinCard.password === 'string'
    ? { sessionId: raw.joinCard.sessionId.slice(0, 64), password: raw.joinCard.password.slice(0, 64) }
    : null;
  if (!sessionId || !claimId) return { ok: false, reason: 'bad-payload' };
  if (!isGuest && (!token || !user?.role)) return { ok: false, reason: 'bad-payload' };

  const ses = prepareOperatorSession();
  const lang = settings.locale === 'en' ? 'en-US,en' : (settings.locale === 'ru' ? 'ru-RU,ru' : app.getLocale());
  ses.setUserAgent(ses.getUserAgent(), lang);
  const nonce = crypto.randomBytes(24).toString('base64url');
  const title = targetName ? `EnotDesk — ${targetName}` : `EnotDesk — ${sessionId}`;
  const sw = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 500,
    title,
    backgroundColor: '#020D0B',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, 'operator-preload.cjs'),
      partition: OPERATOR_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  const wc = sw.webContents;
  const wcId = wc.id;
  sessionWindows.set(wcId, { win: sw, origin, guest: isGuest });

  const timer = setTimeout(() => { pendingSessionPayloads.delete(nonce); }, SESSION_PAYLOAD_TTL_MS);
  timer.unref?.();
  pendingSessionPayloads.set(nonce, {
    ownerWebContentsId: wcId,
    timer,
    payload: {
      token: isGuest ? null : token,
      guestToken: isGuest ? guestToken : null,
      user: isGuest ? null : user,
      connect: { sessionId, claimId, machineId, guest: isGuest, ...(autoApproved ? { autoApproved: true } : {}) },
      joinCard,
      targetName: targetName || sessionId,
    },
  });

  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  const guardNav = (e, url) => { if (!isAllowedNavigation(url, origin)) e.preventDefault(); };
  wc.on('will-navigate', guardNav);
  wc.on('will-redirect', guardNav);
  wc.on('will-frame-navigate', (e) => { if (!isAllowedNavigation(e.url, origin)) e.preventDefault(); });
  wc.on('will-attach-webview', (e) => e.preventDefault());
  wc.on('render-process-gone', (_e, details) => {
    bootLog.write('operator-session', `render-process-gone ${JSON.stringify(details)}`);
    if (details.reason === 'cleaned' || sw.isDestroyed()) return;
    sw.close();
  });
  wc.on('context-menu', (_e, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { label: t('menu.copy'), role: 'copy', enabled: params.editFlags.canCopy },
      { label: t('menu.paste'), role: 'paste', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { label: t('menu.selectAll'), role: 'selectAll' },
    ]).popup({ window: sw });
  });
  sw.on('closed', () => {
    sessionWindows.delete(wcId);
    for (const [k, entry] of pendingSessionPayloads) {
      if (entry.ownerWebContentsId === wcId) {
        clearTimeout(entry.timer);
        pendingSessionPayloads.delete(k);
      }
    }
  });

  const targetUrl = `${origin}/operator#session-win=${nonce}`;
  sw.loadURL(targetUrl).catch(() => {
    if (!sw.isDestroyed()) sw.close();
  });
  return { ok: true };
}

// Рендерер окна упал: своего содержимого у окна больше нет, и тёмный прямоугольник
// ничего не объясняет. Честный выход — системный диалог с двумя действиями:
// перезагрузить страницу (сеанс связи уже прерван — соединение RTC жило в упавшей
// странице) или закрыть окно. Диалог недоступен — окно закрываем.
async function offerReloadAfterCrash(target, messageKey, detailKey, reload) {
  try {
    const r = await dialog.showMessageBox(target, {
      type: 'warning',
      message: t(messageKey),
      detail: t(detailKey),
      buttons: [t('crash.reload'), t('crash.close')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (r.response === 0) reload();
    else if (!target.isDestroyed()) target.close();
  } catch {
    if (target.isDestroyed()) return;
    try { target.close(); } catch { /* уже закрывается */ }
  }
}

// Прямое подключение из главного окна (ADR 0041): запрос уходит сразу с main,
// промежуточная страница /operator не открывается — открывается ТОЛЬКО ОДНО
// окно управления ПК (openOperatorSessionWindow).
async function serverJson(method, apiPath, { token = null, body = undefined } = {}) {
  const urls = operatorWindowUrls(settings.serverUrl);
  if (!urls) return { ok: false, status: 0, code: 'server-unreachable', message: t('common.serverUnreachable') };
  const lang = settings.locale === 'en' ? 'en' : 'ru';
  let res;
  try {
    res = await fetch(`${urls.origin}/api/v1${apiPath}`, {
      method,
      headers: {
        'Accept-Language': lang,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
  } catch {
    return { ok: false, status: 0, code: 'server-unreachable', message: t('common.serverUnreachable') };
  }
  const json = await res.json().catch(() => null);
  return {
    ok: res.ok,
    status: res.status,
    body: json,
    origin: urls.origin,
    code: json?.error?.code ?? null,
    message: json?.error?.message ?? null,
  };
}

async function connectDirect(payload = {}) {
  const kind = payload?.kind;
  const urls = operatorWindowUrls(settings.serverUrl);
  if (!urls) return { ok: false, code: 'server-unreachable', message: t('common.serverUnreachable') };

  if (kind === 'guest-link') {
    const raw = typeof payload.link === 'string' ? payload.link : (typeof payload.invite === 'string' ? payload.invite : '');
    const target = guestInviteTarget(raw.slice(0, 2048), settings.serverUrl);
    if (!target.ok) return { ok: false, code: target.reason };
    if (target.kind === 'browser') {
      try { await shell.openExternal(target.url); } catch { return { ok: false, code: 'fail' }; }
      return { ok: true, kind: 'browser' };
    }
    const callerName = sanitizeCallerName(payload.callerName ?? settings.callerName) || undefined;
    const r = await serverJson('POST', '/guest/claim', { body: { invite: target.invite, ...(callerName ? { callerName } : {}) } });
    if (r.status !== 201 || !r.body?.sessionId || !r.body?.claimId || !r.body?.token) {
      return { ok: false, status: r.status, code: r.code ?? 'guest_invite_unavailable', message: r.message };
    }
    const label = formatHostId(r.body.sessionId);
    const opened = openOperatorSessionWindow({
      guestToken: r.body.token,
      connect: { sessionId: r.body.sessionId, claimId: r.body.claimId, guest: true },
      targetName: label,
    }, urls.origin);
    if (!opened.ok) return { ok: false, code: opened.reason };
    pushRecentConnection({ id: r.body.sessionId, kind: 'link', label });
    return { ok: true, kind: 'session-window', sessionId: r.body.sessionId };
  }

  if (kind === 'guest-id') {
    const hostId = normalizeHostId(String(payload.hostId ?? ''));
    if (!hostId) return { ok: false, code: 'bad_host_id' };
    const password = typeof payload.password === 'string' ? payload.password : '';
    const callerName = sanitizeCallerName(payload.callerName ?? settings.callerName) || undefined;
    const r = await serverJson('POST', '/guest/claim-id', {
      body: {
        hostId,
        ...(password ? { password } : {}),
        ...(callerName ? { callerName } : {}),
      },
    });
    if (r.status !== 201 || !r.body?.sessionId || !r.body?.claimId || !r.body?.token) {
      return { ok: false, status: r.status, code: r.code ?? 'bad_request', message: r.message };
    }
    const label = formatHostId(hostId);
    const autoApproved = r.body.autoApproved === true || r.body.state === 'approved';
    const opened = openOperatorSessionWindow({
      guestToken: r.body.token,
      connect: {
        sessionId: r.body.sessionId,
        claimId: r.body.claimId,
        guest: true,
        ...(autoApproved ? { autoApproved: true } : {}),
      },
      targetName: label,
    }, urls.origin);
    if (!opened.ok) return { ok: false, code: opened.reason };
    pushRecentConnection({ id: hostId, kind: 'id', label });
    return { ok: true, kind: 'session-window', sessionId: r.body.sessionId, autoApproved };
  }

  if (kind === 'operator-claim') {
    if (!desktopAuth?.token || desktopAuth.origin !== urls.origin) return { ok: false, code: 'unauthorized' };
    const hostId = normalizeHostId(String(payload.hostId ?? '')) || String(payload.hostId ?? '').trim();
    if (!hostId || hostId.length > 64) return { ok: false, code: 'bad_host_id' };
    const password = typeof payload.password === 'string' ? payload.password : '';
    const contactId = typeof payload.contactId === 'string' && payload.contactId ? payload.contactId : undefined;
    const r = await serverJson('POST', `/sessions/${encodeURIComponent(hostId)}/claim`, {
      token: desktopAuth.token,
      body: { ...(password ? { password } : {}), ...(contactId ? { contactId } : {}) },
    });
    if (r.status === 401) { setDesktopAuth(null); return { ok: false, status: 401, code: 'unauthorized' }; }
    if (r.status !== 201 || !r.body?.sessionId || !r.body?.claimId) {
      return { ok: false, status: r.status, code: r.code ?? 'bad_request', message: r.message };
    }
    const label = typeof payload.targetName === 'string' && payload.targetName.trim()
      ? payload.targetName.trim().slice(0, 80) : formatHostId(hostId);
    const autoApproved = r.body.autoApproved === true || r.body.state === 'approved';
    const opened = openOperatorSessionWindow({
      token: desktopAuth.token,
      user: desktopAuth.user,
      connect: {
        sessionId: r.body.sessionId,
        claimId: r.body.claimId,
        machineId: r.body.machineId ?? null,
        ...(autoApproved ? { autoApproved: true } : {}),
      },
      targetName: label,
    }, urls.origin);
    if (!opened.ok) return { ok: false, code: opened.reason };
    pushRecentConnection({ id: hostId, kind: 'id', label });
    return { ok: true, kind: 'session-window', sessionId: r.body.sessionId, autoApproved };
  }

  if (kind === 'machine-claim') {
    if (!desktopAuth?.token || desktopAuth.origin !== urls.origin) return { ok: false, code: 'unauthorized' };
    const machineId = typeof payload.machineId === 'string' ? payload.machineId.trim() : '';
    if (!machineId || machineId.length > 64) return { ok: false, code: 'bad_request' };
    const reason = typeof payload.reason === 'string' ? payload.reason.trim().slice(0, 200) : '';
    const pin = typeof payload.pin === 'string' ? payload.pin.trim().slice(0, 64) : '';
    const r = await serverJson('POST', `/machines/${encodeURIComponent(machineId)}/claim`, {
      token: desktopAuth.token,
      body: { ...(reason ? { reason } : {}), ...(pin ? { pin } : {}) },
    });
    if (r.status === 401) { setDesktopAuth(null); return { ok: false, status: 401, code: 'unauthorized' }; }
    if (r.status !== 201 || !r.body?.sessionId || !r.body?.claimId) {
      return { ok: false, status: r.status, code: r.code ?? 'bad_request', message: r.message };
    }
    const label = typeof payload.targetName === 'string' && payload.targetName.trim()
      ? payload.targetName.trim().slice(0, 80) : machineId;
    const opened = openOperatorSessionWindow({
      token: desktopAuth.token,
      user: desktopAuth.user,
      connect: { sessionId: r.body.sessionId, claimId: r.body.claimId, machineId },
      joinCard: r.body.password ? { sessionId: r.body.sessionId, password: r.body.password } : null,
      targetName: label,
    }, urls.origin);
    if (!opened.ok) return { ok: false, code: opened.reason };
    pushRecentConnection({ id: machineId, kind: 'machine', label });
    return { ok: true, kind: 'session-window', sessionId: r.body.sessionId };
  }

  return { ok: false, code: 'bad_request' };
}

// Совместимость со старым вызовом enot:guestConnect: теперь подключается
// напрямую в одно окно управления ПК без промежуточного окна оператора.
async function connectGuest(link) {
  const res = await connectDirect({ kind: 'guest-link', link });
  if (res.ok) return { ok: true, kind: res.kind === 'browser' ? 'browser' : 'app' };
  return { ok: false, reason: res.code ?? 'fail', message: res.message };
}

function registerIpc() {
  const fromOurRenderer = (e) => win !== null && !win.isDestroyed() && e.sender === win.webContents;
  const guard = (e) => {
    if (!fromOurRenderer(e)) throw new Error('Доступ запрещён: недоверенный отправитель');
  };

  const fromWidget = (e) => chatWidgetWin !== null && !chatWidgetWin.isDestroyed() && e.sender === chatWidgetWin.webContents;
  // Гварды по НАЗНАЧЕНИЮ канала (ревью GLM-5.3: были перепутаны местами и оба
  // направления молча дропались). 'msg' — сообщения оператора из главного
  // рендерера (владельца DC-чата) в виджет; 'out' — ответ клиента из виджета
  // обратно в рендерер.
  ipcMain.on('enot:chat-widget-msg', (e, text) => {
    if (!fromOurRenderer(e) || typeof text !== 'string' || !text) return;
    chatWidgetIncoming(text);
  });
  ipcMain.on('enot:chat-widget-out', (e, text) => {
    if (!fromWidget(e) || typeof text !== 'string' || !text) return;
    const clean = text.slice(0, 2000);
    // ответ клиента → в DC чата через главный рендерер (он владеет state.dcs.chat)
    if (win && !win.isDestroyed()) win.webContents.send('enot:chat-widget-out', clean);
    // эхо в виджет как «you» (без unread и без уведомления)
    pushChatWidgetMsg({ who: 'you', text: clean });
  });
  ipcMain.on('enot:chat-widget-toggle', (e) => {
    if (!fromWidget(e)) return;
    chatWidgetState = chatWidgetState.collapsed ? chatWidgetOnExpand() : chatWidgetOnCollapse(chatWidgetState);
    const w = chatWidgetWin;
    if (w && !w.isDestroyed()) {
      // 44px «полоска» ниже дефолтного minHeight: Electron клампит setBounds
      // минимумом окна — ослабляем на время сворачивания (ревью GLM-5.3).
      w.setMinimumSize(260, chatWidgetState.collapsed ? 44 : 120);
      const b = w.getBounds();
      w.setBounds({ ...b, height: chatWidgetState.collapsed ? 44 : 420 });
    }
    chatWidgetPushState();
  });
  ipcMain.on('enot:chat-widget-close', (e) => {
    if (!fromWidget(e)) return;
    chatWidgetState = { visible: false, collapsed: false, unread: 0 };
    destroyChatWidget();
  });
  ipcMain.on('enot:chat-widget-end', (e) => {
    if (!fromOurRenderer(e)) return; // сеанс завершён — виджет больше не нужен
    destroyChatWidget();
  });

  ipcMain.handle('enot:setAudioCapture', (e, enabled) => {
    guard(e);
    const want = Boolean(enabled);
    if (want && !supportsSystemAudio(process.platform)) {
      captureWithAudio = false;
      return { ok: false, reason: 'audio-unavailable', supported: false };
    }
    captureWithAudio = want;
    configureDisplayMediaHandler(Boolean(selectedSource?.useSystemPicker));
    return { ok: true, enabled: captureWithAudio, supported: supportsSystemAudio(process.platform) };
  });
  ipcMain.handle('enot:hudUpdate', (e, payload = {}) => {
    guard(e);
    updateSessionHud(payload);
    return { ok: true };
  });
  ipcMain.handle('enot:hudClose', (e) => {
    guard(e);
    destroySessionHud();
    return { ok: true };
  });
  ipcMain.handle('enot:fm-in', (e, payload = {}) => {
    guard(e);
    const opKey = typeof payload?.opKey === 'string' && payload.opKey ? payload.opKey.slice(0, 80) : 'primary';
    const sendJson = (obj) => sendToRenderer('enot:fm-out', { opKey, data: JSON.stringify(obj) });
    const sendBinary = (u8) => sendToRenderer('enot:fm-out', { opKey, data: u8 });
    void hostFm.handleIncoming(payload?.data, sendJson, sendBinary, { opKey });
    return { ok: true };
  });
  ipcMain.handle('enot:fm-consent', (e, allow) => {
    guard(e);
    if (!gate.isOpen() || signalRole !== 'host') {
      hostFm.setAllowed(false);
      return { ok: false, allowed: false, reason: 'no-active-session' };
    }
    const allowed = hostFm.setAllowed(Boolean(allow));
    return { ok: true, allowed };
  });
  const HUD_ACTIONS = new Set(['toggle-pause', 'toggle-audio', 'open-chat', 'end-session']);
  ipcMain.on('enot:hud-action', (e, action) => {
    if (!sessionHudWin || sessionHudWin.isDestroyed() || e.sender !== sessionHudWin.webContents) return;
    if (typeof action !== 'string' || !HUD_ACTIONS.has(action)) return;
    if (action === 'open-chat' && win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    sendToRenderer('enot:hud-action', action);
  });
  ipcMain.on('enot:hud-collapse', (e, collapsed) => {
    if (!sessionHudWin || sessionHudWin.isDestroyed() || e.sender !== sessionHudWin.webContents) return;
    try {
      const b = sessionHudWin.getBounds();
      const nextW = collapsed ? 48 : 360;
      const nextX = Math.round(b.x + (b.width - nextW) / 2);
      sessionHudWin.setBounds({ x: nextX, y: b.y, width: nextW, height: 48 });
    } catch { /* ignore */ }
  });

  ipcMain.handle('enot:getSettings', (e) => {
    guard(e);
    return {
      serverUrl: settings.serverUrl,
      allowInsecureHttp: settings.allowInsecureHttp,
      locale: settings.locale,
      theme: effectiveTheme(),
      hostId: settings.hostId,
      callerName: settings.callerName,
      accessMode: settings.accessMode,
      allowIdOnly: settings.accessMode !== 'password_only',
      autoApprovePassword: settings.accessMode !== 'confirm_always',
      recentConnections: settings.recentConnections ?? [],
      firstRun: firstRun(),
      smoke: SMOKE,
      version: app.isPackaged ? app.getVersion() : pkg.version,
    };
  });
  // «Продолжить» на экране первого запуска: подтверждение живёт в памяти процесса —
  // со следующего старта settings.json уже есть, и экран не возвращается
  ipcMain.handle('enot:firstRunDone', (e) => { guard(e); firstRunConfirmed = true; return { ok: true }; });

  // «Запомнить меня» на входе оператора: пароль хранится ТОЛЬКО шифротекстом
  // safeStorage (DPAPI/Keychain/keyring; Linux basic_text = как «нет») в файле
  // 0600 профиля пользователя; шифрование недоступно — рендереру честно
  // отказываем, чекбокс скрыт, протухший файл стираем (ревью 10.10 P1-1/P2-3).
  const opCreds = createOpCredentialsStore({
    readText: async (p) => {
      const st = await fs.promises.stat(p);
      if (st.size > 4096) throw new Error('too_large'); // чужой гигантский файл — не читаем (P2-1)
      return fs.promises.readFile(p, 'utf8');
    },
    writeText: (p, data) => fs.promises.writeFile(p, data, { mode: 0o600 }),
    unlink: (p) => fs.promises.unlink(p),
    exists: (p) => fs.existsSync(p),
    safeStorage,
    file: path.join(app.getPath('userData'), 'op-credentials.json'),
  });
  // Хранилищем пользуется только окно оператора (мост enot-op:*, ниже); главный
  // рендерер к кредам доступа не имеет (ADR 0033, этап 3).
  // К хранилищу ОС — только по запросу окна оператора, не на старте: на Linux
  // safeStorage идёт в gnome-keyring синхронно, и при запертой или ещё не
  // созданной связке ключей главный процесс ждал ответа на окно GNOME «пароль
  // для связки» — клиент помощи не открывал окно вовсе (стенд, 22.10).
  let opCredsChecked = false;
  const opCredsAvailable = async () => {
    const ok = await opCreds.available();
    if (!opCredsChecked) {
      opCredsChecked = true;
      if (!ok) await opCreds.clear(); // протухший файл при недоступном шифровании
    }
    return ok;
  };

  // Окно оператора (ADR 0033 / ADR 0041): если пользователь уже вошёл в главном
  // окне, консоль открывается предавторизованной через одноразовый RAM-nonce.
  ipcMain.handle('enot:openOperatorWindow', (e) => {
    guard(e);
    const urls = operatorWindowUrls(settings.serverUrl);
    const consolePayload = desktopAuth && urls && desktopAuth.origin === urls.origin
      ? { token: desktopAuth.token, user: desktopAuth.user }
      : null;
    return openOperatorWindow({ consolePayload });
  });
  ipcMain.handle('enot:openManagementConsole', (e) => {
    guard(e);
    const urls = operatorWindowUrls(settings.serverUrl);
    const consolePayload = desktopAuth && urls && desktopAuth.origin === urls.origin
      ? { token: desktopAuth.token, user: desktopAuth.user }
      : null;
    return openOperatorWindow({ consolePayload });
  });
  ipcMain.handle('enot:connectDirect', (e, payload) => { guard(e); return connectDirect(payload); });
  // Помощь по ссылке (ADR 0039): рендерер передаёт только текст ссылки — адрес
  // для открытия собирает main из проверенного приглашения и адреса сервера.
  ipcMain.handle('enot:guestConnect', (e, link) => { guard(e); return connectGuest(link); });

  // Нативная авторизация оператора в главном окне (ADR 0041):
  // токен и сохранённый пароль НИКОГДА не покидают main-процесс (SEC-008).
  // К safeStorage/gnome-keyring обращаемся ТОЛЬКО по includeRemember=true (при
  // открытии модалки входа), а не при старте окна (регрессия стенда 22.10, ревью P1-3).
  ipcMain.handle('enot:authState', async (e, opts = {}) => {
    guard(e);
    const urls = operatorWindowUrls(settings.serverUrl);
    const origin = urls?.origin ?? null;
    const active = Boolean(desktopAuth && origin && desktopAuth.origin === origin);
    let canRemember = false;
    let savedLogin = null;
    if (opts?.includeRemember === true && origin && rememberAllowed(origin)) {
      canRemember = await opCredsAvailable();
      if (canRemember) {
        const saved = await opCreds.load({ origin }).catch(() => null);
        if (saved?.login) savedLogin = saved.login;
      }
    }
    return {
      authenticated: active,
      user: active ? desktopAuth.user : null,
      rememberAvailable: canRemember,
      savedLogin,
    };
  });
  ipcMain.handle('enot:authLogin', async (e, payload = {}) => {
    guard(e);
    const urls = operatorWindowUrls(settings.serverUrl);
    if (!urls) return { ok: false, code: 'server-unreachable', message: t('common.serverUnreachable') };
    const login = typeof payload.login === 'string' ? payload.login.trim() : '';
    let password = typeof payload.password === 'string' ? payload.password : '';
    const totp = typeof payload.totp === 'string' ? payload.totp.trim() : '';
    const remember = payload.remember === true;
    const useSaved = payload.useSaved === true;
    if (!password && useSaved && rememberAllowed(urls.origin) && await opCredsAvailable()) {
      const saved = await opCreds.load({ origin: urls.origin }).catch(() => null);
      if (saved && saved.login === login) password = saved.password;
    }
    if (!login || !password) return { ok: false, code: 'bad_request', message: t('login.fillBoth') };
    const r = await serverJson('POST', '/auth/login', {
      body: { login, password, ...(totp ? { totp } : {}) },
    });
    if (r.status !== 200 || !r.body?.token || !r.body?.user) {
      return { ok: false, status: r.status, code: r.code ?? 'bad_credentials', message: r.message };
    }
    const curUrls = operatorWindowUrls(settings.serverUrl);
    if (!curUrls || curUrls.origin !== urls.origin) {
      return { ok: false, code: 'server-changed', message: t('common.serverError') };
    }
    setDesktopAuth({ token: r.body.token, user: r.body.user, origin: urls.origin });
    if (rememberAllowed(urls.origin) && await opCredsAvailable()) {
      if (remember) await opCreds.save({ login, password, origin: urls.origin }).catch(() => {});
      else if (payload.clearSaved === true) await opCreds.clear().catch(() => {});
    }
    return { ok: true, user: r.body.user };
  });
  ipcMain.handle('enot:authLogout', async (e) => {
    guard(e);
    const current = desktopAuth;
    setDesktopAuth(null);
    closeOperatorWindow();
    closeAllSessionWindows({ onlyOperator: true });
    if (current?.token) {
      await serverJson('POST', '/auth/logout', { token: current.token }).catch(() => {});
    }
    return { ok: true };
  });
  ipcMain.handle('enot:listMachines', async (e) => {
    guard(e);
    const urls = operatorWindowUrls(settings.serverUrl);
    if (!desktopAuth?.token || !urls || desktopAuth.origin !== urls.origin) return { ok: false, code: 'unauthorized', items: [] };
    const r = await serverJson('GET', '/machines', { token: desktopAuth.token });
    if (r.status === 401) { setDesktopAuth(null); return { ok: false, code: 'unauthorized', items: [] }; }
    if (!r.ok) return { ok: false, code: r.code ?? 'fail', message: r.message, items: [] };
    return { ok: true, items: Array.isArray(r.body?.items) ? r.body.items : [] };
  });
  ipcMain.handle('enot:listContacts', async (e) => {
    guard(e);
    const urls = operatorWindowUrls(settings.serverUrl);
    if (!desktopAuth?.token || !urls || desktopAuth.origin !== urls.origin) return { ok: false, code: 'unauthorized', items: [] };
    const r = await serverJson('GET', '/contacts', { token: desktopAuth.token });
    if (r.status === 401) { setDesktopAuth(null); return { ok: false, code: 'unauthorized', items: [] }; }
    if (!r.ok) return { ok: false, code: r.code ?? 'fail', message: r.message, items: [] };
    return { ok: true, items: Array.isArray(r.body?.items) ? r.body.items : [] };
  });
  ipcMain.handle('enot:updateSessionPolicy', async (e, payload = {}) => {
    guard(e);
    let nextMode = settings.accessMode;
    let modeChanged = false;
    if (payload?.accessMode !== undefined) {
      if (typeof payload.accessMode !== 'string' || !VALID_ACCESS_MODES.has(payload.accessMode)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'Invalid access mode' };
      }
      nextMode = payload.accessMode;
      modeChanged = true;
    } else if (typeof payload?.allowIdOnly === 'boolean') {
      nextMode = payload.allowIdOnly ? 'password_or_confirm' : 'password_only';
      modeChanged = true;
    }
    const rotatePassword = payload?.rotatePassword === true;
    const candidatePassword = rotatePassword ? launchPassword() : null;
    // Сначала подтверждаем смену режима / ротацию на сервере (без тихого расхождения при сбое)
    if (api?.hostSessionId && api?.hostToken && (candidatePassword || modeChanged)) {
      let r;
      try {
        r = await api.request('session.policy', {
          sessionId: api.hostSessionId,
          ...(modeChanged ? { accessMode: nextMode } : {}),
          ...(candidatePassword ? { password: candidatePassword } : {}),
        });
      } catch (err) {
        return { ok: false, code: 'server-unreachable', message: String(err?.message ?? err) };
      }
      if (r.status !== 200) {
        return { ok: false, status: r.status, code: r.body?.error?.code ?? 'fail', message: r.body?.error?.message };
      }
    }
    if (modeChanged) {
      settings.accessMode = nextMode;
      settings.allowIdOnly = nextMode !== 'password_only';
      saveSettings();
    }
    if (candidatePassword) helpPassword = candidatePassword;
    return {
      ok: true,
      accessMode: settings.accessMode,
      allowIdOnly: settings.accessMode !== 'password_only',
      autoApprovePassword: settings.accessMode !== 'confirm_always',
      ...(candidatePassword ? { password: candidatePassword } : {}),
    };
  });
  ipcMain.handle('enot:hostUiState', (e, payload = {}) => {
    guard(e);
    if (typeof payload?.hostState === 'string') trayUiState.hostState = payload.hostState;
    if (typeof payload?.acceptEnabled === 'boolean') trayUiState.acceptEnabled = payload.acceptEnabled;
    refreshTray();
    return { ok: true };
  });
  ipcMain.handle('enot:setCallerName', (e, name) => {
    guard(e);
    settings.callerName = sanitizeCallerName(name);
    saveSettings();
    return { ok: true, callerName: settings.callerName };
  });
  ipcMain.handle('enot:clearRecents', (e) => {
    guard(e);
    settings.recentConnections = [];
    saveSettings();
    return { ok: true };
  });
  ipcMain.handle('enot:setTheme', (e, nextTheme) => {
    guard(e);
    if (nextTheme !== 'dark' && nextTheme !== 'light') return { ok: false, reason: 'bad-theme' };
    settings.theme = nextTheme;
    saveSettings();
    if (win && !win.isDestroyed()) {
      try { win.setBackgroundColor(themeBg(nextTheme)); } catch { /* ignore */ }
    }
    return { ok: true, theme: nextTheme };
  });
  ipcMain.handle('enot:requestPermission', async (e, kind) => {
    guard(e);
    if (kind !== 'screen' && kind !== 'accessibility') return { ok: false, reason: 'bad-kind' };
    if (process.platform !== 'darwin') {
      return { ok: false, reason: 'unsupported-platform', permissions: permissionsReport() };
    }
    if (kind === 'screen') {
      // Мягкий вызов getSources регистрирует EnotDesk в TCC-списке macOS и
      // инициирует нативный системный запрос доступа к записи экрана.
      try {
        await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      } catch { /* ожидаемо при denied — далее открываем настройки */ }
      const st = (() => { try { return systemPreferences.getMediaAccessStatus('screen'); } catch { return 'unknown'; } })();
      if (st !== 'granted') {
        const target = macSettingsUrl('screen');
        if (target) { try { await shell.openExternal(target); } catch { /* ignore */ } }
      }
    } else {
      // isTrustedAccessibilityClient(true) показывает нативный системный диалог macOS
      // с прямой кнопкой перехода в «Универсальный доступ».
      const granted = (() => { try { return systemPreferences.isTrustedAccessibilityClient(true) === true; } catch { return false; } })();
      if (!granted) {
        const target = macSettingsUrl('accessibility');
        if (target) { try { await shell.openExternal(target); } catch { /* ignore */ } }
      }
    }
    return { ok: true, permissions: permissionsReport() };
  });
  ipcMain.handle('enot:openSystemSettings', async (e, kind) => {
    guard(e);
    if (process.platform !== 'darwin') return { ok: false, reason: 'unsupported-platform' };
    const target = macSettingsUrl(kind);
    if (!target) return { ok: false, reason: 'bad-kind' };
    try { await shell.openExternal(target); return { ok: true }; }
    catch { return { ok: false, reason: 'open-failed' }; }
  });
  ipcMain.handle('enot:downloadRelayFile', async (e, { url: rawUrl, name } = {}) => {
    guard(e);
    const urls = operatorWindowUrls(settings.serverUrl);
    if (!urls || typeof rawUrl !== 'string') return { ok: false, reason: 'invalid-url' };
    let target;
    try { target = new URL(rawUrl, urls.origin); } catch { return { ok: false, reason: 'invalid-url' }; }
    // Жёсткий allowlist пути релея (ревью P1-5: защита от path traversal / SSRF)
    if (target.origin !== urls.origin || target.username || target.password || !/^\/api\/v1\/relay\/[A-Za-z0-9_-]+$/.test(target.pathname)) {
      return { ok: false, reason: 'forbidden-url' };
    }
    const cleanName = sanitizeFileName(name || 'file') || 'file';
    const { canceled, filePath } = await dialog.showSaveDialog(win, { title: cleanName, defaultPath: cleanName });
    if (canceled || !filePath) return { ok: false, reason: 'canceled' };
    let out = null;
    let createdFile = false;
    try {
      const res = await fetch(target, { signal: AbortSignal.timeout(120_000), redirect: 'error' });
      if (!res.ok || !res.body) return { ok: false, reason: `http-${res.status}` };
      out = fs.createWriteStream(filePath);
      createdFile = true;
      let streamErr = null;
      out.on('error', (err) => { streamErr = err; });
      let written = 0;
      const MAX_BYTES = 200 * 1024 * 1024;
      for await (const chunk of res.body) {
        if (streamErr) throw streamErr;
        written += chunk.length;
        if (written > MAX_BYTES) {
          out.destroy();
          try { fs.unlinkSync(filePath); } catch { /* ignore */ }
          return { ok: false, reason: 'too-large' };
        }
        if (!out.write(chunk)) {
          await new Promise((resolve, reject) => {
            const onErr = (err) => { out.off('drain', onDrain); reject(err); };
            const onDrain = () => { out.off('error', onErr); resolve(); };
            out.once('drain', onDrain);
            out.once('error', onErr);
          });
        }
      }
      if (streamErr) throw streamErr;
      await new Promise((resolve, reject) => {
        out.once('error', reject);
        out.once('finish', resolve);
        out.end();
      });
      return { ok: true };
    } catch {
      try { out?.destroy(); } catch { /* ignore */ }
      if (createdFile) { try { fs.unlinkSync(filePath); } catch { /* ignore */ } }
      return { ok: false, reason: 'download-failed' };
    }
  });
  // Мост «запомнить меня» окна оператора: только главный фрейм окна оператора со
  // страницы origin сервера; креды привязаны к этому origin; выдача — один раз за
  // загрузку страницы и не после входа (save/clear вызывает страница после входа).
  const operatorGuard = (e) => {
    const ok = isTrustedOperatorFrame({
      isOperatorWindow: operatorWin !== null && !operatorWin.isDestroyed() && e.sender === operatorWin.webContents,
      isMainFrame: e.senderFrame != null && e.senderFrame === e.sender.mainFrame,
      frameUrl: e.senderFrame?.url,
      origin: operatorOrigin,
    });
    if (!ok) throw new Error('Доступ запрещён: недоверенный отправитель');
  };
  ipcMain.handle('enot-op:credentials-available', (e) => {
    operatorGuard(e);
    return rememberAllowed(operatorOrigin) ? opCredsAvailable() : false;
  });
  ipcMain.handle('enot-op:credentials-load', (e) => {
    operatorGuard(e);
    if (operatorCredsLoaded || !rememberAllowed(operatorOrigin)) return null;
    operatorCredsLoaded = true;
    return opCreds.load({ origin: operatorOrigin });
  });
  ipcMain.handle('enot-op:credentials-save', (e, creds) => {
    operatorGuard(e);
    operatorCredsLoaded = true;
    if (!rememberAllowed(operatorOrigin)) return { ok: false, reason: 'insecure-origin' };
    const { login, password } = creds && typeof creds === 'object' ? creds : {};
    return opCreds.save({ login, password, origin: operatorOrigin });
  });
  ipcMain.handle('enot-op:credentials-clear', (e) => { operatorGuard(e); operatorCredsLoaded = true; return opCreds.clear(); });

  const sessionWindowGuard = (e) => {
    const entry = sessionWindows.get(e.sender.id);
    const ok = isTrustedOperatorFrame({
      isOperatorWindow: Boolean(entry?.win && !entry.win.isDestroyed()),
      isMainFrame: e.senderFrame != null && e.senderFrame === e.sender.mainFrame,
      frameUrl: e.senderFrame?.url,
      origin: entry?.origin ?? null,
    });
    if (!ok) throw new Error('Доступ запрещён: недоверенный отправитель');
  };
  const anyOperatorGuard = (e) => {
    const isMainOp = operatorWin !== null && !operatorWin.isDestroyed() && e.sender === operatorWin.webContents;
    const entry = sessionWindows.get(e.sender.id);
    const ok = isTrustedOperatorFrame({
      isOperatorWindow: isMainOp || Boolean(entry?.win && !entry.win.isDestroyed()),
      isMainFrame: e.senderFrame != null && e.senderFrame === e.sender.mainFrame,
      frameUrl: e.senderFrame?.url,
      origin: isMainOp ? operatorOrigin : (entry?.origin ?? null),
    });
    if (!ok) throw new Error('Доступ запрещён: недоверенный отправитель');
  };
  ipcMain.handle('enot-op:take-console-init', (e, nonce) => {
    operatorGuard(e);
    if (typeof nonce !== 'string' || !nonce || nonce.length > 128) return null;
    const entry = pendingConsolePayloads.get(nonce);
    if (!entry || entry.ownerWebContentsId !== e.sender.id) return null;
    clearTimeout(entry.timer);
    pendingConsolePayloads.delete(nonce);
    return entry.payload;
  });
  ipcMain.handle('enot-op:notify-logout', async (e) => {
    // Только основное окно консоли оператора (не гостевое окно сеанса, ревью P2-1)
    operatorGuard(e);
    const current = desktopAuth;
    setDesktopAuth(null);
    closeOperatorWindow();
    closeAllSessionWindows({ onlyOperator: true });
    if (current?.token) {
      await serverJson('POST', '/auth/logout', { token: current.token }).catch(() => {});
    }
    return { ok: true };
  });
  ipcMain.handle('enot-op:open-session-window', (e, payload) => {
    operatorGuard(e);
    return openOperatorSessionWindow(payload);
  });
  ipcMain.handle('enot-op:take-session-init', (e, nonce) => {
    sessionWindowGuard(e);
    if (typeof nonce !== 'string' || !nonce || nonce.length > 128) return null;
    const entry = pendingSessionPayloads.get(nonce);
    if (!entry || entry.ownerWebContentsId !== e.sender.id) return null;
    clearTimeout(entry.timer);
    pendingSessionPayloads.delete(nonce);
    return entry.payload;
  });
  ipcMain.handle('enot-op:set-title', (e, title) => {
    anyOperatorGuard(e);
    const target = BrowserWindow.fromWebContents(e.sender);
    if (target && !target.isDestroyed() && typeof title === 'string') {
      target.setTitle(title.trim().slice(0, 120) || 'EnotDesk');
    }
    return { ok: true };
  });
  ipcMain.handle('enot-op:close-session-window', (e) => {
    anyOperatorGuard(e);
    const target = BrowserWindow.fromWebContents(e.sender);
    if (target && !target.isDestroyed()) target.close();
    return { ok: true };
  });

  // Выбор языка интерфейса (R08.2): только известные локали, null снимает выбор.
  ipcMain.handle('enot:setLocale', (e, locale) => {
    guard(e);
    if (locale !== 'ru' && locale !== 'en' && locale !== null) throw new Error(t('error.badLocale'));
    settings.locale = locale;
    setLocale(locale); // словарные строки main держатся в одном языке с интерфейсом
    const saved = saveSettings();
    refreshTray();
    return { ...saved, locale: settings.locale };
  });

  ipcMain.handle('enot:setServerUrl', (e, url, opts = {}) => {
    guard(e);
    const allowInsecureHttp = opts?.allowInsecureHttp === true;
    const result = normalizeServerUrl(url, { allowInsecureHttp });
    if (!result.ok) {
      if (result.reason === 'https-required') {
        throw new Error('Для внешних адресов нужен HTTPS. Для тестового сервера включите галочку "Разрешить HTTP без шифрования".');
      }
      throw new Error('Некорректный адрес сервера');
    }
    if (api.hostSessionId && api.hostToken) {
      const old = api;
      old.request('session.end', { sessionId: old.hostSessionId, asHost: true }).catch(() => {});
    }
    settings.serverUrl = result.url;
    settings.allowInsecureHttp = allowInsecureHttp;
    const saved = saveSettings();
    api = makeApi();
    finishSignal();
    // окно оператора показывает страницу прежнего сервера — закрываем вместе с окнами сеансов
    if (operatorOrigin && operatorWindowUrls(settings.serverUrl)?.origin !== operatorOrigin) closeOperatorWindow();
    const nextOrigin = operatorWindowUrls(settings.serverUrl)?.origin ?? null;
    if (desktopAuth && desktopAuth.origin !== nextOrigin) setDesktopAuth(null);
    for (const entry of [...sessionWindows.values()]) {
      if (entry.origin !== nextOrigin && entry.win && !entry.win.isDestroyed()) entry.win.destroy();
    }
    return { ...saved, serverUrl: settings.serverUrl };
  });

  // Установка машины (службы агента) из работающего клиента (ADR 0029).
  // Привилегированную часть выполняет сам человек в окне UAC (Start-Process
  // -Verb RunAs): main только скачивает setup.exe для портативки, генерирует
  // install-скрипт (чистый генератор — client/lib/agent-install.mjs, тесты
  // agent-install.test.mjs), ждёт и разбирает журнал. Только упакованное
  // приложение, только Windows.
  async function installAgentServiceByCode(rawCode) {
    if (process.platform !== 'win32' || !app.isPackaged) return { ok: false, reason: 'unsupported' };
    const code = safeCode(rawCode);
    if (!code) return { ok: false, reason: 'bad-code' };
    const src = resolveInstallSource({ execPath: process.execPath, portableFile: process.env.PORTABLE_EXECUTABLE_FILE ?? '' });
    if (!src) return { ok: false, reason: 'unsupported' };
    const workRoot = installWorkRoot({ tempDir: app.getPath('temp'), systemRoot: process.env.SystemRoot });
    const work = fs.mkdtempSync(path.join(workRoot, 'enot-install-'));
    const jobPath = path.join(work, 'job.json');
    const resultName = `install-result-${crypto.randomBytes(12).toString('hex')}.txt`;
    const resultDir = path.win32.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'EnotDesk', 'install-results');
    const logPath = path.win32.join(resultDir, resultName);
    const psEsc = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const quoteWinArg = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
    const psExe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const runPs = (cmd) => new Promise((resolve) => {
      let codeOut = null;
      const child = nodeSpawn(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { windowsHide: true, timeout: 900_000 });
      child.on('close', (c) => { codeOut = c; resolve(codeOut); });
      child.on('error', () => resolve(null));
    });
    try {
      const programFiles = String(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files').replace(/\\+$/, '');
      const stdAppExe = `${programFiles}\\EnotDesk\\EnotDesk.exe`;
      let elevatedExe = src.mode === 'local' ? src.appExe : stdAppExe;
      if (src.mode === 'download') {
        if (!fs.existsSync(stdAppExe)) {
          if (!src.setupUrl) return { ok: false, reason: 'unsupported' };
          const sumsUrl = src.setupUrl.replace(/EnotDesk-Setup\.exe$/, 'checksums-sha256.txt');
          const sums = await (await fetch(sumsUrl, { redirect: 'follow' })).text();
          const expect = /([a-f0-9]{64})\s+\*?(?:\.\/)?EnotDesk-Setup\.exe/i.exec(sums)?.[1]?.toLowerCase();
          if (!expect) return { ok: false, reason: 'setup-verify' };
          const res = await fetch(src.setupUrl, { redirect: 'follow' });
          if (!res.ok) throw new Error(`setup HTTP ${res.status}`);
          const len = Number(res.headers.get('content-length') ?? 0);
          if (len > 600_000_000) throw new Error('setup too big');
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length < 50_000) throw new Error('setup too small');
          const actual = crypto.createHash('sha256').update(buf).digest('hex');
          if (actual !== expect) return { ok: false, reason: 'setup-verify' };
          const setupExe = path.join(work, 'EnotDesk-Setup.exe');
          fs.writeFileSync(setupExe, buf);
          await runPs(`Start-Process -FilePath ${psEsc(setupExe)} -ArgumentList ${psEsc('/S')} -Verb RunAs -Wait`);
          if (!fs.existsSync(stdAppExe)) return { ok: false, reason: 'install-failed', log: 'ENOT_INSTALL_RESULT=FAIL setup' };
        }
        elevatedExe = stdAppExe;
      }
      // 0C-6 + P1-5 + P1-6: никаких .cmd из user-writable %TEMP% под UAC; повышаем
      // только установленный бинарник из Program Files, каждый аргумент экранирован
      // двойными кавычками (PowerShell 5.1 корректно передаёт пути с пробелами), а
      // результат пишется повышенным процессом только в защищённый %ProgramData%\EnotDesk\install-results.
      const jobBytes = Buffer.from(JSON.stringify({
        serverUrl: settings.serverUrl,
        code,
        agentName: os.hostname(),
        appExe: elevatedExe,
      }), 'utf8');
      const jobSha256 = crypto.createHash('sha256').update(jobBytes).digest('hex');
      fs.writeFileSync(jobPath, jobBytes, { mode: 0o600 });
      const argString = [
        '--install-agent-service', '--job', jobPath, '--job-sha256', jobSha256, '--result', resultName,
      ].map(quoteWinArg).join(' ');
      const ps = `Start-Process -FilePath ${psEsc(elevatedExe)} -ArgumentList ${psEsc(argString)} -Verb RunAs -Wait`;
      const psExit = await runPs(ps);
      const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-4000) : '';
      if (!log) return { ok: false, reason: 'no-log', log: `powershell exit ${psExit ?? '?'}` };
      if (log.trimEnd().endsWith(INSTALL_RESULT_OK)) return { ok: true };
      return { ok: false, reason: 'install-failed', log };
    } catch (err) {
      return { ok: false, reason: 'install-failed', log: String(err?.message ?? err) };
    } finally {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* уже нет */ }
    }
  }

  ipcMain.handle('enot:installAgentService', async (e, payload = {}) => {
    guard(e);
    return installAgentServiceByCode(payload?.code);
  });

  // Волна 1: 1-клик постоянный доступ дома (создание личной машины + безопасная установка службы)
  ipcMain.handle('enot:setupHomeAgent', async (e) => {
    guard(e);
    if (process.platform !== 'win32' || !app.isPackaged) return { ok: false, reason: 'unsupported' };
    const urls = operatorWindowUrls(settings.serverUrl);
    if (!urls || !desktopAuth?.token || desktopAuth.origin !== urls.origin || desktopAuth.user?.role !== 'admin') {
      return { ok: false, reason: 'admin-required' };
    }
    const name = String(os.hostname() || 'My PC').trim().slice(0, 60) || 'My PC';
    const created = await serverJson('POST', '/machines', {
      token: desktopAuth.token,
      body: { name, group: '', reasonOptional: true },
    });
    if (created.status === 401) { setDesktopAuth(null); return { ok: false, reason: 'admin-required' }; }
    if (created.status !== 201 || !created.body?.code) {
      return { ok: false, reason: 'create-failed', log: created.message || `HTTP ${created.status}` };
    }
    return installAgentServiceByCode(created.body.code);
  });

  ipcMain.handle('enot:request', async (e, operation, payload) => {
    guard(e);
    if (typeof operation !== 'string') throw new Error('Некорректная операция');
    if (payload !== undefined && (payload === null || typeof payload !== 'object')) throw new Error('Некорректные данные запроса');
    const currentApi = api;
    // 0C-1: явный флаг forJoin от рендерера гарантирует autoApprovePassword: false
    if (operation === 'session.create' && payload?.forJoin === true) {
      nextSessionForJoin = true;
    }
    let result;
    try {
      result = await currentApi.request(operation, payload ?? {});
      // 0B-2: при редкой коллизии hostId на чужой ПК перегенерируем hostId+hostSecret один раз
      if (
        operation === 'session.create'
        && (result.status === 403 || result.status === 409)
        && ['host_id_mismatch', 'host_id_active'].includes(result.body?.error?.code)
      ) {
        settings.hostId = generateHostId();
        settings.hostSecret = generateHostSecret();
        lastHostToken = null;
        saveSettings();
        result = await currentApi.request(operation, payload ?? {});
      }
    } finally {
      if (operation === 'session.create') nextSessionForJoin = false;
    }
    // Помощь по ссылке без аккаунта: приглашение копируется в буфер как ссылка
    // на /operator#guest=… — помощник вставляет её в приложение или в браузер.
    if (operation === 'session.guest-invite' && result.status === 201) {
      if (api !== currentApi || currentApi.hostSessionId !== payload?.sessionId) return { status: 409 };
      const { invite, expiresAt } = result.body;
      const urls = operatorWindowUrls(settings.serverUrl);
      if (!urls || typeof invite !== 'string' || !GUEST_INVITE_RE.test(invite)) {
        throw new Error('Invalid guest invitation');
      }
      clipboard.writeText(urls.guest(invite));
      return { status: 201, body: { expiresAt } };
    }
    // Keep-awake на время помощи (тёмный экран/замороженный ввод на ночной
    // машине — приёмка 02.10): дисплей и система бодрствуют от создания сеанса
    // до его завершения; на не-Windows/без koffi — no-op внутри либы.
    if (operation === 'session.create' && result.status === 201) {
      lastHostToken = currentApi.hostToken ?? null;
      keepAwake.acquire();
    }
    // Тестовая сборка (ENOT_AUTO_SESSION): ID и пароль сеанса — в файл профиля,
    // чтобы автопрогон приёмки на стенде подключался без ручного ввода (ADR 0037).
    // В prod-релизах флага нет — файла нет.
    if (TEST_AUTO_SESSION && operation === 'session.create' && result.status === 201) {
      try {
        const report = { hostId: settings.hostId, sessionId: result.body?.sessionId ?? null, password: helpPassword, at: new Date().toISOString() };
        fs.writeFileSync(path.join(app.getPath('userData'), 'auto-session.json'), JSON.stringify(report), { mode: 0o600 });
      } catch (err) { bootLog.write('main', `auto-session: отчёт не записан: ${err?.message ?? err}`); }
    }
    if (operation === 'session.end') {
      keepAwake.release();
      // 0C-2: одноразовый пароль помощи немедленно ротируется при завершении сеанса
      rotateHelpPassword();
      lastHostToken = null;
    }
    // Ошибки HTTP приходят рендереру как {status, body:{error}} — честно, без выдуманных данных
    return result;
  });

  ipcMain.handle('enot:openSignal', (e, params) => {
    guard(e);
    // Окно ведёт сигналинг только клиента помощи: операторская сторона —
    // программа оператора с сервера в своём окне (ADR 0033, этап 3)
    if (!params || typeof params !== 'object' || params.role !== 'host') {
      throw new Error('Некорректные параметры сигналинга');
    }
    return startSignal(params);
  });

  // Статус показа экрана клиента помощи операторам — тем же сообщением, что статус
  // видео машины (machine-video): ждём системное окно Wayland, захват пошёл,
  // захват не удался, клиент скрыл экран. Только allowlist состояний и причин.
  ipcMain.handle('enot:captureStatus', (e, status) => {
    guard(e);
    const st = ['connecting', 'running', 'error', 'paused'].includes(status?.state) ? status.state : null;
    const reason = ['wayland-portal', 'capture-denied', 'host-hidden'].includes(status?.reason) ? status.reason : '';
    if (!st || !signal) return false;
    const wasPaused = hostStreamPaused;
    hostStreamPaused = st === 'paused';
    if (hostStreamPaused && !wasPaused) {
      // 0C-3: при скрытии экрана («пауза») гасим указку, отпускаем зажатые клавиши
      // и останавливаем слежение за буфером обмена до выхода из паузы
      clearAnnotateOverlay();
      nativeInput.end();
      if (clipWatchTimer) { clearInterval(clipWatchTimer); clipWatchTimer = null; }
    } else if (!hostStreamPaused && wasPaused) {
      // Перезасеваем echo-guard текущим буфером, чтобы скопированное в паузе не ушло наружу
      try { clipEchoGuard.seed(clipboard.readText()); } catch { /* буфер недоступен */ }
      if (clipWatchEnabled) startClipWatcher();
    }
    try { signal.sendMachineVideo({ state: st, ...(reason ? { reason } : {}) }); return true; } catch { return false; }
  });

  ipcMain.handle('enot:sendSignal', (e, message) => {
    guard(e);
    if (!signal) throw new Error('Сигнальное соединение закрыто');
    signal.sendSignal(message); // валидация ограниченного протокола внутри
    return { ok: true };
  });

  // file-link (v0.4.0): ссылка на файл в резервном релее counterpart-стороне
  ipcMain.handle('enot:sendFileLink', (e, link) => {
    guard(e);
    if (!signal) throw new Error('Сигнальное соединение закрыто');
    signal.sendFileLink(link ?? {});
    return { ok: true };
  });

  // Загрузка файла в резервный релей сервера: авторизация hostToken (не утекает
  // в рендерер); ответ {url, name, size} рендерер отправляет как file-link.
  ipcMain.handle('enot:relayUpload', async (e, { name, buffer }) => {
    guard(e);
    if (!api || !api.hostToken) throw new Error('Нет активного сеанса');
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (!bytes.length || bytes.length > 200 * 1024 * 1024) {
      throw new Error('Некорректный файл');
    }
    const base = new URL('/api/v1/relay', settings.serverUrl);
    const res = await fetch(base, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${api.hostToken}`,
        'content-type': 'application/octet-stream',
        // имя в шапке — percent-encoding: сервер делает decodeURIComponent;
        // кириллица сырыми байтами доезжала мокрей, % в имени терялся (F2)
        'x-file-name': encodeURIComponent(String(name ?? 'file').slice(0, 200)),
      },
      body: bytes,
      redirect: 'error',
    });
    const body = await res.json().catch(() => null);
    if (res.status !== 201 || !body?.url) throw new Error(body?.error?.message ?? 'Релей недоступен');
    return { url: body.url, name: body.name ?? name, size: body.size ?? bytes.length };
  });

  ipcMain.handle('enot:closeSignal', (e) => { guard(e); finishSignal(); return { ok: true }; });

  // systemPicked: на Wayland список — то, что человек уже выбрал в окне GNOME
  ipcMain.handle('enot:sources', async (e) => { guard(e); return { items: await listSources(), systemPicked: isWaylandSession() }; });

  ipcMain.handle('enot:selectSource', async (e, id) => {
    guard(e);
    if (typeof id !== 'string') throw new Error('Некорректный источник');
    return selectSource(id);
  });

  ipcMain.handle('enot:selectPrimaryScreen', async (e, opts) => { guard(e); return selectPrimaryScreen(opts); });

  ipcMain.handle('enot:permissions', (e) => { guard(e); return permissionsReport(); });

  ipcMain.handle('enot:input', (e, ev, opKey = 'primary') => {
    guard(e);
    // 0C-3: при скрытом экране инъекция ввода запрещена
    if (hostStreamPaused) return { ok: false, reason: 'screen-paused' };
    // Арбитраж (W-C4): ввод не-активного оператора отбрасывается ДО idle-таймера
    // и инъекции — таймер простоя считает только разрешённые события
    if (!inputArbiter.isAllowed(typeof opKey === 'string' && opKey ? opKey : 'primary')) {
      droppedInputCount += 1;
      const now = Date.now();
      if (now - droppedInputLoggedAt > 5000) { // счётчик без тел событий (в вводе бывают пароли)
        droppedInputLoggedAt = now;
        svcDiag.write('input', `отброшено событий не-активных операторов: ${droppedInputCount}`);
      }
      return { ok: false, reason: 'input-not-granted' };
    }
    lastInputAt = Date.now(); // разрешённая активность оператора сбрасывает таймер простоя
    // Ворота и диспетчер — main, по реальному WS-состоянию (см. input-pipeline.mjs)
    if (!selectedSource) return { ok: false, reason: 'no-source' };
    // Окно-источник живёт: его двигают/ресайзят/максимизируют во время сеанса —
    // актуализируем прямоугольник (не чаще раза в 500 мс), иначе ввод уходит по
    // устаревшему rect (ревью 28.09).
    if (selectedSource.hwnd) {
      const now = Date.now();
      if (now - windowRectAt > 500) {
        windowRectAt = now;
        const wr = nativeInput.windowRect(selectedSource.hwnd);
        if (wr) selectedSource.bounds = { width: wr.w, height: wr.h, originX: wr.x, originY: wr.y };
      }
    }
    return inputPipeline.handle(ev, selectedSource.bounds);
  });

  // Арбитраж ввода (W-C4): claim/release — от оператора по его input-каналу,
  // attach/drop — от рендерера host-стороны (operator-joined/left)
  ipcMain.handle('enot:input-claim', (e, opKey) => {
    guard(e);
    if (typeof opKey !== 'string' || !opKey) throw new Error('Некорректный оператор');
    inputArbiter.claim(opKey);
    return { ok: true };
  });
  ipcMain.handle('enot:input-release', (e, opKey) => {
    guard(e);
    if (typeof opKey !== 'string' || !opKey) throw new Error('Некорректный оператор');
    inputArbiter.release(opKey);
    return { ok: true };
  });
  // ADR 0035: передача ввода конкретному участнику и «только смотреть» —
  // тоже от оператора по его input-каналу; решает арбитр в main
  ipcMain.handle('enot:input-pass', (e, opKey, to) => {
    guard(e);
    if (typeof opKey !== 'string' || !opKey || typeof to !== 'string' || !to || to.length > 128) throw new Error('Некорректный оператор');
    inputArbiter.pass(opKey, to);
    return { ok: true };
  });
  ipcMain.handle('enot:input-view-only', (e, opKey, on) => {
    guard(e);
    if (typeof opKey !== 'string' || !opKey || typeof on !== 'boolean') throw new Error('Некорректный оператор');
    inputArbiter.setViewOnly(opKey, on);
    return { ok: true };
  });
  ipcMain.handle('enot:input-attach', (e, claimId) => {
    guard(e);
    if (typeof claimId !== 'string' || !claimId) throw new Error('Некорректный оператор');
    inputArbiter.attach(claimId);
    return { ok: true };
  });
  ipcMain.handle('enot:input-drop', (e, claimId) => {
    guard(e);
    if (typeof claimId !== 'string' || !claimId) throw new Error('Некорректный оператор');
    inputArbiter.drop(claimId);
    annotateLimiter.drop(claimId);
    return { ok: true };
  });

  ipcMain.handle('enot:copy', (e, text, opts) => {
    guard(e);
    if (typeof text !== 'string') return { ok: false, error: 'Некорректный текст' };
    // 0C-3: пока экран скрыт хостом, удалённая запись в буфер обмена заблокирована
    if (opts?.fromRemote && hostStreamPaused) return { ok: false, reason: 'screen-paused' };
    try {
      clipboard.writeText(text);
      if (opts?.fromRemote) clipEchoGuard.markIncoming(text);
      else clipEchoGuard.seed(text);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Буфер обмена недоступен: ${err.message}` };
    }
  });

  ipcMain.handle('enot:clipWatch', (e, enabled) => {
    guard(e);
    const on = Boolean(enabled);
    if (!on) {
      stopClipWatcher();
      return { ok: true, watching: false };
    }
    clipWatchEnabled = true;
    startClipWatcher();
    return { ok: true, watching: true };
  });

  ipcMain.handle('enot:annotate', (e, rawPayload, meta) => {
    guard(e);
    if (!gate.isOpen() || signalRole !== 'host') return { ok: false, reason: 'session-not-open' };
    if (hostStreamPaused) return { ok: false, reason: 'screen-paused' };
    if (selectedSource?.hwnd) return { ok: false, reason: 'annotate-unsupported' };
    const msg = parseAnnotateMessage(rawPayload);
    if (!msg) return { ok: false, reason: 'bad-annotate' };
    const sender = typeof meta?.sender === 'string' && meta.sender ? meta.sender.slice(0, 64) : 'primary';
    const author = typeof meta?.author === 'string' ? meta.author.slice(0, 60) : '';
    if (!annotateLimiter.allow(sender, msg)) return { ok: true, throttled: true };
    if (msg.action === 'clear') {
      clearAnnotateOverlay();
      return { ok: true };
    }
    const overlay = createAnnotateOverlay();
    if (!overlay) return { ok: false, reason: 'no-displays' };
    annotateSeq += 1;
    const seq = annotateSeq;
    syncAnnotateOverlayBounds();
    if (!overlay.isVisible()) {
      try { overlay.showInactive(); } catch { /* best-effort */ }
    }
    const packet = { msg, sender, author, seq };
    if (annotateOverlayLoaded && !overlay.isDestroyed()) {
      overlay.webContents.send('enot:annotate-event', packet);
    } else {
      if (annotateOverlayQueue.length > 64) annotateOverlayQueue.shift();
      annotateOverlayQueue.push(packet);
    }
    return { ok: true };
  });

  ipcMain.handle('enot:annotateClear', (e) => {
    guard(e);
    clearAnnotateOverlay();
    return { ok: true };
  });

  ipcMain.on('enot:annotate-idle', (e, seq) => {
    if (!annotateOverlayWin || annotateOverlayWin.isDestroyed() || e.sender !== annotateOverlayWin.webContents) return;
    if (typeof seq !== 'number' || seq !== annotateSeq) return;
    try { annotateOverlayWin.hide(); } catch { /* уже скрыто */ }
  });

  ipcMain.handle('enot:runDiagnostics', async (e) => {
    guard(e);
    return runDiagnosticsSnapshot();
  });

  // Волна 4: прозрачное SHA-256 самообновление (primary сервер → GitHub Releases, SEC-010 подтверждение).
  ipcMain.handle('enot:checkSelfUpdate', async (e) => {
    guard(e);
    const currentVersion = app.isPackaged ? app.getVersion() : pkg.version;
    return checkManifestUpdate({
      currentVersion,
      platform: process.platform,
      arch: process.arch,
      serverUrl: settings.serverUrl,
      allowHttpPrimary: settings.allowInsecureHttp === true,
    });
  });

  ipcMain.handle('enot:installUpdate', async (e) => {
    guard(e);
    if (gate.isOpen()) return { ok: false, reason: 'session-active' };
    const currentVersion = app.isPackaged ? app.getVersion() : pkg.version;
    const info = await checkManifestUpdate({
      currentVersion,
      platform: process.platform,
      arch: process.arch,
      serverUrl: settings.serverUrl,
      allowHttpPrimary: settings.allowInsecureHttp === true,
    });
    if (!info.ok) return { ok: false, reason: info.reason || 'manifest-unreachable' };
    if (!info.update) return { ok: true, mode: 'up-to-date', version: info.version };

    // SEC-010: явное подтверждение пользователем перед скачиванием и установкой
    let confirmed = false;
    try {
      const dlg = await dialog.showMessageBox(win, {
        type: 'info',
        message: t('update.installAsk', { version: info.version }),
        buttons: [t('update.installConfirm'), t('update.installLater')],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      confirmed = dlg.response === 0;
    } catch { /* диалог недоступен — остаёмся на отмене */ }
    if (!confirmed) return { ok: false, canceled: true };

    if (process.platform === 'win32' && activeUpdater && updateOnQuitVersion) {
      updateOnQuitVersion = info.version;
      app.quit();
      return { ok: true, mode: 'win-updater', version: info.version };
    }

    const dl = await downloadAndVerifyUpdate({
      baseUrl: info.baseUrl,
      entry: info.entry,
      allowHttp: info.allowHttp === true,
    });
    if (!dl.ok) return { ok: false, reason: dl.reason || 'sha256-mismatch' };

    if (process.platform === 'win32') {
      await shell.openPath(dl.filePath);
      return { ok: true, mode: 'opened-installer', version: info.version, filePath: dl.filePath };
    }
    const applied = await applyDownloadedUpdate({
      platform: process.platform,
      filePath: dl.filePath,
      execPath: process.execPath,
      openPath: (p) => shell.openPath(p),
      copyClipboard: (cmd) => clipboard.writeText(cmd),
    });
    return { ...applied, version: info.version };
  });

  ipcMain.handle('enot:exportDiagnostics', async (e, reportText) => {
    guard(e);
    const body = typeof reportText === 'string' ? reportText.slice(0, 256 * 1024) : '';
    if (!body) return { ok: false, error: 'empty-report' };
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    const parent = win && !win.isDestroyed() ? win : undefined;
    const picked = await dialog.showSaveDialog(parent, {
      title: t('diag.exportTitle'),
      defaultPath: path.join(app.getPath('desktop'), `enotdesk-diagnostics-${stamp}.txt`),
      filters: [{ name: 'Text', extensions: ['txt', 'log'] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const tmp = `${picked.filePath}.tmp.${process.pid}`;
    try {
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, picked.filePath);
      return { ok: true, savedPath: picked.filePath };
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ok */ }
      return { ok: false, error: String(err?.message ?? err) };
    }
  });

  // One-click (R04): репорт {sessionId,password} на hub идёт из main — CSP
  // рендерера (connect-src 'self' file:) не пускает fetch на чужой origin.
  // reportJoin сам валидирует вход и шлёт строго {sessionId,password};
  // hostToken не покидает main (interfaces.md).
  ipcMain.handle('enot:joinReport', (e, server, token, creds) => {
    guard(e);
    const curOrigin = operatorWindowUrls(settings.serverUrl)?.origin ?? null;
    const reqOrigin = operatorWindowUrls(server)?.origin ?? null;
    if (!curOrigin || reqOrigin !== curOrigin) throw new Error('Несовпадение адреса сервера для join');
    return reportJoin(server, token, creds ?? {}, fetch);
  });

  // Версия клиента в рендерер: живая диагностика (текст ошибки захвата несёт её,
  // чтобы со скриншота было видно, какая сборка установлена). В dev Electron
  // отдаёт свою версию — показываем версию продукта, как в getSettings.
  ipcMain.handle('enot:appVersion', (e) => { guard(e); return app.isPackaged ? app.getVersion() : (pkg.version ?? '?'); });
}

function createWindow() {
  bootLog.write('win', 'создаётся главное окно');
  win = new BrowserWindow({
    // Компактное разделённое окно A+B (ADR 0042): на старте только «Этот компьютер»,
    // переключение на «Подключиться» верхним сегментом; Ночной и Дневной режимы.
    width: 520,
    height: 660,
    useContentSize: true,
    minWidth: 460,
    minHeight: 580,
    title: 'EnotDesk',
    backgroundColor: themeBg(effectiveTheme()),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (SMOKE) win.webContents.on('console-message', (_e, level, message, line, source) => {
    console.log(`SMOKE console[${level}] ${source}:${line} ${message}`);
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  // Запросы разрешений (SEC-004, одна default-session на все окна, включая мост):
  // разрешены запись санитизированного буфера, полноэкранный режим и захват
  // экрана — но только когда источник уже выбран в рамках сеанса
  // (selectedSource ставит selectPrimaryScreen/selectSource).
  // ВАЖНО (ревью GLM-5.3, подтверждено прогонами и исходниками Electron 44):
  // getDisplayMedia приходит сюда со строкой 'media' (общий медиа-путь
  // RequestMediaAccessPermission), а не 'display-capture' — та строка живёт
  // только в Permissions API (navigator.permissions.query). Без ветки 'media'
  // хендлер отклонял захват: NotAllowedError на любой ОС, всегда.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (permission === 'media' || permission === 'display-capture') {
      // 'media' без уточнения покрывает и getUserMedia: разрешаем только видео-захват
      const mt = details?.mediaTypes;
      if (Array.isArray(mt) && mt.some((t) => t !== 'video')) return callback(false);
      return callback(Boolean(selectedSource));
    }
    callback(permission === 'clipboard-sanitized-write' || permission === 'fullscreen');
  });
  // Синхронные проверки (navigator.permissions.query и подобные пути) — та же политика
  session.defaultSession.setPermissionCheckHandler((_wc, permission, _origin) => {
    if (permission === 'media' || permission === 'display-capture') {
      return Boolean(selectedSource);
    }
    return permission === 'clipboard-sanitized-write' || permission === 'fullscreen';
  });

  // Контекстное меню текстовых полей: копировать/вставить/выделить — без IPC
  win.webContents.on('context-menu', (_e, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { label: t('menu.copy'), role: 'copy', enabled: params.editFlags.canCopy },
      { label: t('menu.paste'), role: 'paste', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { label: t('menu.selectAll'), role: 'selectAll' },
    ]).popup({ window: win });
  });

  // Захват через задокументированный путь: setDisplayMediaRequestHandler.
  configureDisplayMediaHandler(false);

  // Принятые файлы: системный диалог «Сохранить как» (решение владельца, v0.4.0) —
  // получатель сам выбирает место; отмена диалога отменяет загрузку.
  session.defaultSession.on('will-download', (_event, item, _webContents) => {
    if (win) {
      dialog.showSaveDialog(win, {
        title: item.getFilename(),
        defaultPath: item.getFilename(),
      }).then(({ canceled, filePath }) => {
        if (!canceled && filePath) item.setSavePath(filePath);
        else item.cancel();
      });
    } else {
      item.cancel();
    }
  });

  // Страховка пустого окна (приёмка R-1, 21.12): у установленной копии при первом запуске
  // окно 11 минут оставалось пустым без единого события — ни did-finish-load, ни краша
  // рендерера, поэтому «окно не молчит» ниже молчало тоже. Если страница не загрузилась за
  // WINDOW_LOAD_TIMEOUT_MS — одна повторная загрузка; не вышло и во второй раз — системный
  // диалог вместо пустого окна. В смоук-режиме выключено: там своя проверка загрузки.
  let loadWatch = null;
  let loadRetried = false;
  const loadMainPage = () => win.loadFile(path.join(import.meta.dirname, 'renderer', 'index.html'))
    .catch(() => { /* did-fail-load уже сообщил */ });
  const armLoadWatch = () => {
    clearTimeout(loadWatch);
    loadWatch = null;
    if (SMOKE) return;
    loadWatch = setTimeout(() => {
      loadWatch = null;
      if (win.isDestroyed() || winLoaded) return;
      const line = `страница не загрузилась за ${WINDOW_LOAD_TIMEOUT_MS / 1000} с (${loadRetried ? 'повторно' : 'в первый раз'})`;
      svcDiag.write('win', line);
      bootLog.write('win', line);
      if (!loadRetried) {
        loadRetried = true;
        loadMainPage(); // незавершённая загрузка прервётся самой (did-fail-load ERR_ABORTED)
        armLoadWatch();
        return;
      }
      loadRetried = false; // после решения человека счёт автоперезагрузок начинается заново
      void offerReloadAfterCrash(win, 'crash.host.empty.message', 'crash.host.empty.detail', () => {
        loadMainPage();
        armLoadWatch();
      });
    }, WINDOW_LOAD_TIMEOUT_MS);
  };

  win.on('minimize', () => { svcDiag.write('win', 'minimize'); });
  win.on('restore', () => { svcDiag.write('win', 'restore'); });
  win.on('closed', () => { clearTimeout(loadWatch); clearDisplaysDebounce(); win = null; winLoaded = false; desktopAuth = null; stopClipWatcher(); destroyAnnotateOverlay(); closeOperatorWindow({ closeSessions: true }); });
  // A-6: сервер узнаёт о закрытии сразу, не дожидаясь разбора окон (startHostRevoke)
  win.on('close', () => { void startHostRevoke(); });
  // «Окно не молчит» (лаба 05.10): packaged-отказ рендерера раньше был немым —
  // пустое окно без единой строки в логах, дефект искали неделю. Все жизненные
  // события главного окна идут в svc-diag; краш рендерера — один честный
  // автоперезапуск страницы, повторный краш — системный диалог вместо тёмного окна.
  let rendererReloaded = false;
  win.webContents.on('render-process-gone', (e, details) => {
    svcDiag.write('win', `render-process-gone ${JSON.stringify(details)}`);
    bootLog.write('win', `render-process-gone ${JSON.stringify(details)}`);
    console.error('render-process-gone:', JSON.stringify(details));
    if (win.isDestroyed()) return;
    if (!rendererReloaded) {
      rendererReloaded = true;
      svcDiag.write('win', 'auto-reload после краша рендерера');
      bootLog.write('win', 'auto-reload после краша рендерера');
      win.webContents.reload();
      return;
    }
    // автоперезапуск уже был и не помог — человек выбирает: перезагрузить или закрыть
    svcDiag.write('win', 'повторный краш рендерера — диалог');
    bootLog.write('win', 'повторный краш рендерера — диалог');
    rendererReloaded = false; // после решения человека счёт автоперезапусков начинается заново
    void offerReloadAfterCrash(win, 'crash.host.message', 'crash.host.detail', () => {
      if (!win.isDestroyed()) win.webContents.reload();
    });
  });
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (!isMain) return; // ошибки подресурсов не убивают страницу
    svcDiag.write('win', `did-fail-load ${code} ${desc} ${url}`);
    bootLog.write('win', `did-fail-load ${code} ${desc} ${url}`);
    console.error('did-fail-load:', code, desc, url);
  });
  win.webContents.on('preload-error', (e, p, err) => {
    svcDiag.write('win', `preload-error ${p} ${err}`);
    bootLog.write('win', `preload-error ${p} ${err}`);
    console.error('preload-error:', p, err);
  });
  win.webContents.on('unresponsive', () => { svcDiag.write('win', 'unresponsive'); bootLog.write('win', 'unresponsive'); });
  win.webContents.on('responsive', () => { svcDiag.write('win', 'responsive'); bootLog.write('win', 'responsive'); });
  // Join-ссылка, пришедшая до загрузки страницы, уходит рендереру, когда
  // слушатели (client-view) уже установлены (R04)
  win.webContents.on('did-finish-load', () => {
    winLoaded = true;
    clearTimeout(loadWatch); // страница пришла — страховка пустого окна больше не нужна
    loadWatch = null;
    bootMarks.loaded ??= Math.round(performance.now());
    bootLog.write('win', 'страница загружена');
    flushPendingJoin();
    // Тестовая сборка (ENOT_AUTO_SESSION): сеанс создаётся сам при старте —
    // ID/пароль стабильны, пока процесс жив (рендерер гвардит двойной старт),
    // новые — при перезапуске. Рендерер не делает join-report без server/token.
    if (TEST_AUTO_SESSION) sendToRenderer('enot:onJoinStart', {});
  });
  loadMainPage();
  armLoadWatch();
}

// Скрытый renderer-мост RTC терминала (R09): по approved (rtc()) создаётся
// невидимое BrowserWindow со страницей client/agent-bridge/, где есть нативный
// RTCPeerConnection. Offer/answer/ICE и данные DataChannel релеются по
// фиксированным IPC-каналам (BRIDGE_IPC) через createBridgeRelay. Мост живёт
// только внутри сеанса: pcLike.close() на ended/stop; краш страницы не роняет
// агента — терминал честно закрывается (relay.destroy → onclose канала).
function createAgentRtc({ fetchIceServers, videoForward = null, agentDisplayState = null } = {}) {
  return () => {
    let win = null;
    let relay = null;
    const ipcHandlers = [];
    const listAgentDisplays = async () => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
        const allDisplays = screen.getAllDisplays();
        const primary = allDisplays.length ? screen.getPrimaryDisplay() : null;
        return sources.map((src, idx) => {
          const disp = allDisplays.find((d) => String(d.id) === String(src.display_id)) ?? primary ?? allDisplays[0];
          const b = disp ? displayBounds(disp, process.platform) : null;
          return {
            id: src.id,
            displayId: String(src.display_id ?? ''),
            name: src.name || String(idx + 1),
            width: b?.width ?? 0,
            height: b?.height ?? 0,
            originX: b?.originX ?? 0,
            originY: b?.originY ?? 0,
            primary: Boolean(primary && disp && disp.id === primary.id),
            source: src,
          };
        });
      } catch {
        return [];
      }
    };
    if (BRIDGE_CAPTURE) {
      session.defaultSession.setDisplayMediaRequestHandler((_opts, callback) => {
        listAgentDisplays()
          .then((items) => {
            if (!items.length) { callback({}); return; }
            const wantedId = agentDisplayState?.activeId;
            const chosen = (wantedId ? items.find((d) => d.id === wantedId) : null)
              ?? items.find((d) => d.primary)
              ?? items[0];
            if (agentDisplayState && chosen) {
              agentDisplayState.activeId = chosen.id;
              agentDisplayState.bounds = {
                width: chosen.width,
                height: chosen.height,
                originX: chosen.originX,
                originY: chosen.originY,
              };
            }
            callback({ video: chosen.source });
          })
          .catch(() => callback({}));
      }, { useSystemPicker: false });
    }
    const cleanup = () => {
      if (agentDisplayState) agentDisplayState.sendVideoMode = null;
      for (const [channel, handler] of ipcHandlers.splice(0)) ipcMain.removeListener(channel, handler);
      if (win) {
        const w = win;
        win = null;
        try { w.destroy(); } catch { /* уже мёртв */ }
      }
    };
    try {
      win = new BrowserWindow({
        show: false,
        webPreferences: {
          preload: path.join(import.meta.dirname, 'agent-bridge', 'preload.cjs'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
    } catch (e) {
      console.error(`[enotdesk-agent] мост RTC недоступен: ${e.message}`);
      bootLog.write('bridge', `мост RTC недоступен: ${e.message}`);
      return null;
    }
    bootLog.write('bridge', 'мост RTC создан (скрытое окно)');
    videoForward?.setGdm?.(null); // новый мост — захват ещё не стартовал
    win.on('closed', () => { win = null; });
    // Тот же контур, что у главного окна (SEC-003): мост не открывает окна
    // и не навигируется — страница фиксированная (client/agent-bridge/page.html).
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    relay = createBridgeRelay({
      send: (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); },
      onClosed: cleanup,
      // TURN для pc терминала (R09): релей запросит конфиг один раз до первого
      // offer; сбой/пусто — релей сам честно деградирует в iceServers:[] (по LAN).
      fetchIceServers,
      log: console,
    });
    // Кадры видео-хелпера (ADR 0027) идут только в мост текущего сеанса;
    // videoForward (см. startAgentMode) знает актуальный relay.
    videoForward?.setRelay?.((channel, payload) => relay.sendToBridge(channel, payload));
    // отправитель — только наше окно: чужие ipc-посылки не проходят
    for (const channel of Object.values(BRIDGE_IPC)) {
      const handler = (e, payload) => {
        if (win && !win.isDestroyed() && e.sender === win.webContents) relay.handleMessage(channel, payload);
      };
      ipcMain.on(channel, handler);
      ipcHandlers.push([channel, handler]);
    }
    // Статус Linux-захвата моста (ADR 0031): honest running/unavailable — в
    // svc-diag; мост никогда не фейкает кадры, недоступность видит оператор.
    {
      const handler = (e, payload) => {
        if (win && !win.isDestroyed() && e.sender === win.webContents) {
          svcDiag.write('video', `gdm ${payload?.state ?? '?'}${payload?.reason ? ` (${payload.reason})` : ''}`);
          videoForward?.setGdm?.({ state: payload?.state, reason: payload?.reason });
        }
      };
      ipcMain.on('enot:bridge-gdm', handler);
      ipcHandlers.push(['enot:bridge-gdm', handler]);
    }
    win.webContents.on('did-finish-load', () => {
      relay.markReady(); // мост готов получать offer
      // ADR 0031/0038 + Волна 2: включаем захват в мосту (gdm) и отдаём список дисплеев
      if (BRIDGE_CAPTURE) {
        const sendMode = (payload) => {
          if (win && !win.isDestroyed()) win.webContents.send('enot:video-mode', payload);
        };
        if (agentDisplayState) {
          agentDisplayState.sendVideoMode = sendMode;
          agentDisplayState.listDisplays = listAgentDisplays;
        }
        listAgentDisplays().then((items) => {
          const primary = items.find((d) => d.primary) ?? items[0];
          if (agentDisplayState && primary && !agentDisplayState.activeId) {
            agentDisplayState.activeId = primary.id;
            agentDisplayState.bounds = {
              width: primary.width, height: primary.height,
              originX: primary.originX, originY: primary.originY,
            };
          }
          sendMode({
            gdm: true,
            activeId: agentDisplayState?.activeId ?? primary?.id ?? null,
            displays: items.map(({ id, name, width, height, primary: isP }) => ({
              id, name, width, height, ...(isP ? { primary: true } : {}),
            })),
          });
        }).catch(() => sendMode({ gdm: true }));
      }
    });
    win.webContents.on('render-process-gone', () => {
      console.warn('[enotdesk-agent] мост RTC упал — терминал честно закрывается');
      bootLog.write('bridge', 'мост RTC упал (render-process-gone)');
      relay.destroy();
    });
    win.loadFile(path.join(import.meta.dirname, 'agent-bridge', 'page.html')).catch((e) => {
      console.error(`[enotdesk-agent] страница моста не загрузилась: ${e.message}`);
      relay.destroy();
    });
    // W-C2 (волна C): релей держит N pc (Map<op>) — агенту нужен сам relay
    // (getPcLike(op)/closeOp(op)/ops()); pcLike-поле остаётся для легаси-шим.
    return relay;
  };
}

// Инвентарь машины (R06): честный сбор — что собрать не удалось, поле просто
// отсутствует, фейков нет. statfs даёт свободное место на томе профиля
// (Node/Electron умеют его на всех трёх ОС; при отказе — поле без диска).
async function collectInventory() {
  const inventory = {
    os: process.platform,
    appVersion: app.isPackaged ? app.getVersion() : pkg.version,
    uptimeSec: Math.floor(process.uptime()),
  };
  try {
    const st = await fs.promises.statfs(app.getPath('userData'));
    inventory.diskFreeGb = Math.round(((st.bavail * st.bsize) / 1e9) * 100) / 100;
  } catch { /* statfs недоступен на этом томе/платформе — поле честно отсутствует */ }
  // WoL (v0.6): MAC'и и локальные IPv4 — курьерам magic packet и выбору соседей.
  // Сервер санитизирует allowlist'ом (≤8×60, мусор выкидывается поэлементно).
  try {
    const macs = new Set();
    const localIps = new Set();
    for (const list of Object.values(os.networkInterfaces())) {
      for (const i of list ?? []) {
        if (i.mac && i.mac !== '00:00:00:00:00:00') macs.add(i.mac.toUpperCase());
        if (i.family === 'IPv4' && !i.internal) localIps.add(i.address);
      }
    }
    if (macs.size) inventory.macs = [...macs];
    if (localIps.size) inventory.localIps = [...localIps];
  } catch { /* networkInterfaces недоступен — поля честно отсутствуют, WoL не обещаем */ }
  return inventory;
}

// Агент-служба (EDESK_AGENT=1): тот же цикл, что у клиента-помощника, но без
// окна и рендерера. Токен машины — файл в отдельном agent-профиле (0600),
// в рендерер не попадает никогда — рендерера нет. Логи честные, в stdout.
function startAgentMode() {
  const tokenPath = path.join(app.getPath('userData'), 'agent-token.json');
  const tokenStore = {
    load() {
      try {
        const raw = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
        return typeof raw?.token === 'string' && raw.token ? raw.token : null;
      } catch { return null; } // первый старт — токена ещё нет
    },
    save(token) {
      fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
      // Атомарная запись (ACCEPTANCE P3): temp-файл 0600 + rename, чтобы сбой питания не обнулил токен.
      const tmp = `${tokenPath}.tmp.${process.pid}`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ token }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, tokenPath);
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ok */ }
        throw err;
      }
    },
    clear() {
      try { fs.rmSync(tokenPath, { force: true }); } catch { /* не было — не страшно */ }
    },
  };
  const agentApi = createAgentApi({ baseUrl: settings.serverUrl });

  // Видео-хелпер (ADR 0027, v0.6): спавн в консольном сеансе + pipe → мост.
  // Хелпер есть только в упакованной сборке (extraResources); в dev честно
  // spawn-bad-exe → machine-сеанс живёт без видео.
  // Релей кадров в мост текущего сеанса: setRelay вызывается из createAgentRtc
  // при открытии RTC (v0.6 fix ревью GLM-5.3 — раньше метода не существовало и
  // каждый кадр молча терялся).
  const videoForward = {
    relay: null,
    setRelay(fn) { this.relay = fn; },
  };
  const videoStatusCb = { fn: null };
  // ADR 0031: на Linux видео даёт мост (getDisplayMedia) — оператору уходит
  // его реальный статус захвата; createAgentRtc передаёт сюда состояние моста.
  const gdmVideo = BRIDGE_CAPTURE;
  let gdmState = null;
  videoForward.setGdm = (payload) => {
    gdmState = payload;
    const s = gdmVideoStatus(payload);
    if (s) videoStatusCb.fn?.(s);
  };
  let spawnKoffi;
  try { spawnKoffi = createRequire(import.meta.url)('koffi'); } catch { spawnKoffi = null; } // честный spawn-koffi-unavailable
  // Портативная сборка самораспаковывается в %TEMP%\<случай>\ с SYSTEM-only ACL
  // на файлах: CreateProcessAsUserW от консольного пользователя не может даже
  // прочитать exe хелпера (этап 4, 06.10 — «Access is denied» воспроизведён).
  // Копируем хелпер в ProgramData (Users получают RX по наследованию) и спавним
  // оттуда. При установке NSIS (Program Files) путь уже доступен — копия не
  // нужна. Копия не удалась — честно отдаём исходный путь: спавн отчитает отказ.
  let helperExe = app.isPackaged ? path.join(process.resourcesPath, 'enotdesk-video.exe') : '';
  // ADR 0036: от SYSTEM — только из Program Files (защищённая папка), без копии;
  // иначе прежний путь — токен пользователя и копия в ProgramData.
  const launchPlan = helperLaunchPlan({
    platform: process.platform,
    helperExe,
    programFiles: process.env.ProgramW6432 || process.env.ProgramFiles,
    envToken: process.env.ENOT_VIDEO_TOKEN,
    pathApi: path.win32,
  });
  svcDiag.write('video', `helper token: ${launchPlan.tokenMode}`);
  if (process.platform === 'win32' && helperExe && launchPlan.copyToProgramData) {
    // 0C-6: если ACL ProgramData\EnotDesk не прошёл — fail-closed, не копируем и не запускаем хелпер оттуда
    const aclReady = process.env.EDESK_PROGRAMDATA_UNSAFE !== '1' && secureProgramDataDir().ok;
    if (!aclReady) {
      svcDiag.write('video', 'ProgramData\\EnotDesk ACL не подтверждён — запуск хелпера из ProgramData отклонён');
      helperExe = '';
    } else {
      try {
        const helperDir = path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'EnotDesk', 'helper');
        fs.mkdirSync(helperDir, { recursive: true });
        const dst = path.join(helperDir, 'enotdesk-video.exe');
        if (!isPlainFile(dst)) throw new Error('untrusted-helper-dst');
        const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest();
        const same = (() => { try { return sha(dst).equals(sha(helperExe)); } catch { return false; } })();
        if (!same) fs.copyFileSync(helperExe, dst);
        helperExe = dst;
        svcDiag.write('video', `helper path: ${dst}`);
      } catch (e) {
        svcDiag.write('video', `helper copy failed (${e.message}) — пробуем исходный путь`);
      }
    }
  }
  // B2.1 (волна 0.6.19): вне Windows хелпера нет, а Linux-захвата в продукте
  // не существует (мост рисует только кадры Windows-хелпера). Раньше на Linux
  // createSessionSpawner падал на koffi.load('kernel32.dll') и оператор видел
  // бессмысленный spawn-native-unavailable. Честное ограничение: videoHost не
  // строится вовсе, start() сразу репортит video-unsupported-platform.
  const videoSupported = process.platform === 'win32';
  let videoHost = null;
  if (videoSupported) {
    videoHost = createVideoHost({
      // Токен и argv строит сам videoHost на каждый start() (аудит 15.10 P2-2:
      // переиспользуемый argv-токен живёт весь lifetime агента — одноразовый
      // по контракту README хелпера). argv нужен: DETACHED-спавн не имеет stdin,
      // командная строка видна только процессам того же пользователя.
      spawner: createSessionSpawner({
        koffi: spawnKoffi,
        // ADR 0036: хелпер — от SYSTEM в консольном сеансе (видит экран входа и
        // блокировки, работает без вошедшего пользователя), если exe в Program
        // Files; ENOT_VIDEO_TOKEN=user — прежний токен пользователя (выключатель)
        tokenMode: launchPlan.tokenMode,
        log: { warn: (...a) => { console.warn(...a); svcDiag.write('video', a.map(String).join(' ')); } },
      }),
      netFactory: (p) => net.connect(p),
      // Абсолютный путь (ревью безопасности 22.10, P3-1): голое имя искалось бы по PATH.
      killer: (pid) => { nodeSpawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true }); },
      exePath: helperExe,
      log: { warn: (...a) => { console.warn(...a); svcDiag.write('video', a.map(String).join(' ')); } },
      onFrame: (jpeg) => videoForward.relay?.(BRIDGE_IPC.VIDEO_FRAME, jpeg),
      onStatus: (s) => videoStatusCb.fn?.(s),
    });
  }
  // Контракт для agent.mjs (deps.video): жизненный цикл, ввод, статусы.
  // W2 + Волна 2: видеопрофили — оператор шлёт {type:'video-profile',profile,fps?}
  // или {quality:'high|medium|low'}, хост маппит через parseVideoProfileCommand.
  const video = {
    bind: () => {}, // relay привязывается в createAgentRtc (videoForward.setRelay)
    start: () => {
      if (!videoHost && gdmVideo) {
        // мост ещё не отчитался — «запускается»; running/unavailable придут от моста
        const s = gdmVideoStatus(gdmState) ?? { state: 'connecting' };
        videoStatusCb.fn?.(s);
        return s;
      }
      if (!videoHost) {
        const s = { state: 'error', reason: 'video-unsupported-platform' };
        videoStatusCb.fn?.(s);
        return s;
      }
      return videoHost.start();
    },
    stop: () => videoHost?.stop(),
    // R5-01: отпустить всё, что хелпер нажал и не отпустил (канал ввода
    // оператора оборвался, управление перешло другому). Список нажатого ведёт
    // сам хелпер — агент только просит.
    releaseInput: () => videoHost?.sendCommand({ cmd: 'release' }),
    sendCommand: (obj) => videoHost?.sendCommand(obj),
    sendInput: (raw) => videoHost?.sendCommand({ cmd: 'input', raw }),
    handleInputChannel: (ch) => {
      if (!videoHost) return; // платформа без видео: каналы честно игнорируются
      const reply = (obj) => {
        try { if (typeof ch.send === 'function') ch.send(JSON.stringify(obj)); } catch { /* канал закрывается */ }
      };
      ch.onmessage = (m) => {
        if (typeof m?.data !== 'string') return;
        let ev;
        try { ev = JSON.parse(m.data); } catch { return; }
        // События ввода не журналируются вовсе (волна 1.0.1): в JSON бывают пароли,
        // набираемые оператором на удалённой машине, а запись на каждое движение
        // мыши — лишняя работа (аудит 12.10 P3 оставлял в svc-diag тип события)
        // privacy MVP: управление дисплеем через тот же канал (v0.6)
        if (ev?.display === 'off' || ev?.display === 'on') {
          const ok = videoHost.sendCommand({ cmd: ev.display === 'off' ? 'sleep' : 'wake' });
          reply({ type: 'action-result', action: 'display', ok, ...(ok ? {} : { reason: 'helper-not-ready' }) });
          return;
        }
        // Ctrl+Alt+Del (SendSAS) и блокировка экрана в консольной сессии Windows
        if (ev?.cmd === 'sas' || ev?.cmd === 'lock') {
          const ok = videoHost.sendCommand({ cmd: ev.cmd });
          reply({ type: 'action-result', action: ev.cmd, ok, ...(ok ? {} : { reason: 'helper-not-ready' }) });
          return;
        }
        // Блокировка локального ввода пользователя за удалённым ПК (BlockInput)
        if (typeof ev?.blockInput === 'boolean') {
          const ok = videoHost.sendCommand({ cmd: 'block-input', enabled: ev.blockInput });
          reply({
            type: 'action-result', action: 'block-input', ok, enabled: ev.blockInput,
            ...(ok ? {} : { reason: 'helper-not-ready' }),
          });
          return;
        }
        // Переключение монитора захвата (0..15)
        if (Number.isInteger(ev?.monitor) && ev.monitor >= 0 && ev.monitor < 16) {
          const ok = videoHost.sendCommand({ cmd: 'monitor', index: ev.monitor });
          reply({
            type: 'action-result', action: 'monitor', ok, index: ev.monitor,
            ...(ok ? {} : { reason: 'helper-not-ready' }),
          });
          return;
        }
        // W2 + Волна 2: видеопрофили (auto/crisp/smooth/low + legacy high/medium + fps)
        const vp = parseVideoProfileCommand(ev);
        if (vp) {
          const ok = videoHost.sendCommand({ cmd: 'quality', jpegQ: vp.helperJpegQ, fps: vp.helperFps, maxFps: vp.helperFps });
          reply({
            type: 'action-result', action: 'video-profile', ok, profile: vp.id, quality: vp.id,
            ...(ok ? {} : { reason: 'helper-not-ready' }),
          });
          return;
        }
        // Захват системного звука недоступен для headless Windows-хелпера в Session 0/консоли (честный отказ)
        if (ev?.type === 'audio-toggle') {
          reply({ type: 'audio-state', state: 'unavailable', reason: 'audio-unavailable' });
          return;
        }
        // Интерактивный оверлей указки работает только в attended-клиенте (ADR 0044)
        if (ev?.type === 'annotate') {
          reply({ type: 'action-result', action: 'annotate', ok: false, reason: 'annotate-unsupported' });
          return;
        }
        // v0.6 fix (ревью GLM-5.3): протокольное событие → словарь команд
        // хелпера (mouse/key/wheel) — хелпер не знает конверта 'input'.
        for (const cmd of inputEventToCommands(ev)) videoHost.sendCommand(cmd);
      };
    },
    onStatus: (cb) => { videoStatusCb.fn = cb; },
  };

  // v0.6.4: на Linux хелпера нет — ввод machine-сеанса идёт нативному адаптеру
  // (X11/XTest); размер дисплея берётся из самого адаптера, Electron screen у
  // службы отсутствует. У macOS-адаптера size() нет (ревизия 06.10: sink давал
  // бы клики в угол) — границы даёт Electron screen (ниже). Windows — прежний
  // путь через хелпер.
  // ADR 0038: на macOS агент работает в сеансе пользователя (LaunchAgent),
  // поэтому у него есть Electron screen — границы первичного экрана в точках,
  // в тех же координатах, что CGEvent. Без GUI-сеанса (старый LaunchDaemon)
  // screen бросает — sink честно молчит (no-bounds), видео тоже не стартует.
  const agentDisplayState = { activeId: null, bounds: null, sendVideoMode: null, listDisplays: null };
  const macBounds = () => { try { return screen.getPrimaryDisplay().bounds; } catch { return null; } };
  const inputSink = (process.platform === 'linux' || process.platform === 'darwin') ? createAgentInputSink({
    nativeInput,
    getBounds: () => agentDisplayState.bounds ?? (process.platform === 'darwin' ? macBounds() : nativeInput.bounds()),
    onSelectDisplay: BRIDGE_CAPTURE ? async (id) => {
      if (typeof id !== 'string' || !id.startsWith('screen:') || typeof agentDisplayState.listDisplays !== 'function') {
        return { ok: false, reason: 'switch-unavailable' };
      }
      const items = await agentDisplayState.listDisplays();
      const target = items.find((d) => d.id === id);
      if (!target) return { ok: false, reason: 'source-unavailable' };
      agentDisplayState.activeId = target.id;
      agentDisplayState.bounds = {
        width: target.width, height: target.height,
        originX: target.originX, originY: target.originY,
      };
      agentDisplayState.sendVideoMode?.({
        switchDisplay: true,
        activeId: target.id,
        displays: items.map(({ id: did, name, width, height, primary }) => ({
          id: did, name, width, height, ...(primary ? { primary: true } : {}),
        })),
      });
      return { ok: true, id: target.id };
    } : null,
    onVideoProfile: BRIDGE_CAPTURE ? (ev) => {
      const prof = parseVideoProfileCommand(ev);
      if (!prof) return false;
      agentDisplayState.sendVideoMode?.({ videoProfile: prof });
      return true;
    } : null,
    log: { warn: (...a) => { console.warn(...a); svcDiag.write('input', a.map(String).join(' ')); } },
  }) : null;

  // Команды питания (lock / reboot) с сервера: абсолютные пути к системным
  // утилитам и честные коды отказа, когда прав/платформы недостаточно.
  const runPowerBin = (bin, args, failReason) => new Promise((resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; resolve(res); } };
    try {
      const child = nodeSpawn(bin, args, { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* уже вышел */ } finish({ ok: false, reason: 'power-timeout' }); }, 5000);
      child.once('error', () => { clearTimeout(timer); finish({ ok: false, reason: failReason }); });
      child.once('exit', (code) => { clearTimeout(timer); finish(code === 0 ? { ok: true } : { ok: false, reason: failReason }); });
    } catch {
      finish({ ok: false, reason: failReason });
    }
  });
  const executePower = async (action) => {
    if (action === 'lock') {
      if (process.platform === 'win32') {
        if (videoHost?.sendCommand({ cmd: 'lock' })) return { ok: true };
        // В Session 0 без запущенного консольного хелпера LockWorkStation() не
        // срабатывает (а rundll32.exe всё равно выходит с кодом 0 — фейк запрещён).
        return { ok: false, reason: 'lock-requires-session' };
      }
      if (process.platform === 'linux') return runPowerBin('/usr/bin/loginctl', ['lock-sessions'], 'lock-failed');
      if (process.platform === 'darwin') return runPowerBin('/usr/bin/pmset', ['displaysleepnow'], 'lock-failed');
      return { ok: false, reason: 'power-unsupported' };
    }
    if (action === 'reboot') {
      if (process.platform === 'win32') {
        const shutdown = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'shutdown.exe');
        return runPowerBin(shutdown, ['/r', '/t', '5', '/c', 'EnotDesk remote reboot'], 'reboot-failed');
      }
      if (process.platform === 'linux') return runPowerBin('/usr/bin/systemctl', ['reboot'], 'reboot-failed');
      if (process.platform === 'darwin') return { ok: false, reason: 'power-requires-privilege' };
      return { ok: false, reason: 'power-unsupported' };
    }
    return { ok: false, reason: 'power-bad-action' };
  };

  const agent = createAgent({
    api: agentApi,
    power: executePower,
    signal: () => createSignalClient({ url: new URL('/signal', settings.serverUrl).toString().replace(/^http/, 'ws') }),
    native: nativeInput,
    // Терминал (R09 + SEC-001): оболочка поднимается от консольного пользователя,
    // а не от службы — иначе на Linux агент-служба (root) открывала бы root-shell.
    // Консольного пользователя нет (экран входа/чистый сервис) — spawnShellFor
    // честно пометит контекст 'service'.
    termHost: (() => {
      // NoNewPrivileges юнита запрещает setuid — sudo -u консольному пользователю
      // невозможно в принципе (приёмка 05.10): не назначаем его вовсе,
      // spawnShellFor честно пометит контекст 'service'.
      const consoleUser = noNewPrivs() ? null : resolveConsoleUser({ platform: process.platform });
      return createTermHost({
        platform: process.platform,
        ...(consoleUser ? { consoleUser: consoleUser.user, uid: consoleUser.uid } : {}),
      });
    })(),
    // pc терминала живёт в скрытом renderer-мосте: в main-процессе Electron
    // нет RTCPeerConnection. Не собрали мост — createAgent честно предупредит.
    rtc: createAgentRtc({
      // TURN терминала (R09): /rtc-config с машинным токеном. Токен читаем из
      // store в момент открытия терминала — к этому моменту машина
      // зарегистрирована; отзыв/не-200/зависание хук честно отчитает.
      fetchIceServers: createIceServersFetcher({ api: agentApi, tokenLoad: () => tokenStore.load() }),
      videoForward,
      agentDisplayState,
    }),
    // Сообщение на экран машины (R08): платформа известна здесь, текст приходит
    // из heartbeat-ответа сервера. Показ не блокирует цикл (см. deliverToast).
    // opts.timeoutSec — у сообщений о подключении (окно закрывается само).
    notify: (text, opts) => showToast(process.platform, text, opts),
    // ADR 0037 (Р5): сообщение человеку за компьютером о подключении через
    // службу и о конце сеанса — тексты из словаря.
    noticeText: (kind, { operator = '', reason = '' } = {}) => (kind === 'start'
      ? t(reason ? 'agent.notice.startReason' : 'agent.notice.start', { operator: operator || t('agent.notice.someone'), reason })
      : t('agent.notice.end')),
    // W-U6 (v0.5) + Волна 3: чат (тост), файлы и безопасный Файловый менеджер (fm).
    services: createMachineServices({
      platform: process.platform,
      notify: (text) => showToast(process.platform, text),
      log: { warn: (...a) => { console.warn(...a); svcDiag.write('agent', a.map(String).join(' ')); } },
      fmHost: createFileManagerHost({
        mode: 'agent',
        platform: process.platform,
        isSystemService: process.platform === 'win32' && !String(process.env.USERPROFILE || '').toLowerCase().includes('\\users\\'),
        trashItem: (p) => shell.trashItem(p),
        isGateOpen: () => true,
        log: { warn: (...a) => { console.warn(...a); svcDiag.write('agent', a.map(String).join(' ')); } },
      }),
    }),
    // v0.6 (ADR 0027): видео+ввод в консольном сеансе через хелпер.
    video,
    // v0.6.4: ввод machine-сеанса на Linux — нативный пайплайн (на Windows null).
    inputSink,
    policy: {
      name: process.env.EDESK_AGENT_NAME || os.hostname(),
      os: process.platform,
      version: app.isPackaged ? app.getVersion() : pkg.version,
      heartbeatMs: 5000,
      backoffBaseMs: 1000,
      backoffMaxMs: 30000,
      tokenStore,
      getInventory: collectInventory, // инвентарь машин (R06) с каждым heartbeat
      // W-U2 diag: статусы агента (регистрация/подключение/backoff) дублируются
      // в файловый лог — у службы stdout теряется. Все четыре метода обязательны:
      // agent.mjs зовёт info/warn/error без optional chaining (ревью v0.4.4)
      log: {
        log: (...a) => { console.log(...a); svcDiag.write('agent', a.map(String).join(' ')); },
        info: (...a) => { console.info(...a); svcDiag.write('agent', a.map(String).join(' ')); },
        warn: (...a) => { console.warn(...a); svcDiag.write('agent', a.map(String).join(' ')); },
        error: (...a) => { console.error(...a); svcDiag.write('agent', a.map(String).join(' ')); },
      },
    },
  });
  const stopAgentUpdater = startAgentUpdater(agent);
  app.on('before-quit', (e) => {
    stopAgentUpdater();
    // R5-01/R5-02: сначала хелпер — release и wake уходят в пайп, и ему дают
    // выйти самому (он отпускает нажатое оператором); не вышел за отведённое —
    // taskkill. Синхронный выход обрывал бы запись и убивал хелпера раньше,
    // чем тот её прочитал.
    const helperGone = videoHost?.stop() ?? null;
    agent.stop();
    if (!helperGone) return;
    e.preventDefault();
    helperGone.then(() => app.quit());
  });
  const code = process.env.EDESK_AGENT_CODE;
  const started = agent.start(code ? { code } : {});
  svcDiag.write('agent', `start: ok=${started.ok}${started.error ? ` error=${started.error}` : ''} server=${settings.serverUrl}${code ? ' (по onboarding-коду)' : ' (по сохранённому токену)'}`);
  if (started.ok) {
    console.log(`[enotdesk-agent] запущен: сервер ${settings.serverUrl}, машина «${process.env.EDESK_AGENT_NAME || os.hostname()}»${code ? ' (регистрация по onboarding-коду)' : ''}`);
  } else {
    console.error(`[enotdesk-agent] не запущен: ${started.error}`);
  }
}

// A-6 (автопрогон 25.10): revoke сеанса стартует по 'close' главного окна, до
// разбора окон. На ВМ Windows разбор главного окна, виджета чата и окна
// оператора до window-all-closed занимал 0,6–1,3 с, и всё это время сеанс жил.
// Один запрос на сеанс: window-all-closed и before-quit ждут тот же промис.
let hostRevoke = null; // { sessionId, promise }
function startHostRevoke() {
  if (!api.hostSessionId || !api.hostToken) return Promise.resolve();
  if (hostRevoke?.sessionId === api.hostSessionId) return hostRevoke.promise;
  const promise = api.request('session.end', { sessionId: api.hostSessionId, asHost: true }).catch(() => {});
  hostRevoke = { sessionId: api.hostSessionId, promise };
  return promise;
}

// Закрытие окна = реальный выход, без фонового процесса (R16.1)
function cleanupAndQuit() {
  bootLog.write('main', 'выход: окно закрыто');
  clearDisplaysDebounce();
  stopClipWatcher();
  destroyAnnotateOverlay();
  closeAllSessionWindows();
  keepAwake.release();
  // Best-effort revoke (обычно уже в пути с 'close' окна): локальное завершение от сервера не зависит
  void startHostRevoke();
  stopSignal();
  nativeInput.end();
  api.clearSessionTokens();
}
// Подтверждённое обновление: в will-quit (после before-quit-очистки) тихо
// ставим и просим установщик перезапустить приложение (--force-run). Это
// закрывает находку 10.10: раньше всё оставалось на quit-хуке electron-updater'а
// (install при выходе без перезапуска), который молча пропускал установку при
// exitCode ≠ 0, а пользователь после закрытия видел «ничего не произошло».
app.on('will-quit', () => {
  if (!updateOnQuitVersion || !activeUpdater) return;
  const version = updateOnQuitVersion;
  console.log(`[enotdesk] обновление ${version}: тихая установка с перезапуском`);
  bootLog.write('update', `обновление ${version}: quitAndInstall (тихая, с перезапуском)`);
  try {
    activeUpdater.quitAndInstall(true, true);
  } catch (e) {
    bootLog.write('update', `обновление ${version}: quitAndInstall ошибка: ${e?.message ?? e}`);
  }
});
app.on('before-quit', cleanupAndQuit);
app.on('window-all-closed', () => {
  // Агент живёт без окон: скрытый мост терминала — единственное окно процесса, и
  // его destroy в конце сеанса НЕ означает конец агента (ревью 28.09: без гварда
  // агент умирал после первого же unattended-сеанса). Жизненным циклом агента
  // управляет SCM-родитель (служба) или внешний процесс.
  if (AGENT) return;
  // №9-хвост (крест-тест 01.10, v0.4.7): revoke сеанса — ДО app.quit().
  // Electron не ждёт промисы в before-quit: fetch session.end проигрывал гонку
  // выходу процесса, и сеанс умирал host-lost после ВСЕГО грейса вместо честного
  // 'ended' — оператор 30 с смотрел «переподключается» на намеренное закрытие.
  // Ждём revoke до 1.2 с, только потом quit (+5с страховка от зависшего выхода).
  destroySessionHud();
  const revokeDone = (api.hostSessionId && api.hostToken)
    ? Promise.race([startHostRevoke(), new Promise((resolve) => setTimeout(resolve, 1200))])
    : Promise.resolve();
  revokeDone.then(() => {
    try { appTray?.destroy(); appTray = null; } catch { /* ignore */ }
    app.quit();
    setTimeout(() => {
      try { app.exit(0); } catch { /* уже мёртв */ }
    }, 5000).unref();
  });
});

function refreshTray() {
  if (!appTray || appTray.isDestroyed?.()) return;
  try {
    const model = buildTrayState({
      hostState: trayUiState.hostState,
      hostId: settings.hostId || '',
      acceptEnabled: trayUiState.acceptEnabled,
    });
    appTray.setToolTip(model.tooltip);
    const tpl = model.items.map((item) => {
      if (item.type === 'separator') return { type: 'separator' };
      const base = { label: item.label, enabled: item.enabled !== false };
      if (item.id === 'show') {
        return {
          ...base,
          click: () => {
            if (win && !win.isDestroyed()) {
              if (win.isMinimized()) win.restore();
              win.show();
              win.focus();
            }
          },
        };
      }
      if (item.id === 'copy-id') {
        return { ...base, click: () => { if (settings.hostId) clipboard.writeText(settings.hostId); } };
      }
      if (item.id === 'toggle-accept') {
        return { ...base, click: () => sendToRenderer('enot:tray-action', { action: 'toggle-accept' }) };
      }
      if (item.id === 'restart') {
        return { ...base, click: () => sendToRenderer('enot:tray-action', { action: 'restart' }) };
      }
      if (item.id === 'quit') {
        return { ...base, click: () => { app.quit(); } };
      }
      return base;
    });
    appTray.setContextMenu(Menu.buildFromTemplate(tpl));
  } catch { /* трей не критичен на headless/минимальных окружениях */ }
}

function initTray() {
  if (SMOKE || AGENT || appTray) return;
  try {
    const iconPath = path.join(import.meta.dirname, '..', 'assets', 'icon.png');
    if (!fs.existsSync(iconPath)) return;
    let img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) return;
    img = img.resize({ width: process.platform === 'darwin' ? 18 : 24, height: process.platform === 'darwin' ? 18 : 24 });
    appTray = new Tray(img);
    appTray.on('click', () => {
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    });
    refreshTray();
  } catch {
    appTray = null;
  }
}

app.whenReady().then(() => {
  bootMarks.ready = Math.round(performance.now());
  bootLog.write('main', 'app ready');
  if (!gotLock) return; // второй экземпляр уже уходит через app.quit()
  if (SMOKE) {
    // Скриншот главного экрана: не first-run (иначе модалки закрывают окно).
    // EDESK_SMOKE_FIRSTRUN=1 — наоборот, изолированный профиль первого запуска
    // (см. setPath выше): settings.json не создаём, чтобы firstRun был честным.
    // Файл пустой: адрес сервера в смоук собирается как у пользователя (файл
    // рядом с exe → вшитый → дефолт), а не перекрывался «сохранённым» дефолтом.
    if (process.env.EDESK_SMOKE_FIRSTRUN !== '1') {
      try {
        const p = path.join(app.getPath('userData'), 'settings.json');
        if (!fs.existsSync(p)) {
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, '{}');
        }
      } catch { /* smoke: честный скриншот first-run, если записать не вышло */ }
    }
  }
  loadSettings();
  // Linux: ярлык приложения в меню (находка 10.10: на ВМ ярлыка не было, запуск
  // только из терминала). Только упакованный десктоп-режим; AppImage-обновление
  // меняет файл по тому же пути, при смене пути Exec перезапишется сам.
  if (process.platform === 'linux' && !AGENT && !SMOKE && app.isPackaged) {
    try {
      const r = applyDesktopEntry({
        home: os.homedir(),
        execPath: process.env.APPIMAGE || process.execPath,
        iconSource: path.join(app.getAppPath(), 'assets', 'icon.png'),
        comment: t('desktop.entryComment'),
        runXdgMime: (cmd, id, mime) => { execFile('xdg-mime', [cmd, id, mime], () => {}); },
      });
      if (r.changed) console.log(`[enotdesk] ярлык приложения: ${r.entryFile}`);
    } catch { /* ярлык не критичен */ }
  }
  // Join-ссылка, пришедшая до ready (mac open-url / win-linux argv, R04):
  // применяем после loadSettings — настройки и api уже готовы
  if (STARTUP_JOIN_LINK) pendingRawJoin = STARTUP_JOIN_LINK;
  else if (STARTUP_GUEST_LINK) pendingRawJoin = STARTUP_GUEST_LINK;
  if (STARTUP_INVITE_LINK) pendingInviteToken = parseInviteLink(STARTUP_INVITE_LINK).token;
  processPendingJoinLink();
  if (AGENT) {
    // Агент-служба: окно, IPC и рендерер не создаются — только цикл и логи
    startAgentMode();
    return;
  }
  registerIpc();
  createWindow();
  initTray();
  // Hotplug мониторов (ADR 0044): обновляем кэш источников, границы оверлея и список дисплеев у операторов.
  const onDisplaysChanged = () => {
    listedSources = new Map();
    if (selectedSource?.displayId) {
      const matched = screen.getAllDisplays().find((d) => String(d.id) === String(selectedSource.displayId));
      if (matched) {
        const k = coordScale(matched);
        if (!selectedSource.hwnd) {
          selectedSource.bounds = {
            width: Math.round(matched.size.width * k),
            height: Math.round(matched.size.height * k),
            originX: Math.round(matched.bounds.x * k),
            originY: Math.round(matched.bounds.y * k),
          };
        }
        selectedSource.displayBoundsDip = {
          x: Math.round(matched.bounds.x),
          y: Math.round(matched.bounds.y),
          width: Math.round(matched.bounds.width),
          height: Math.round(matched.bounds.height),
        };
      } else {
        selectedSource.displayBoundsDip = null;
      }
    }
    syncAnnotateOverlayBounds();
    clearDisplaysDebounce();
    displaysDebounce = setTimeout(() => {
      displaysDebounce = null;
      sendToRenderer('enot:displays-changed', {});
    }, 250);
  };
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', onDisplaysChanged);
  screen.on('display-metrics-changed', onDisplaysChanged);
  flushPendingInvite(); // гард в flush не съест токен до did-finish-load (ревью GLM-5.3)
  startUpdater();
  if (SMOKE) {
    setTimeout(async () => {
      const lines = [];
      lines.push(`SMOKE timing: ${JSON.stringify(bootMarks)}`);
      lines.push(`SMOKE window: ${win ? 'created' : 'MISSING'}`);
      lines.push(`SMOKE title: ${win ? win.getTitle() : 'n/a'}`);
      lines.push(`SMOKE native input status: ${JSON.stringify(nativeInput.status())}`);
      const perms = permissionsReport();
      lines.push(`SMOKE permissions: ${JSON.stringify(perms)}`);
      const gateCheck = createInputGate();
      gateCheck.onSignal({ type: 'ready', role: 'host', sessionId: 1, state: 'waiting' });
      lines.push(`SMOKE gate closed before approved: ${!gateCheck.isOpen()}`);
      gateCheck.onSignal({ type: 'approved', claimId: 'c' });
      lines.push(`SMOKE gate open after approved: ${gateCheck.isOpen()}`);
      // Протокол enotdesk:// (R04): фактическое состояние регистрации этого прогона
      lines.push(`SMOKE protocol: ${PROTOCOL_REGISTERED ? 'registered' : 'not registered'} (enotdesk://)`);
      // Чип статуса сервера (B3): фактическое состояние после health-проверки рендерера
      try {
        lines.push(`SMOKE server chip: ${await win.webContents.executeJavaScript('(document.getElementById("server-chip")||{}).className + " | " + (document.getElementById("server-chip")||{}).textContent')}`);
        lines.push(`SMOKE footer: ${await win.webContents.executeJavaScript('document.getElementById("app-footer").className')}`);
      } catch (e) {
        lines.push(`SMOKE server chip: n/a (${e.message})`);
      }
      console.log(lines.join('\n'));
      // Скриншот главного окна для отчёта (capturePage, без системных разрешений)
      try {
        const shotPath = process.env.EDESK_SMOKE_PATH || path.join(import.meta.dirname, '..', 'docs', 'screenshot-main.png');
        const img = await win.webContents.capturePage();
        fs.mkdirSync(path.dirname(shotPath), { recursive: true });
        fs.writeFileSync(shotPath, img.toPNG());
        lines.push(`SMOKE screenshot: ${shotPath}`);
        console.log(`SMOKE screenshot: ${shotPath}`);
      } catch (e) {
        lines.push(`SMOKE screenshot failed: ${e.message}`);
        console.log(`SMOKE screenshot failed: ${e.message}`);
      }
      console.log('SMOKE OK');
      // Смоук собранной программы в CI (scripts/smoke-artifact.mjs): у GUI-exe
      // Windows stdout ненадёжен — итог дублируется в файл
      if (process.env.EDESK_SMOKE_LOG) {
        try { fs.writeFileSync(process.env.EDESK_SMOKE_LOG, `${lines.join('\n')}\nSMOKE OK\n`); } catch { /* итог есть в stdout */ }
      }
      // закрытие окна должно завершить процесс (window-all-closed → quit), а не app.quit напрямую
      win.close();
    }, 2500);
  }
});


// ---- Таймаут бездействия (v0.4.0) --------------------------------------
// Проверка раз в 15 с: в утверждённом сеансе хоста без инъекции ввода дольше
// IDLE_MINUTES — предупреждение за 60 с, затем локальное завершение (reason idle).
if (IDLE_MINUTES > 0) {
  const idleMs = IDLE_MINUTES * 60_000;
  setInterval(() => {
    if (!signal || signalRole !== 'host' || !gate.isOpen()) return;
    const idleFor = Date.now() - (lastInputAt || 0);
    if (idleFor < idleMs - 60_000) {
      if (idleWarned) {
        idleWarned = false;
        sendToRenderer('enot:signal', { type: 'idle-clear' });
        // релей операторам: снять баннер и у них (ревью v0.5: без сети clear
        // доходил только своему рендереру)
        try { signal.sendIdleClear(); } catch { /* WS уже мёртв */ }
      }
      return;
    }
    const remainingSec = Math.max(1, Math.ceil((idleMs - idleFor) / 1000));
    if (idleFor >= idleMs) {
      idleWarned = false;
      // локальное завершение: hostToken (reason idle виден обеим сторонам)
      if (api.hostSessionId && api.hostToken) {
        api.request('session.end', { sessionId: api.hostSessionId, asHost: true, reason: 'idle' }).catch(() => {});
      }
      finishSignal();
      return;
    }
    if (!idleWarned) {
      idleWarned = true;
      sendToRenderer('enot:signal', { type: 'idle-warning', remainingSec });
      // v0.5: оператор узнаёт заранее (сервер релеит host→операторам), а не
      // только post factum по ended/reason=idle — иначе конец сеанса выглядит
      // загадочным «не было активности»
      try { signal.sendIdleWarning({ remainingSec }); } catch { /* WS уже мёртв */ }
    }
  }, 15_000).unref();
}
