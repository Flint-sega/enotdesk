import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  OPERATOR_UI_LEVEL, operatorWindowUrls, isAllowedNavigation, evaluateHealth,
  probeOperatorServer, isTrustedOperatorFrame, rememberAllowed, guestInviteTarget,
} from '../lib/operator-window.mjs';

// ADR 0033, этап 2: desktop показывает /operator с сервера в отдельном окне.
// Чистая логика — адреса, допуск навигации, вердикт health; плюс контракт
// закалки окна в main.mjs и узкого моста operator-preload.cjs.

const dir = import.meta.dirname;

test('operator-window: адреса окна строятся от origin сервера', () => {
  const u = operatorWindowUrls('https://support.example.com/some/path?x=1');
  assert.equal(u.origin, 'https://support.example.com');
  assert.equal(u.operator, 'https://support.example.com/operator');
  assert.equal(u.health, 'https://support.example.com/api/v1/health');
  assert.equal(u.invite('a b'), 'https://support.example.com/invite#token=a%20b');
  assert.equal(operatorWindowUrls('http://127.0.0.1:8080').operator, 'http://127.0.0.1:8080/operator');
  assert.equal(operatorWindowUrls('file:///etc/passwd'), null, 'не http(s) — окна нет');
  assert.equal(operatorWindowUrls('не адрес'), null);
});

test('operator-window: навигация только на /operator и /invite внутри origin сервера (ADR 0041)', () => {
  const o = 'https://support.example.com';
  assert.equal(isAllowedNavigation('https://support.example.com/operator', o), true);
  assert.equal(isAllowedNavigation('https://support.example.com/operator#session-win=abc', o), true);
  assert.equal(isAllowedNavigation('https://support.example.com/invite#token=1', o), true);
  assert.equal(isAllowedNavigation('https://support.example.com/downloads', o), false, 'сайт /downloads внутрь Electron не пускаем');
  assert.equal(isAllowedNavigation('https://support.example.com/', o), false, 'главная сайта внутрь Electron не пускается');
  assert.equal(isAllowedNavigation('https://evil.example.com/operator', o), false);
  assert.equal(isAllowedNavigation('http://support.example.com/operator', o), false, 'смена схемы — другой origin');
  assert.equal(isAllowedNavigation('https://support.example.com:8443/operator', o), false, 'другой порт — другой origin');
  assert.equal(isAllowedNavigation('javascript:alert(1)', o), false);
  assert.equal(isAllowedNavigation('https://support.example.com/operator', null), false, 'без origin окна — нельзя ничего');
});

// ADR 0039: помощь по ссылке без аккаунта — куда вести вставленную ссылку
const INVITE = `123456789.${'a'.repeat(43)}`;
const OWN = 'https://support.example.com';
const INVALID = { ok: false, reason: 'invalid' };

test('operator-window: адрес ссылки помощи строится от origin сервера', () => {
  assert.equal(operatorWindowUrls(OWN).guest(INVITE), `${OWN}/operator#guest=${INVITE}`);
});

test('operator-window: ссылка на свой сервер и голое приглашение открываются в окне оператора', () => {
  const app = { ok: true, kind: 'app', invite: INVITE, url: `${OWN}/operator#guest=${INVITE}` };
  assert.deepEqual(guestInviteTarget(`${OWN}/operator#guest=${INVITE}`, `${OWN}/some/path?x=1`), app);
  assert.deepEqual(guestInviteTarget(`  ${INVITE}\r\n`, OWN), app, 'приглашение без адреса — ссылка на свой сервер');
  assert.deepEqual(guestInviteTarget(`https://support.example.com:443/operator#foo=1&guest=${INVITE}`, OWN), app, 'стандартный порт и соседний параметр');
});

test('operator-window: ссылка на чужой сервер идёт в браузер и только по https', () => {
  const other = 'https://other.example.com';
  assert.deepEqual(guestInviteTarget(`${other}/operator#guest=${INVITE}`, OWN),
    { ok: true, kind: 'browser', invite: INVITE, url: `${other}/operator#guest=${INVITE}` });
  assert.deepEqual(guestInviteTarget(`http://other.example.com/operator#guest=${INVITE}`, OWN),
    { ok: false, reason: 'insecure' }, 'открытый HTTP с внешнего адреса — посредник может подменить страницу');
  // адрес собирается заново из origin: учётные данные, запрос и «лишнее» в адресе не проходят
  assert.deepEqual(guestInviteTarget(`https://name:pass@other.example.com/operator#guest=${INVITE}`, OWN), INVALID);
  assert.deepEqual(guestInviteTarget(`${other}/operator?next=evil#guest=${INVITE}`, OWN), INVALID);
  assert.deepEqual(guestInviteTarget(`javascript:alert(1)#guest=${INVITE}`, OWN), INVALID);
  assert.deepEqual(guestInviteTarget(`file:///operator#guest=${INVITE}`, OWN), { ok: false, reason: 'insecure' }, 'локальный файл — не сервер');
});

