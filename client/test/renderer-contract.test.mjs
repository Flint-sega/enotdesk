import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Шов UI: index.html обязан сохранять все id, которые ищет JS рендерера (во всех
// модулях), без inline-стилей/скриптов (CSP); каждая кнопка HTML должна быть
// подключена в JS; getSettings — отдавать фактическую версию.

const dir = path.join(import.meta.dirname, '..', 'renderer');

function listJs(dirPath) {
  const out = [];
  for (const name of readdirSync(dirPath)) {
    const full = path.join(dirPath, name);
    if (statSync(full).isDirectory()) out.push(...listJs(full));
    else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}

const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
// chat-widget.html, annotate-overlay.html и session-hud.html — отдельные документы со своими id
// (отдельные BrowserWindow в main): проверяются собственными контрактами ниже.
const STANDALONE_JS = new Set(['chat-widget.js', 'annotate-overlay.js', 'session-hud.js']);
const jsFiles = listJs(dir);
const allJs = jsFiles
  .filter((f) => !STANDALONE_JS.has(path.basename(f)))
  .map((f) => readFileSync(f, 'utf8')).join('\n');
const mainJs = readFileSync(path.join(import.meta.dirname, '..', 'main.mjs'), 'utf8');

test('все id, которые ищет JS рендерера, есть в index.html', () => {
  const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const referenced = [...allJs.matchAll(/\$\('([^']+)'\)|getElementById\('([^']+)'\)/g)].map((m) => m[1] ?? m[2]);
  const states = ['idle', 'registering', 'waiting', 'consent', 'connected', 'ended', 'error'];
  const views = ['client', 'connect']; // единое двухколоночное окно (ADR 0041)
  const subtabs = ['recents', 'machines', 'contacts'];
  const dynamic = [
    ...states.map((s) => `client-${s}`),
    ...views.map((v) => `view-${v}`),
    ...subtabs.map((k) => `subtab-${k}`),
    ...subtabs.map((k) => `panel-${k}`),
    'client-chat-log', // appendChat: $(logId) через переменную
  ];
  for (const id of new Set([...referenced, ...dynamic])) {
    assert.ok(htmlIds.has(id), `id «${id}» отсутствует в index.html`);
  }
});

test('чат-виджет: все id из chat-widget.js есть в chat-widget.html', () => {
  const widgetHtml = readFileSync(path.join(dir, 'chat-widget.html'), 'utf8');
  const widgetJs = readFileSync(path.join(dir, 'chat-widget.js'), 'utf8');
  const ids = new Set([...widgetHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const referenced = [...widgetJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  for (const id of new Set(referenced)) {
    assert.ok(ids.has(id), `id «${id}» отсутствует в chat-widget.html`);
  }
});

test('оверлей указки: все id из annotate-overlay.js есть в annotate-overlay.html', () => {
  const ovlHtml = readFileSync(path.join(dir, 'annotate-overlay.html'), 'utf8');
  const ovlJs = readFileSync(path.join(dir, 'annotate-overlay.js'), 'utf8');
  const ids = new Set([...ovlHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const referenced = [...ovlJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(referenced.length > 0);
  for (const id of new Set(referenced)) {
    assert.ok(ids.has(id), `id «${id}» отсутствует в annotate-overlay.html`);
  }
});

test('Host Mini-HUD: все id из session-hud.js есть в session-hud.html, CSP без unsafe-inline', () => {
  const hudHtml = readFileSync(path.join(dir, 'session-hud.html'), 'utf8');
  const hudJs = readFileSync(path.join(dir, 'session-hud.js'), 'utf8');
  const ids = new Set([...hudHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const referenced = [...hudJs.matchAll(/\$\('([^']+)'\)|getElementById\('([^']+)'\)/g)].map((m) => m[1] ?? m[2]);
  assert.ok(referenced.length >= 6);
  for (const id of new Set(referenced)) {
    assert.ok(ids.has(id), `id «${id}» отсутствует в session-hud.html`);
  }
  assert.ok(!/unsafe-inline/.test(hudHtml), 'CSP HUD не должен разрешать unsafe-inline');
  assert.ok(!/\sstyle="/.test(hudHtml), 'в session-hud.html нет inline style');
});

test('анти-мёртвые-кнопки: каждая кнопка из HTML подключена в JS через $(id)', () => {
  const buttons = [...html.matchAll(/<button[^>]*id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(buttons.length > 20, 'список кнопок не должен быть пуст');
  for (const id of buttons) {
    const wired = new RegExp(`\\$\\('${id}'\\)|getElementById\\('${id}'\\)`).test(allJs);
    assert.ok(wired, `кнопка «${id}» есть в HTML, но нигде не подключена в JS`);
  }
});


test('двойной onJoinStart не создаёт второй сеанс (joinInFlight)', () => {
  // join-ссылка + TEST_AUTO_SESSION уходят в один тик; гвард по state.session
  // бессилен против параллельных вызовов (create ещё в полёте) — ревью v0.4.6
  const src = readFileSync(path.join(dir, 'views', 'client-view.js'), 'utf8');
  assert.match(src, /joinInFlight/, 'флаг «create в полёте» должен сериализовать старты');
  assert.match(src, /state\.session \|\| joinInFlight/, 'гвард стоит до первого await');
});

test('app.js: сигналинг главного окна — только host-роль клиента помощи (ADR 0033, этап 3)', () => {
  const src = readFileSync(path.join(dir, 'app.js'), 'utf8');
  // операторской стороны в главном окне нет: программа оператора — окно с сервера
  assert.ok(!/state\.connect/.test(src), 'в роутере сигналов нет операторских веток');
  assert.ok(!/operatorAnswer|holdRtcLink|showConnectForm/.test(src), 'операторские функции не импортируются');
  assert.match(mainJs, /params\.role !== 'host'/, 'main открывает сигналинг только для host-роли');
  // мультиоператор (волна v0.6.2): answer/ICE тегированы from=claimId — роутятся
  // в персональный pc оператора, и только при живом сеансе клиента
  assert.match(src, /if \(!state\.session\) break;[\s\S]{0,200}routeOperatorSignal\(msg\.from, msg\.data\)/,
    'answer/ICE роутятся в персональный pc оператора по сеансу клиента');
  assert.match(src, /case 'operator-joined':[\s\S]{0,300}attachOperator\(msg\.claimId/,
    'operator-joined поднимает персональный pc по claimId');
  assert.match(src, /attachOperator\(msg\.claimId, name, \{ rejoin: true \}\)\.catch/,
    'attachOperator вызывается с .catch — не роняет approved-ветку; operator-joined — как rejoin');
  assert.match(src, /case 'operator-left':[\s\S]{0,200}dropOperator\(msg\.claimId\)/,
    'operator-left снимает персональный pc, сеанс живёт');
  // живая приёмка v0.6.2: sync-функция с ранними return + .catch() снаружи =
  // TypeError «reading 'catch'» и падение startHostRtc сразу после «Разрешить»
  const media = readFileSync(path.join(dir, 'session-media.js'), 'utf8');
  assert.match(media, /export async function attachOperator\(/,
    'attachOperator — async: ранние выходы возвращают Promise, .catch снаружи безопасен');
  // живая находка 22.10: повторный operator-joined того же claim с pc без ответа
  // (offer ушёл, пока WS оператора ещё не было) — пересоздать pc с новым offer
  assert.match(media, /const alive = pc && pc\.remoteDescription && \['connected', 'connecting'\]\.includes\(pc\.connectionState\);\s*if \(!rejoin \|\| alive\) return;\s*dropOperator\(claimId\);/,
    'rejoin: живой pc не трогаем, неотвеченный/упавший — пересоздаём');
  assert.match(src, /case 'ended':[\s\S]{0,300}clientShow\('ended'\)/, 'конец сеанса — экран завершения клиента');
});

test('CSP: стили только styles.css, без inline-стилей и inline-скриптов', () => {
  assert.ok(!/\sstyle="/.test(html), 'найден inline style');
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), 'найден inline script');
  assert.match(html, /<link rel="stylesheet" href="styles.css">/);
  // Словари i18n — ES-модули (SEC-005): грузятся через script-src 'self', fetch не
  // нужен — connect-src file: в CSP быть не должно (исторически его отсутствие
  // при JSON-словарях убивало весь граф модулей, SMOKE 03). Проверяем сам атрибут
  // content мета-тега, а не весь HTML: в поясняющем комментарии слов быть не должно.
  const csp = /<meta http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] ?? '';
  assert.match(csp, /connect-src 'self';/, 'в CSP нет connect-src');
  assert.ok(!/connect-src[^;]*file:/.test(csp), 'connect-src не должен содержать file: (словари — ES-модули)');
});

test('рендерер и словари не импортируют JSON: без connect-src file: такой импорт молча убил бы страницу (ревью 1.13 P2-17)', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = [];
  for (const d of ['renderer', 'renderer/views', 'locales', 'lib']) {
    for (const f of readdirSync(path.join(root, d))) if (/\.(m?js)$/.test(f)) files.push(path.join(root, d, f));
  }
  const offenders = files.filter((f) => /(?:import[^;]*['"][^'"]+\.json['"])|(?:with\s*\{\s*type:\s*['"]json['"])/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(offenders.map((f) => path.relative(root, f)), []);
});

test('getSettings отдаёт фактическую версию, футер её показывает', () => {
  assert.match(mainJs, /createRequire\(import\.meta\.url\)\('\.\.\/package\.json'\)/);
  assert.match(mainJs, /version:\s*app\.isPackaged\s*\?\s*app\.getVersion\(\)\s*:\s*pkg\.version/);
  assert.match(html, /id="app-footer"/);
  assert.match(html, /id="app-version"/);
  assert.match(allJs, /if \(s\.version\)/);
});

// ---- i18n (таск 02): словари, data-i18n, отсутствие строк-литералов в UI ----

import ru from '../locales/ru.mjs';
import en from '../locales/en.mjs';

const serverPages = readFileSync(path.join(import.meta.dirname, '..', '..', 'server', 'pages.mjs'), 'utf8');
const serverLanding = readFileSync(path.join(import.meta.dirname, '..', '..', 'server', 'landing.mjs'), 'utf8');
const uiSources = jsFiles.map((f) => [f, readFileSync(f, 'utf8')]);
uiSources.push(['server/pages.mjs', serverPages], ['server/landing.mjs', serverLanding]);

test('каждый data-i18n* ключ из index.html есть в словарях ru и en', () => {
  const keys = [...html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length > 50, 'статические строки HTML должны быть помечены data-i18n');
  for (const key of new Set(keys)) {
    assert.ok(key in ru, `ключ «${key}» из index.html отсутствует в словаре ru`);
    assert.ok(key in en, `ключ «${key}» из index.html отсутствует в словаре en`);
  }
});

test('эвристика: кириллица в index.html только под data-i18n* — текст-ноды и атрибуты', () => {
  const cyrRe = /[\u0400-\u04FF]/;
  // Атрибуты: у переводимого атрибута обязана быть своя data-i18n-* метка,
  // в непереводимых атрибутах кириллицы быть не должно вовсе.
  const markers = {
    'aria-label': 'data-i18n-aria-label',
    title: 'data-i18n-title',
    placeholder: 'data-i18n-placeholder',
    alt: 'data-i18n-alt',
  };
  for (const m of html.matchAll(/<([a-zA-Z][^>\s]*)(\s[^>]*)?>/g)) {
    const [, tag, attrs = ''] = m;
    for (const a of attrs.matchAll(/\s([a-zA-Z-]+)="([^"]*)"/g)) {
      const [, attr, value] = a;
      if (!cyrRe.test(value) || attr.startsWith('data-i18n')) continue;
      const marker = markers[attr];
      assert.ok(
        marker !== undefined && attrs.includes(`${marker}="`),
        `кириллический атрибут ${attr}="…" у <${tag}> без метки ${marker ?? 'data-i18n*'}`,
      );
    }
  }
  // Текст-ноды: кириллица допустима только как fallback внутри элемента с
  // data-i18n / data-i18n-html (до applyI18n). Комментарии — не текст-ноды.
  const body = html.replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  for (const part of body.split(/(<[^>]+>)/g)) {
    if (!part) continue;
    if (part.startsWith('<')) {
      if (part.startsWith('</')) stack.pop();
      else if (!part.endsWith('/>')) stack.push(part);
    } else if (cyrRe.test(part)) {
      const marked = stack.some((open) => /\sdata-i18n(?:-html)?=/.test(open));
      assert.ok(marked, `кириллическая текст-нода без data-i18n: «${part.trim().slice(0, 40)}»`);
    }
  }
});

test('эвристика: в UI-модулях и серверных страницах нет кириллических строк-литералов', () => {
  // Ищем кириллицу только внутри строковых литералов — комментарии на русском разрешены.
  const literalRe = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/g;
  const cyrRe = /[\u0400-\u04FF]/;
  const exceptions = new Set([]); // оправданные литералы, пофайлово: 'путь:литерал'
  for (const [name, src] of uiSources) {
    for (const lit of src.match(literalRe) ?? []) {
      if (cyrRe.test(lit)) {
        assert.ok(exceptions.has(`${name}:${lit}`), `кириллический литерал в ${name}: ${lit.slice(0, 60)}`);
      }
    }
  }
});

test('ключи t(\'…\') из кода UI существуют в обоих словарях', () => {
  for (const [name, src] of uiSources) {
    for (const m of src.matchAll(/\bt\('([^']+)'/g)) {
      const key = m[1];
      assert.ok(key in ru, `t('${key}') в ${name}: ключа нет в словаре ru`);
      assert.ok(key in en, `t('${key}') в ${name}: ключа нет в словаре en`);
    }
  }
});

test('причины завершения сеанса переведены для всех известных кодов', () => {
  const reasons = ['ended', 'denied', 'host-lost', 'operator-lost', 'lease-expired', 'server-restart', 'signal-lost', 'rtc'];
  for (const r of reasons) {
    assert.ok(`end.${r}` in ru, `ключ end.${r} отсутствует в словаре ru`);
    assert.ok(`end.${r}` in en, `ключ end.${r} отсутствует в словаре en`);
  }
});

// ---- security-hardening проводка main-процесса (SEC-001/003/004/010) ----

test('main: агент передаёт консольного пользователя в терминал (SEC-001)', () => {
  assert.match(mainJs, /resolveConsoleUser\(\{ platform: process\.platform \}\)/);
  assert.match(mainJs, /consoleUser: consoleUser\.user/);
  assert.match(mainJs, /uid: consoleUser\.uid/);
});

test('main: окно моста закрыто для окон/навигации, разрешения — по allowlist (SEC-003/004)', () => {
  const bridge = /function createAgentRtc\([\s\S]*?\n\}/.exec(mainJs)?.[0] ?? '';
  assert.match(bridge, /setWindowOpenHandler/, 'мост не открывает окон');
  assert.match(bridge, /will-navigate/, 'мост не навигируется');
  assert.match(mainJs, /setPermissionRequestHandler/, 'запросы разрешений обрабатываются явно');
  assert.match(mainJs, /permission === 'clipboard-sanitized-write' \|\| permission === 'fullscreen'/, 'allowlist: только clipboard-sanitized-write и fullscreen');
  // захват экрана: getDisplayMedia приходит в хендлер как 'media' (общий медиа-путь
  // Electron 44), 'display-capture' — только в Permissions API; оба разрешаются
  // только при выбранном источнике сеанса (ревью GLM-5.3, подтверждено прогоном)
  assert.match(mainJs, /permission === 'media' \|\| permission === 'display-capture'/, 'media/display-capture разрешены');
  assert.match(mainJs, /setPermissionCheckHandler/, 'синхронные проверки разрешений — той же политикой');
  // гигиена: источник и его разрешение умирают вместе с сеансом
  assert.match(mainJs, /selectedSource = null; \/\/ разрешение 'media' привязано к источнику/, 'selectedSource очищается в stopSignal');
});

test('main: автоустановка при выходе только после подтверждения (SEC-010)', () => {
  assert.match(mainJs, /updateInstallDecision/);
  assert.match(mainJs, /dialog\.showMessageBox/, 'подтверждение — dialog-баннер');
  assert.match(mainJs, /autoInstallOnAppQuit = false/, 'по умолчанию установка выключена');
  // Механика (BaseUpdater.executeDownload → addQuitHandler): свой quit-хук
  // electron-updater ставит сразу ПОСЛЕ возврата из обработчика и лишь при
  // autoInstallOnAppQuit=true в тот момент. Продукт от хука не зависит: до
  // первого await диалога в обработчике флага true быть не должно — иначе хук
  // зарегистрируется и поставит обновление при любом выходе с кодом 0, включая
  // закрытое окно при открытом диалоге (ревью 10.10; ранее U-4, приёмка 09.10 —
  // обратная крайность: флаг только после диалога делал подтверждение мёртвым).
  // Отказ после диалога оставляет флаг в false; установка — только через
  // will-quit по updateOnQuitVersion (явное «Обновить сейчас»). macOS —
  // исключение: MacUpdater не имеет quit-хука и гейтит Squirrel-фетч тем же
  // флагом в момент emit — false убивает весь mac-путь (ревью 10.10, P2-1),
  // поэтому там платформенный сплит с честной оговоркой про Squirrel-семантику.
  const handler = /autoUpdater\.on\('update-downloaded',[\s\S]*?\n {2}\}\);/.exec(mainJs)?.[0] ?? '';
  assert.ok(handler, 'обработчик update-downloaded найден');
  const dialogAsk = handler.search(/await dialog\.showMessageBox/);
  assert.ok(dialogAsk >= 0, 'подтверждение — dialog-баннер внутри обработчика');
  const darwinGate = handler.search(/autoInstallOnAppQuit = process\.platform === 'darwin'/);
  assert.ok(darwinGate >= 0 && darwinGate < dialogAsk, 'mac-ветка: платформенный сплит до диалога — иначе MacUpdater не инициирует Squirrel-фетч');
  const consentTrue = handler.search(/autoInstallOnAppQuit = true/);
  assert.ok(consentTrue === -1 || consentTrue > dialogAsk, 'до диалога флага true быть не должно — иначе зарегистрируется тихий quit-хук updaterа');
  // \r? — на Windows-раннере рабочий дуб checkout'ается с CRLF
  const consentGate = handler.search(/autoInstallOnAppQuit = false;\r?\n {6}bootLog/);
  assert.ok(consentGate > dialogAsk, 'после диалога отказ оставляет флаг в false (SEC-010)');
  assert.match(handler, /updateOnQuitVersion = version;\r?\n {4}autoUpdater\.autoInstallOnAppQuit = true/, 'явное согласие возвращает флаг в true');
  assert.match(handler, /gate\.isOpen\(\)/, 'активный сеанс не рвётся кнопкой обновления');
  assert.match(handler, /app\.quit\(\)/, '«Обновить сейчас» — честный выход приложения');
  // Находка 10.10.2026: quit-хук electron-updater'а молча пропускал установку
  // при exitCode ≠ 0 и не перезапускал приложение — пользователь видел «ничего
  // не произошло». Теперь в will-quit (после before-quit-очистки) — тихая
  // установка с перезапуском (--force-run).
  const willQuit = /app\.on\('will-quit',[\s\S]*?\n\}\);/.exec(mainJs)?.[0] ?? '';
  assert.ok(willQuit, 'will-quit обработчик обновления найден');
  assert.match(willQuit, /quitAndInstall\(true, true\)/, 'тихая установка с перезапуском');
  assert.match(willQuit, /updateOnQuitVersion/, 'установка только подтверждённого обновления');
});

// ---- SEC-002 (desktop): входящий буфер оператора не пишется автоматически ----

test('буфер клиента помощи: запись только из канала оператора и только за тумблером', () => {
  const services = readFileSync(path.join(dir, 'session-services.js'), 'utf8');
  // входящий буфер оператора (SEC-002, только по кнопке) — в программе оператора
  // с сервера (web-operator.test); в главном окне enot.copy в сеансе — одно место
  const sessionCopies = [...services.matchAll(/\benot\.copy\(/g)].length;
  assert.equal(sessionCopies, 1, 'в session-services.js enot.copy только в клиентском канале');
  assert.match(services, /if \(msg && state\.clip\.client\) enot\.copy/, 'запись — за тумблером клиента');
  assert.match(allJs, /clip: \{ client: true \}/, 'синхронизация буфера клиента включена по умолчанию (решение 27.09)');
  assert.match(html, /id="clip-client-toggle" checked/, 'клиентский тоггл буфера отмечен по умолчанию');
  assert.match(services, /state\.role !== 'client' \|\| !state\.clip\.client/, 'исходящий буфер — только с вкладки клиента и за тумблером');
});

test('крест: revoke сеанса — ДО app.quit, не внутри before-quit (№9-хвост, ревью v0.4.7)', () => {
  // Electron не ждёт промисы в before-quit: fetch session.end проигрывал гонку
  // выходу процесса — сеанс умирал host-lost после всего грейса, оператор 30 с
  // смотрел «переподключается» на намеренное закрытие (крест-тест 01.10)
  assert.match(mainJs, /const revokeDone = \(api\.hostSessionId && api\.hostToken\)/,
    'window-all-closed взводит revoke до quit');
  assert.match(mainJs, /revokeDone\.then\(\(\) => \{[\s\S]{0,80}app\.quit\(\)/,
    'quit только после revoke (бюджет 1.2 с)');
  assert.match(mainJs, /session\.end[\s\S]{0,60}asHost: true/, 'revoke гасит сеанс как хост');
});

test('A-6 (25.10): revoke сеанса стартует по close главного окна, один запрос на сеанс', () => {
  // На ВМ Windows разбор окон до window-all-closed занимал 0,6–1,3 с — сеанс жил это время
  assert.match(mainJs, /win\.on\('close', \(\) => \{ void startHostRevoke\(\); \}\)/, 'close окна запускает revoke сразу');
  assert.match(mainJs, /if \(hostRevoke\?\.sessionId === api\.hostSessionId\) return hostRevoke\.promise/,
    'повторный вызов ждёт тот же запрос, а не шлёт второй');
  assert.match(mainJs, /Promise\.race\(\[startHostRevoke\(\), new Promise/, 'window-all-closed ждёт тот же revoke (бюджет 1.2 с)');
  const ends = [...mainJs.matchAll(/api\.request\('session\.end', \{ sessionId: api\.hostSessionId, asHost: true \}\)/g)].length;
  assert.equal(ends, 1, 'revoke при закрытии отправляется из одного места — startHostRevoke');
});

// ---- Волна C (мультиоператор: арбитраж ввода W-C4 + видеокап W-C5) ----

test('W-C4: события ввода уходят в main с opKey; claim/release перехватываются до валидации', () => {
  const services = readFileSync(path.join(dir, 'session-services.js'), 'utf8');
  assert.match(services, /enot\.input\(m\.data, opKey\)/,
    'enot.input обязан нести opKey — иначе main не отличит операторов');
  assert.match(services, /svc\.type === 'claim-input'[\s\S]{0,120}enot\.inputClaim\(opKey\)/,
    'claim-input уходит в main IPC-мостом');
  assert.match(services, /svc\.type === 'release-input'[\s\S]{0,120}enot\.inputRelease\(opKey\)/,
    'release-input уходит в main IPC-мостом');
  assert.match(services, /parseControlMessage\(m\.data\)[\s\S]{0,700}return;[^\n]*\r?\n[\s\S]{0,40}\}\r?\n\s*if \(handleHostInputAction\(ch, m\.data, opKey\)\) return;\r?\n\s*enot\.input\(m\.data, opKey\)/,
    'служебное сообщение (в т.ч. битое служебное и действия окна управления) не падает в enot.input');
  // ADR 0035: передача конкретному и «только смотреть» — тоже в main
  assert.match(services, /svc\.type === 'pass-input'[\s\S]{0,120}enot\.inputPass\?\.\(opKey, svc\.to\)/);
  assert.match(services, /svc\.type === 'view-only'[\s\S]{0,120}enot\.inputViewOnly\?\.\(opKey, svc\.on\)/);
});

test('W-C4: main держит фильтр арбитража ДО idle-таймера и инъекции; кнопки/статус в разметке', () => {
  // фильтр раньше lastInputAt: idle-таймер считает только разрешённые события
  const inputHandler = /ipcMain\.handle\('enot:input', \(e, ev, opKey = 'primary'\) => \{[\s\S]*?\n {2}\}\);/.exec(mainJs)?.[0] ?? '';
  assert.ok(inputHandler, 'обработчик enot:input найден');
  const gatePos = inputHandler.search(/inputArbiter\.isAllowed/);
  const idlePos = inputHandler.search(/lastInputAt = Date\.now/);
  assert.ok(gatePos >= 0 && idlePos > gatePos, 'arbiter.isAllowed обязан стоять раньше lastInputAt');
  assert.match(inputHandler, /reason: 'input-not-granted'/, 'честный отказ отброшенному вводу');
  // IPC-набор арбитража
  for (const ch of ['enot:input-claim', 'enot:input-release', 'enot:input-attach', 'enot:input-drop']) {
    assert.ok(mainJs.includes(ch), `main обязан держать канал ${ch}`);
  }
  assert.match(mainJs, /inputArbiter\.reset\(\)/, 'сброс арбитра в stopSignal — операторы не переживают сеанс');
  // preload-мост
  const preload = readFileSync(path.join(dir, '..', 'preload.cjs'), 'utf8');
  for (const m of ['inputClaim', 'inputRelease', 'inputAttach', 'inputDrop', 'onInputActive']) {
    assert.ok(preload.includes(m), `preload обязан выставлять ${m}`);
  }
  // UI клиента: бейдж «кто управляет» (кнопки оператора — в программе оператора)
  assert.match(html, /id="client-control-note"/, 'бейдж «кто управляет» у клиента');
  // grants: рассылка по per-op input-каналам + бейдж
  const media = readFileSync(path.join(dir, 'session-media.js'), 'utf8');
  assert.match(media, /enot\.onInputActive[\s\S]{0,400}input-grant/,
    'смена активного рассылает grants по input-каналам операторов');
  assert.match(media, /enot\.inputAttach\(claimId\)/, 'attach оператора в attachOperatorNow');
  assert.match(media, /enot\.inputDrop\(claimId\)/, 'drop оператора в dropOperator');
  assert.ok('client.controlBy' in ru && 'client.controlBy' in en, 'ключ client.controlBy');
});

test('W-C5: cap видеослотов — сверх 3 операторов pc без видео + честный session-info', () => {
  const media = readFileSync(path.join(dir, 'session-media.js'), 'utf8');
  assert.match(media, /videoAllowed\(videoOperatorCount\(\)\)/,
    'attachOperatorNow решает видеослот чистой функцией multiop-limits');
  assert.match(media, /noVideo: !grantVideo/, 'оператор помечен деградированным');
  const services = readFileSync(path.join(dir, 'session-services.js'), 'utf8');
  assert.match(services, /'video-slots-full'/, 'session-info о занятых слотах по input-каналу');
});

test('W-C0: not_approved не роняет UI клиента (ранний join второго оператора)', () => {
  const src = readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.match(src, /msg\.code === 'not_approved' && state\.session[\s\S]{0,80}break/,
    'ошибка not_approved при живом сеансе тихо игнорируется — scheduleReattach доиграет');
});


// ---- Приёмка C+D (16.10): host fan-out чата операторов + начальный input-grant ----
// Функциональный DOM-шим: session-services.js исполняется по-настоящему (модуль
// верхнего уровня вешает листенеры — фейк их просто принимает), wireHostChannel
// гоняется на фейковых DataChannel двух операторов.

test('C+D/G2: сообщение оператора релеится чат-каналам остальных операторов (host fan-out, метка автора)', async () => {
  const el = () => ({
    value: '', textContent: '', className: '', innerHTML: '', dataset: {},
    classList: { add() {}, remove() {} },
    appendChild() {}, append() {},
    addEventListener() {}, removeEventListener() {},
    querySelectorAll: () => [], querySelector: () => null,
    scrollTop: 0, scrollHeight: 0, files: [],
  });
  const widgetMsgs = [];
  globalThis.document = {
    getElementById: () => el(),
    createElement: () => el(),
    createTextNode: () => ({}),
    querySelector: () => el(),
    addEventListener() {}, removeEventListener() {},
    getSelection: () => '',
  };
  globalThis.window = { enot: { chatWidgetMsg: (v) => widgetMsgs.push(String(v)) } };
  try {
    const { wireHostChannel } = await import(pathToFileURL(path.join(dir, 'session-services.js')).href);
    const { state } = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const mkCh = (label) => ({
      label, readyState: 'open', binaryType: '', onmessage: null, onopen: null, onclose: null,
      sent: [],
      send(data) { this.sent.push(data); },
      close() { this.readyState = 'closed'; },
    });
    state.operators.clear();
    state.inputActiveClaimId = null;
    // G2: у op1 есть имя (operator-joined принёс), у op2 — нет (старый формат)
    state.operators.set('op1', { dcs: {}, name: 'Макс' });
    state.operators.set('op2', { dcs: {} });
    const op1chat = mkCh('chat'); const op2chat = mkCh('chat');
    wireHostChannel(op1chat, 'op1');
    wireHostChannel(op2chat, 'op2');
    op1chat.onmessage({ data: JSON.stringify({ type: 'chat', text: 'привет от op1' }) });
    assert.deepEqual(op2chat.sent, [JSON.stringify({ type: 'chat', text: 'привет от op1', from: 'operator', name: 'Макс' })],
      'сообщение op1 дошло op2 с меткой автора from+name (G2)');
    assert.deepEqual(op1chat.sent, [], 'отправителю не эхаем его же сообщение');
    assert.deepEqual(widgetMsgs, ['привет от op1'], 'чат-виджет хоста по-прежнему получает сообщение');
    op2chat.onmessage({ data: JSON.stringify({ type: 'chat', text: 'ответ op2' }) });
    assert.deepEqual(op1chat.sent, [JSON.stringify({ type: 'chat', text: 'ответ op2', from: 'operator' })],
      'ответ op2 дошёл op1; без имени поле name не ставится (старый operator-joined)');
    // G2: метку ставит ТОЛЬКО хост — попытка оператора подписаться «хостом»
    // перезаписывается: в провод уходит from:'operator', не 'host'
    op1chat.onmessage({ data: JSON.stringify({ type: 'chat', text: 'спуф', from: 'host' }) });
    assert.deepEqual(op2chat.sent[1], JSON.stringify({ type: 'chat', text: 'спуф', from: 'operator', name: 'Макс' }),
      'подделка from:host оператором перезаписывается меткой operator (метку ставит хост)');
  } finally {
    delete globalThis.document;
    delete globalThis.window;
  }
});


test('C+D (P3-1): при открытии input-канала оператору сливается текущий input-grant', async () => {
  const el = () => ({
    value: '', textContent: '', className: '', innerHTML: '', dataset: {},
    classList: { add() {}, remove() {} },
    appendChild() {}, append() {},
    addEventListener() {}, removeEventListener() {},
    querySelectorAll: () => [], querySelector: () => null,
    scrollTop: 0, scrollHeight: 0, files: [],
  });
  globalThis.document = {
    getElementById: () => el(),
    createElement: () => el(),
    createTextNode: () => ({}),
    querySelector: () => el(),
    addEventListener() {}, removeEventListener() {},
    getSelection: () => '',
  };
  globalThis.window = { enot: {} };
  try {
    const { wireHostChannel } = await import(pathToFileURL(path.join(dir, 'session-services.js')).href);
    const { state } = await import(pathToFileURL(path.join(dir, 'state.js')).href);
    const mkCh = (label) => ({
      label, readyState: 'open', binaryType: '', onmessage: null, onopen: null, onclose: null,
      sent: [],
      send(data) { this.sent.push(data); },
      close() { this.readyState = 'closed'; },
    });
    state.operators.clear();
    state.operators.set('op1', { dcs: {} });
    state.operators.set('op2', { dcs: {} });
    // событие input-active уже пришло (канал ещё не открыт был) — кэш в state
    state.inputActiveClaimId = 'op1';
    const op1input = mkCh('input'); const op2input = mkCh('input');
    wireHostChannel(op1input, 'op1');
    wireHostChannel(op2input, 'op2');
    const grant = (ch) => ch.sent.map((s) => JSON.parse(s)).filter((m) => m.type === 'input-grant');
    assert.deepEqual(grant(op1input), [{ type: 'input-grant', granted: true }],
      'активный оператор узнаёт своё состояние на открытии канала');
    assert.deepEqual(grant(op2input), [{ type: 'input-grant', granted: false }],
      'второй оператор честно видит «только просмотр»');
    // деградация W-C5 не съедает грант: noVideo-оператору уходят и grant, и session-info
    state.operators.set('op3', { dcs: {}, noVideo: true });
    const op3input = mkCh('input');
    wireHostChannel(op3input, 'op3');
    const parsed3 = op3input.sent.map((s) => JSON.parse(s));
    assert.ok(parsed3.some((m) => m.type === 'input-grant' && m.granted === false), 'грант ушёл и noVideo-оператору');
    assert.ok(parsed3.some((m) => m.type === 'session-info' && m.reason === 'video-slots-full'), 'session-info на месте');
  } finally {
    delete globalThis.document;
    delete globalThis.window;
  }
});

// ADR 0041: единое двухколоночное главное окно — умное поле type="text" (НЕ password),
// прямое подключение через connectDirect в одно окно управления ПК, корпоративная консоль
// по кнопке «Консоль» (openManagementConsole), токены и пароли не покидают main-процесс.
test('единое нативное главное окно: умный ввод, connectDirect, консоль и изоляция секретов (ADR 0041)', () => {
  const preload = readFileSync(path.join(dir, '..', 'preload.cjs'), 'utf8');
  for (const gone of ['op-legacy', 'op-login', 'op-work', 'op-remote', 'password-overlay', 'totp-overlay']) {
    assert.ok(!html.includes(`id="${gone}"`), `в главном окне нет ${gone}`);
  }
  for (const gone of ['operator-view.js', 'operator-input.js', 'contacts.js', 'history.js', 'team.js']) {
    assert.ok(!jsFiles.some((f) => f.endsWith(gone)), `модуль ${gone} удалён`);
  }
  assert.match(html, /id="remote-input"[^>]*type="text"/, 'поле подключения к ПК — type="text", не password');
  assert.ok(!/id="remote-input"[^>]*type="password"/.test(html), 'ссылка не маскируется как пароль');
  assert.ok(!/opCredentials/.test(preload) && !/'enot:opCredentials/.test(mainJs), 'старого моста кредов в главном окне нет');
  for (const m of ['openOperatorWindow', 'openManagementConsole', 'connectDirect', 'authLogin', 'authLogout', 'openSystemSettings', 'requestPermission', 'setTheme', 'downloadRelayFile']) {
    assert.ok(preload.includes(m), `preload выставляет ${m}`);
  }
  assert.match(mainJs, /ipcMain\.handle\('enot:openOperatorWindow'/);
  assert.match(mainJs, /ipcMain\.handle\('enot:openManagementConsole'/);
  assert.match(mainJs, /ipcMain\.handle\('enot:connectDirect'/);
  assert.match(mainJs, /ipcMain\.handle\('enot:setTheme'/);
  assert.match(mainJs, /ipcMain\.handle\('enot:requestPermission'/);
  // мост api.mjs принимает только операции клиента помощи
  const api = readFileSync(path.join(dir, '..', 'lib', 'api.mjs'), 'utf8');
  const ops = /const OPERATIONS = \{([\s\S]*?)\n\};/.exec(api)?.[1] ?? '';
  for (const gone of ['login', 'session.claim', 'contacts.', 'members.', 'invites.', 'history.list', 'audit.list', 'totp.', 'password.change']) {
    assert.ok(!ops.includes(`'${gone}`) && !ops.includes(`  ${gone}:`), `операции ${gone} нет в мосте главного окна`);
  }
});

// ADR 0042: разделённые вкладки «Этот компьютер» | «Подключиться», тёмная/светлая тема,
// убран выбор политики доступа (#host-policy), прямой вход по ID+паролю и мастер прав ОС.
test('ADR 0042: разделённые экраны, переключение тем, отсутствие #host-policy и мастер прав ОС', () => {
  const css = readFileSync(path.join(dir, 'styles.css'), 'utf8');
  const appSrc = readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.ok(!html.includes('id="host-policy"'), 'выбор политики входящего доступа (#host-policy) удалён');
  assert.match(html, /id="main-tabs"[^>]*role="tablist"/, 'верхний переключатель вкладок на месте');
  assert.match(html, /id="tab-this-pc"[^>]*aria-selected="true"/, 'вкладка «Этот компьютер» активна при запуске');
  assert.match(html, /id="tab-connect"[^>]*aria-selected="false"/, 'вкладка «Подключиться» отделена');
  assert.match(html, /<section id="view-connect"[^>]*class="[^"]*\bhidden\b/, 'экран «Подключиться» скрыт на старте');
  assert.match(html, /id="toggle-accept" checked/, 'тумблер «Принимать подключения» включён по умолчанию');
  assert.match(html, /id="btn-theme-toggle"/, 'кнопка переключения темы в шапке');
  assert.match(html, /id="firstrun-perms-list"/, 'чек-лист разрешений ОС на экране первого запуска');
  assert.match(html, /id="btn-firstrun-skip"/, 'кнопка пропуска прав для тех, кто только подключается');
  assert.match(css, /:root\[data-theme="dark"\]/, 'тёмная тема (Концепт A) в CSS');
  assert.match(css, /:root\[data-theme="light"\]/, 'светлая тема (Концепт B) в CSS');
  assert.match(mainJs, /autoApprovePassword:\s*!nextSessionForJoin && effectiveMode !== 'confirm_always'/, 'main создаёт хост-сеанс с политикой accessMode (по умолчанию автоподтверждение по паролю)');
  assert.match(html, /id="host-access-mode"/, 'селектор 3 режимов входа (Волна 1) на экране «Этот компьютер»');
  assert.match(html, /id="btn-restart-wait"/, 'кнопка «Начать заново» на экране ожидания');
  assert.match(html, /id="btn-agent-oneclick"/, 'кнопка 1-клик домашнего агента в настройках');
  assert.match(mainJs, /const autoApproved = connect\?\.autoApproved === true;/, 'openOperatorSessionWindow пробрасывает autoApproved в окно управления');
  assert.match(appSrc, /if \(msg\.autoApproved === true\)/, 'app.js не показывает окно согласия при входе по ID+паролю');
  const introPos = appSrc.indexOf("setI18nText(intro, 'data-i18n-html'");
  const opNamePos = appSrc.indexOf("text($('consent-operator'), callerDisplay)");
  assert.ok(introPos > 0 && opNamePos > introPos, 'имя звонящего записывается в #consent-operator ПОСЛЕ setI18nText (P1-1)');
});

// Регресс этапа 3 (найден живой приёмкой на лабе): main звал api.clearAuth(),
// удалённый вместе с токеном оператора, — before-quit падал и приложение не
// выходило. Каждый метод api.*(), который зовёт main, обязан существовать.
test('main: все вызовы api.<метод>() есть у createApi', async () => {
  const { createApi } = await import(pathToFileURL(path.join(dir, '..', 'lib', 'api.mjs')).href);
  const api = createApi({ baseUrl: 'http://127.0.0.1:9' });
  const called = new Set([...mainJs.matchAll(/\b(?:api|old)\.([a-zA-Z]+)\(/g)].map((m) => m[1]));
  assert.ok(called.has('request') && called.has('clearSessionTokens'), 'main зовёт api.request/clearSessionTokens');
  for (const m of called) assert.equal(typeof api[m], 'function', `api.${m} вызывается в main, но его нет в createApi`);
});

test('ADR 0044: диагностика в настройках, оверлей указки (sandbox/CSP), харденинг chatWidgetWin и P3-фиксы', () => {
  for (const id of ['diag-box', 'btn-diag-run', 'diag-list', 'diag-actions', 'btn-diag-copy', 'btn-diag-export', 'diag-status']) {
    assert.ok(html.includes(`id="${id}"`), `index.html: нет элемента диагностики «${id}»`);
  }
  const ovlHtml = readFileSync(path.join(dir, 'annotate-overlay.html'), 'utf8');
  assert.match(ovlHtml, /default-src 'none'; script-src 'self'; style-src 'self'/, 'CSP оверлея строгий и без unsafe-inline');
  assert.match(mainJs, /setIgnoreMouseEvents\(true/, 'оверлей кликабельно-прозрачный (click-through)');
  assert.match(mainJs, /if \(!gate\.isOpen\(\) \|\| signalRole !== 'host'\) return \{ ok: false, reason: 'session-not-open' \}/, 'аннотации закрыты воротами сеанса');
  assert.match(mainJs, /if \(hostStreamPaused\) return \{ ok: false, reason: 'screen-paused' \}/, 'аннотации не рисуют поверх скрытого экрана');
  assert.match(mainJs, /chatWidgetWin\.webContents\.on\('will-navigate'/, 'chatWidgetWin запрещает навигацию');
  assert.match(mainJs, /chatWidgetWin\.webContents\.on\('render-process-gone'/, 'chatWidgetWin убирается при краше рендерера');
  assert.match(mainJs, /const tmp = `\$\{tokenPath\}\.tmp\.\$\{process\.pid\}`;/, 'agent-token.json пишется атомарно');

  const root = path.join(dir, '..', '..');
  const winBat = readFileSync(path.join(root, 'client', 'agent-service', 'windows-install.bat'), 'utf8');
  assert.ok(!/find\.exe\s+\/i\s+"RUNNING"/i.test(winBat), 'windows-install.bat больше не зависит от английского вывода sc.exe');
  const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /chmod -R a\+rX \/app/, 'Dockerfile защищён от строгого umask 077');
});