test('operator-window: петля — для локальной отладки; свой тестовый сервер по http остаётся «своим»', () => {
  assert.equal(guestInviteTarget(`http://127.0.0.1:8080/operator#guest=${INVITE}`, 'http://127.0.0.1:8080').kind, 'app');
  assert.equal(guestInviteTarget(`http://localhost:8081/operator#guest=${INVITE}`, 'http://127.0.0.1:8080').kind, 'browser');
  assert.deepEqual(guestInviteTarget(`http://192.0.2.10:8080/operator#guest=${INVITE}`, 'http://127.0.0.1:8080'), { ok: false, reason: 'insecure' });
  assert.equal(guestInviteTarget(`http://192.0.2.10:8080/operator#guest=${INVITE}`, 'http://192.0.2.10:8080').kind, 'app',
    'внешний http своего сервера — осознанный выбор в настройках, окно ему уже доверяет');
});

test('operator-window: мусор вместо ссылки — invalid; без сервера в настройках приглашение некуда открыть', () => {
  for (const junk of [
    '', '   ', 'привет', `${INVITE}\nextra`, `${OWN}/operator#guest=short`, `${OWN}/operator`, `${OWN}/operator/`,
    `${OWN}/operator?x=1#guest=${INVITE}`, `${OWN}/downloads#guest=${INVITE}`, `${OWN}/invite#guest=${INVITE}`,
    null, undefined, 42, {},
  ]) {
    assert.deepEqual(guestInviteTarget(junk, OWN), INVALID, String(junk));
  }
  assert.deepEqual(guestInviteTarget(INVITE, ''), INVALID, 'голое приглашение без сервера в настройках');
  assert.deepEqual(guestInviteTarget(`${OWN}/operator#guest=${INVITE}`, ''),
    { ok: true, kind: 'browser', invite: INVITE, url: `${OWN}/operator#guest=${INVITE}` }, 'сервер не задан — https-ссылка уходит в браузер');
});

test('operator-window: помощь по ссылке — main открывает только адрес из guestInviteTarget, мост ограничен', () => {
  const main = readFileSync(path.join(dir, '..', 'main.mjs'), 'utf8');
  assert.match(main, /ipcMain\.handle\('enot:guestConnect', \(e, link\) => \{ guard\(e\); return connectGuest\(link\); \}\);/);
  const fn = main.slice(main.indexOf('async function connectDirect('), main.indexOf('\nfunction registerIpc()'));
  assert.match(fn, /guestInviteTarget\(/, 'ссылку разбирает чистая функция');
  assert.match(fn, /shell\.openExternal\(target\.url\)/, 'в браузер уходит только адрес, собранный из приглашения');
  assert.doesNotMatch(fn, /shell\.openExternal\(link\)/, 'сырая вставка пользователя не уходит в ОС');
  assert.match(fn, /raw\.slice\(0, 2048\)/, 'лимит длины вставки');
  const preload = readFileSync(path.join(dir, '..', 'preload.cjs'), 'utf8');
  assert.match(preload, /guestConnect: \(link\) => ipcRenderer\.invoke\('enot:guestConnect', String\(link \?\? ''\)\)/);
  assert.ok(!preload.includes('openExternal'), 'у рендерера нет способа открыть произвольный адрес');
});

test('operator-window: вердикт health — уровень страницы, а не номер версии', () => {
  assert.equal(OPERATOR_UI_LEVEL, 1);
  assert.deepEqual(evaluateHealth(200, { ok: true, version: '0.6.23', operatorUi: 1 }), { ok: true, version: '0.6.23' });
  assert.deepEqual(evaluateHealth(200, { ok: true, version: '0.6.22', operatorUi: 2 }), { ok: true, version: '0.6.22' }, 'уровень выше — тоже годится');
  assert.deepEqual(evaluateHealth(200, { ok: true, version: '0.6.21' }), { ok: false, reason: 'server-outdated', version: '0.6.21' }, 'старый сервер без поля — «обновите сервер»');
  assert.deepEqual(evaluateHealth(200, { ok: true, version: '0.6.21', operatorUi: '1' }), { ok: false, reason: 'server-outdated', version: '0.6.21' }, 'строка вместо числа — не доверяем');
  assert.deepEqual(evaluateHealth(503, { ok: true, operatorUi: 1 }), { ok: false, reason: 'server-unreachable' });
  assert.deepEqual(evaluateHealth(200, null), { ok: false, reason: 'server-unreachable' }, 'не JSON — не наш сервер');
  assert.deepEqual(evaluateHealth(200, { status: 'up' }), { ok: false, reason: 'server-unreachable' }, 'чужой health — не наш сервер');
  assert.equal(evaluateHealth(200, { ok: true, version: 'x'.repeat(500) }).version.length, 40, 'версия в тексте ошибки обрезана');
});

test('operator-window: проба сервера — сеть инъекцией, сбой сети честно «не отвечает»', async () => {
  let asked = null;
  const ok = await probeOperatorServer('https://s.example.com', async (url, opts) => {
    asked = { url, redirect: opts.redirect, hasSignal: Boolean(opts.signal) };
    return { status: 200, json: async () => ({ ok: true, version: '0.6.23', operatorUi: 1 }) };
  });
  assert.deepEqual(ok, { ok: true, version: '0.6.23' });
  assert.deepEqual(asked, { url: 'https://s.example.com/api/v1/health', redirect: 'error', hasSignal: true });
  const down = await probeOperatorServer('https://s.example.com', async () => { throw new Error('ECONNREFUSED'); });
  assert.deepEqual(down, { ok: false, reason: 'server-unreachable' });
  const html = await probeOperatorServer('https://s.example.com', async () => ({ status: 200, json: async () => { throw new SyntaxError('html'); } }));
  assert.deepEqual(html, { ok: false, reason: 'server-unreachable' });
  assert.deepEqual(await probeOperatorServer('ftp://x', async () => { throw new Error('не должно звать'); }), { ok: false, reason: 'server-unreachable' });
});

test('operator-window: мост «запомнить меня» — только главный фрейм окна оператора с origin сервера', () => {
  const origin = 'https://s.example.com';
  const base = { isOperatorWindow: true, isMainFrame: true, frameUrl: 'https://s.example.com/operator', origin };
  assert.equal(isTrustedOperatorFrame(base), true);
  assert.equal(isTrustedOperatorFrame({ ...base, isOperatorWindow: false }), false, 'главное окно/виджет — не сюда');
  assert.equal(isTrustedOperatorFrame({ ...base, isMainFrame: false }), false, 'iframe — нет');
  assert.equal(isTrustedOperatorFrame({ ...base, frameUrl: 'https://evil.example.com/' }), false, 'чужой origin — нет');
  assert.equal(isTrustedOperatorFrame({ ...base, frameUrl: undefined }), false);
  assert.equal(isTrustedOperatorFrame({ ...base, origin: null }), false, 'окно закрыто — нет');
});

test('operator-window: «запомнить меня» — только https и loopback (не открытый HTTP наружу)', () => {
  assert.equal(rememberAllowed('https://support.example.com'), true);
  assert.equal(rememberAllowed('http://127.0.0.1:8080'), true);
  assert.equal(rememberAllowed('http://localhost:8080'), true);
  assert.equal(rememberAllowed('http://[::1]:8080'), true);
  assert.equal(rememberAllowed('http://192.0.2.10:8080'), false, 'внешний HTTP — посредник может подменить страницу');
  assert.equal(rememberAllowed('http://127.0.0.1.evil.example'), false);
  assert.equal(rememberAllowed(null), false);
});

test('operator-window: контракт закалки окна в main.mjs и узкий preload', () => {
  const main = readFileSync(path.join(dir, '..', 'main.mjs'), 'utf8');
  const start = main.indexOf('async function openOperatorWindow(');
  assert.ok(start > 0, 'openOperatorWindow есть');
  const body = main.slice(start, main.indexOf('\nfunction registerIpc()', start));
  for (const must of [
    'partition: OPERATOR_PARTITION', 'contextIsolation: true', 'nodeIntegration: false', 'sandbox: true', 'webviewTag: false',
    "setWindowOpenHandler(() => ({ action: 'deny' }))", "'will-navigate'", "'will-redirect'", "'will-attach-webview'",
    "wc.on('will-frame-navigate', (e) => { if (!isAllowedNavigation(e.url, operatorOrigin)) e.preventDefault(); });",
    'probeOperatorServer(', "'operator-preload.cjs'",
  ]) assert.ok(body.includes(must), `окно оператора: ${must}`);
  assert.match(main, /const OPERATOR_PARTITION = 'enot-operator';/, 'сессия в памяти (без persist:) — модель SEC-008');
  // разрешения сессии окна оператора: только буфер (запись) и полноэкранный режим
  const ses = main.slice(main.indexOf('function prepareOperatorSession('), main.indexOf('function closeOperatorWindow('));
  assert.match(ses, /permission === 'clipboard-sanitized-write' \|\| permission === 'fullscreen'/);
  assert.match(ses, /setDisplayMediaRequestHandler\(\(_req, callback\) => callback\(\{\}\)\)/, 'захват экрана — отказ');
  // каждый канал моста под operatorGuard; креды — с origin окна
  for (const ch of ['available', 'load', 'save', 'clear']) {
    const re = new RegExp(`ipcMain\\.handle\\('enot-op:credentials-${ch}', \\(e(, creds)?\\) => \\{\\s*operatorGuard\\(e\\);`);
    assert.match(main, re, `enot-op:credentials-${ch} проверяет отправителя`);
  }
  assert.match(main, /opCreds\.load\(\{ origin: operatorOrigin \}\)/);
  assert.equal((main.match(/rememberAllowed\(operatorOrigin\)/g) ?? []).length, 3, 'available/load/save сверяют схему origin');
  assert.match(main, /opCreds\.save\(\{ login, password, origin: operatorOrigin \}\)/);
  // Стенд 22.10: на Linux safeStorage синхронно идёт в gnome-keyring — запрос на
  // старте вешал главный процесс на окне «пароль для связки ключей», и клиент
  // помощи не открывал окно. К хранилищу — только по запросу окна оператора.
  assert.equal((main.match(/opCreds\.available\(\)/g) ?? []).length, 1, 'одна точка обращения к хранилищу');
  assert.match(main, /const opCredsAvailable = async \(\) => \{\s*const ok = await opCreds\.available\(\);/);
  assert.match(main, /rememberAllowed\(operatorOrigin\) \? opCredsAvailable\(\) : false/);

  const preload = readFileSync(path.join(dir, '..', 'operator-preload.cjs'), 'utf8');
  const channels = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(channels, [
    'enot-op:close-session-window',
    'enot-op:credentials-available',
    'enot-op:credentials-clear',
    'enot-op:credentials-load',
    'enot-op:credentials-save',
    'enot-op:notify-logout',
    'enot-op:open-session-window',
    'enot-op:set-title',
    'enot-op:take-console-init',
    'enot-op:take-session-init',
  ]);
  assert.ok(preload.includes('isDesktopApp: true'), 'мост помечает окно как нативное Electron-приложение');
  assert.ok(!/ipcRenderer\.(send|on)\(/.test(preload), 'мост окна оператора — только invoke разрешённых каналов');
  // отдельные окна управления ПК: та же закалка и одноразовая выдача payload по nonce с проверкой отправителя
  assert.match(main, /ipcMain\.handle\('enot-op:open-session-window', \(e, payload\) => \{\s*operatorGuard\(e\);/);
  assert.match(main, /ipcMain\.handle\('enot-op:take-session-init', \(e, nonce\) => \{\s*sessionWindowGuard\(e\);/);
  assert.match(main, /ipcMain\.handle\('enot-op:take-console-init', \(e, nonce\) => \{\s*operatorGuard\(e\);/);
  assert.match(main, /ipcMain\.handle\('enot-op:notify-logout', async \(e\) => \{\s*(?:\/\/[^\n]*\n\s*)?operatorGuard\(e\);/);
  assert.match(main, /ipcMain\.handle\('enot-op:set-title', \(e, title\) => \{\s*anyOperatorGuard\(e\);/);
  assert.match(main, /ipcMain\.handle\('enot-op:close-session-window', \(e\) => \{\s*anyOperatorGuard\(e\);/);
  const sessWinFn = main.slice(main.indexOf('function openOperatorSessionWindow('), main.indexOf('\nasync function offerReloadAfterCrash('));
  for (const must of [
    'partition: OPERATOR_PARTITION', 'contextIsolation: true', 'nodeIntegration: false', 'sandbox: true', 'webviewTag: false',
    "setWindowOpenHandler(() => ({ action: 'deny' }))", "'will-navigate'", "'will-redirect'", "'will-attach-webview'",
    "'will-frame-navigate'", 'pendingSessionPayloads.delete(nonce)',
  ]) assert.ok(sessWinFn.includes(must) || main.includes(must), `окно управления ПК: ${must}`);
});
