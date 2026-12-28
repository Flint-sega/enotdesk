import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Шов 3 (interfaces.md): контракт рендерера расширяется на браузерного оператора.
// web/operator.html обязан держать все id, которые ищет web/*.mjs; разметка —
// только через data-i18n*; словари — те же ru/en; кнопки не мёртвые; в JS-модулях
// страницы нет кириллических литералов (тексты только из словаря).

const webDir = path.join(import.meta.dirname, '..', '..', 'web');
// чтение нормализует CRLF→LF: checkout на Windows конвертит LF→CRLF, а шаблоны
// ниже матчат \n (семантика ассертов не меняется — это только концы строк)
const readSrc = (name) => readFileSync(path.join(webDir, name), 'utf8').replace(/\r\n/g, '\n');
const html = readSrc('operator.html');
const operatorJs = readSrc('operator.mjs');
const inputJs = readSrc('input-source.mjs');
const teamJs = readSrc('team.js'); // UI команды (admin): свои id/кнопки в operator.html
const recordsJs = readSrc('records.js'); // B6 этап 1: адресная книга, история, журнал, CSV
const accountJs = readSrc('account.js'); // B6 этап 3: смена пароля и 2FA (перенос из desktop)
const resumeJs = readSrc('machine-resume.mjs'); // RV-02-3: решение о повторном оффере machine-сеанса
const remoteToolsJs = readSrc('remote-tools.mjs'); // инструменты окна управления ПК
const opSessionToolsJs = readSrc('op-session-tools.mjs'); // контроллеры указки, записи, скриншотов и клавиатуры (CS-5)
const fmUiJs = readSrc('file-manager-ui.mjs'); // двухпанельный Файловый менеджер (Волна 3)
const allJs = `${operatorJs}\n${inputJs}\n${teamJs}\n${recordsJs}\n${accountJs}\n${resumeJs}\n${remoteToolsJs}\n${opSessionToolsJs}\n${fmUiJs}`;

import ru from '../locales/ru.mjs';
import en from '../locales/en.mjs';

test('web/operator.html: каждый data-i18n* ключ есть в словарях ru и en', () => {
  const keys = [...html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length > 20, 'статические строки страницы должны быть помечены data-i18n');
  for (const key of new Set(keys)) {
    assert.ok(key in ru, `ключ «${key}» отсутствует в словаре ru`);
    assert.ok(key in en, `ключ «${key}» отсутствует в словаре en`);
  }
});

test('web/*.mjs: ключи t(\'…\') существуют в обоих словарях', () => {
  for (const m of allJs.matchAll(/\bt\('([^']+)'/g)) {
    const key = m[1];
    assert.ok(key in ru, `t('${key}') в web: ключа нет в словаре ru`);
    assert.ok(key in en, `t('${key}') в web: ключа нет в словаре en`);
  }
});

test('web/operator.html: все id из JS страницы присутствуют в разметке', () => {
  const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const referenced = [...allJs.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(referenced.length > 15, 'JS страницы должен работать через $(id)');
  for (const id of new Set(referenced)) {
    assert.ok(htmlIds.has(id), `id «${id}» отсутствует в web/operator.html`);
  }
});

test('web/operator.html: анти-мёртвые-кнопки — каждая кнопка подключена в JS', () => {
  const buttons = [...html.matchAll(/<button[^>]*id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(buttons.length >= 9, 'на странице оператора есть живая панель кнопок');
  for (const id of buttons) {
    // team.js использует getElementById (у веб-модулей нет общего $-хелпера)
    const wired = new RegExp(`\\$\\('${id}'\\)|getElementById\\('${id}'\\)`).test(allJs);
    assert.ok(wired, `кнопка «${id}» есть в HTML, но не подключена в web/*.mjs`);
  }
});

test('web/*.mjs: кириллических строк-литералов нет — только словарь (как в renderer)', () => {
  const literalRe = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/g;
  const cyrRe = /[\u0400-\u04FF]/;
  for (const lit of allJs.match(literalRe) ?? []) {
    assert.ok(!cyrRe.test(lit), `кириллический литерал в web: ${lit.slice(0, 60)}`);
  }
});

test('web/operator.html: без inline-стилей и inline-скриптов (CSP script-src self)', () => {
  assert.ok(!/\sstyle="/.test(html), 'найден inline style');
  const scripts = [...html.matchAll(/<script([^>]*)>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1, 'подключается один модуль страницы');
  assert.match(scripts[0], /type="module" src="\/web\/operator\.mjs"/);
});

// ---- №15 (ретест 28–29.09): RTC-грейс оператора ≥ серверного graceMs ----

test('web/operator.mjs: peer-reconnecting держит видео-сеанс (rtc-hold), а не рвёт по 10с', () => {
  // hold взводится в обработчике peer-reconnecting — и только при живом сеансе
  // (осиротевшая страница hold не берёт, иначе он протечёт в следующий сеанс)
  assert.match(operatorJs, /case 'peer-reconnecting':[\s\S]{0,600}if \(state\.connect\) holdRtcLinkLost\(\)/,
    'peer-reconnecting должен взводить rtc-hold под guardом state.connect (№15)');
  // 10с-таймер самовозобновляется под hold и после его истечения рвёт честно:
  // assert на ВЫЗОВЫ clearRtcHold (определение исключено lookbehind'ом —
  // «косметическое» вхождение не должно маскировать удаление живого вызова,
  // ревью v0.4.6; живых вызовов два: connected + stopMedia)
  const clearCalls = operatorJs.match(/(?<!function )clearRtcHold\(\)/g) ?? [];
  assert.ok(clearCalls.length >= 2, `clearRtcHold живых вызова (connected + stopMedia), найдено: ${clearCalls.length}`);
  assert.match(operatorJs, /if \(rtcHoldActive\(\)\) \{ rtcGrace = setTimeout\(tick, 10_000\); return; \}[\s\S]{0,80}rtcLinkLost\(\)/,
    '10с-таймер должен ждать hold и разорвать сеанс после его истечения');
  // RV-02-3: failed при вернувшемся агенте — сначала восстановление, потом разрыв
  assert.match(operatorJs, /&& !rtcHoldActive\(\) && !resumeAfterFailure\(\)\) rtcLinkLost\(\)/,
    'ветка failed/closed должна уважать rtc-hold');
  // hold не длиннее server-grace + запас и не берётся при ENOT_GRACE_MS=0
  assert.match(operatorJs, /SIGNAL_GRACE_MS \+ 10_000/, 'hold считается от серверного graceMs');
  assert.match(operatorJs, /if \(ms <= 0\) return;/, 'ENOT_GRACE_MS=0: hold не взводится (fail-closed сервера)');
  // ревью v0.4.6: hold истёк, а pc так и не поднялся (в т.ч. failed ПРЯМО под
  // hold, без 'disconnected' до него) — честный разрыв вместо вечного зомби
  assert.match(operatorJs, /st === 'failed' \|\| st === 'closed'\) rtcLinkLost\(\)/,
    'истечение hold переоценивает pc — failed/closed под hold рвутся по расписанию');
  // гонка №15: локальный disconnected взводит hold до прихода серверного сигнала
  assert.match(operatorJs, /if \(!rtcHoldActive\(\) && SIGNAL_GRACE_MS > 0\) holdRtcLinkLost\(\)/,
    'disconnected держит hold сам, не дожидаясь peer-reconnecting от сервера');
});

test('web/operator.mjs: resumed не заявляет «Подключено» при мёртвом pc', () => {
  // конвенция «никогда не фейкуем успех»: сигналинг возвращается раньше медиа —
  // статус честно остаётся «переподключается» до фактического connected (ревью v0.4.6)
  assert.match(operatorJs, /case 'resumed':[\s\S]{0,500}connectionState === 'connected'/,
    'resumed обязан проверять состояние pc перед «Подключено»');
});

// ---- RV-02-3: восстановление экрана machine-сеанса после перезапуска агента ----
// Находка 22.12 (Win11, живьём): агент, убитый в сеансе, возвращается службой за
// секунду, но офферит оператор — нового оффера нет, экран мёртвый, сеанс
// «утверждён» без срока. Решение — в machine-resume.mjs (machine-resume.test.mjs);
// здесь — его проводка в страницу.

test('web/operator.mjs: RV-02-3 — экран machine-сеанса собирается заново, сеанс без экрана закрывается', () => {
  assert.match(operatorJs, /import \{ createMachineResume, createLinkWatch, RESUME_TIMEOUT_MS \} from '\.\/machine-resume\.mjs';/);
  // потерян агент (не коллега-оператор) — решение запоминает
  assert.match(operatorJs, /if \(msg\.role !== 'operator'\) resume\.onHostLost\(\)/);
  // resumed: решение по текущему pc; оффер в полёте не дублируется
  assert.match(operatorJs, /const back = state\.connect \? resume\.onHostBack\(resumePc\(\)\) : null;\n\s*if \(back === 'offer' && !offerStarting\) void resumeMachineOffer\(\);/,
    'по resumed страница офферит заново, если pc мёртв или оффер пропал');
  // старт видео вернувшегося агента — только настоящий start (spawning) и захват Linux/macOS;
  // статус хелпера (running с helperState) — не повод
  assert.match(operatorJs, /\(msg\.state === 'spawning' \|\| \(msg\.state === 'running' && !msg\.helperState\)\)\n\s*&& resume\.onVideoStarted\(resumePc\(\)\) === 'offer'\) void resumeMachineOffer\(\);/,
    'перезапущенный агент узнаётся по повторному запуску видео');
  // возраст pc: созданный до потери агента — к новому процессу не подойдёт
  assert.match(operatorJs, /const pc = new RTCPeerConnection\(\{ iceServers, iceTransportPolicy \}\);\n\s*pcBornAt = Date\.now\(\);/);
  assert.match(operatorJs, /function resumePc\(\) \{\n\s*return state\.pc\n\s*\? \{ state: state\.pc\.connectionState, hasRemote: !!state\.pc\.remoteDescription, bornAt: pcBornAt \}/,
    'вид pc для решения — состояние, наличие ответа и время создания');
  // ICE failed при вернувшемся агенте — сначала восстановление
  assert.match(operatorJs, /if \(resume\.onFailed\(\) !== 'offer'\) return false; \/\/ null или 'leave'\n\s*void resumeMachineOffer\(\);/);
  // экран поднялся: hold, контроль срока и счётчик офферов сбрасываются вместе
  assert.match(operatorJs, /clearRtcHold\(\); \/\/ связь вернулась — hold больше не нужен\n\s*stopResumeTimer\(\);[^\n]*\n\s*resume\.onConnected\(\);/);
  // без экрана сеанс машины не держим: уходим с закрытием на сервере, как помощник по ссылке
  assert.match(operatorJs, /if \(state\.connect\.guest \|\| state\.connect\.machineId\) leaveSession\('rtc', message\);\n\s*else showConnectForm\(message\);/,
    'rtcLinkLost: сеанс машины закрывается, а не остаётся «утверждённым»');
  assert.match(operatorJs, /if \(connection\?\.guest \|\| connection\?\.machineId\) leaveSession\('rtc', t\('common\.serverError'\)\);/,
    'ошибка сигналинга machine-сеанса тоже закрывает сеанс');
  // каждый оффер machine-сеанса — под контролем срока
  assert.match(operatorJs, /sendSignal\(\{ description: \{ type: 'offer', sdp: pc\.localDescription\.sdp \} \}\);\n\s*armOfferWatch\(\);/,
    'после оффера машины взводится контроль срока');
  const watch = operatorJs.match(/function armOfferWatch\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(watch, /\}, RESUME_TIMEOUT_MS\);/);
  assert.match(watch, /resume\.onOfferTimeout\(resumePc\(\), Date\.now\(\) - pcBornAt\)/);
  assert.match(watch, /action === 'offer'\) void resumeMachineOffer\(\);\n\s*else if \(action === 'leave'\) rtcLinkLost\(\);[^\n]*\n\s*else if \(action === 'wait'\) armOfferWatch\(\);/,
    'оффер заново, выход или отсрочка — только по решению модуля');
  // повторный оффер: прежний pc закрывается ДО нового оффера
  const resumeFn = operatorJs.match(/async function resumeMachineOffer\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(resumeFn, /if \(!state\.connect\?\.machineId \|\| offerStarting\) return;/,
    'повторный оффер — только machine-сеанс и не поверх собирающегося');
  assert.ok(resumeFn.indexOf('state.pc?.close()') !== -1 && resumeFn.indexOf('state.pc?.close()') < resumeFn.indexOf('await machineOffer()'),
    'прежний pc закрывается до нового оффера');
  // ответ на прежний оффер не рвёт сеанс: ждём ответ на действующий
  assert.match(operatorJs, /if \(!resume\.active\(\)\) throw err;\n\s*return;/);
  // конец сеанса: контроль срока снят, решение сброшено
  const stopMedia = operatorJs.match(/function stopMedia\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(stopMedia, /stopResumeTimer\(\);[\s\S]{0,200}resume\.reset\(\);/);
});

// ---- «Проверяем связь…» (machine-сеанс): на мёртвом канале страница до таймаута ICE
// (живой замер 22.12 — 47 с) показывала «Подключено · 0% потерь». Решение владельца:
// после 10 с без замера задержки — честная подпись, сеанс не рвать, только machine-сеанс.
// Решение — createLinkWatch в machine-resume.mjs (machine-resume.test.mjs).

test('web/operator.mjs: «Проверяем связь…» — только machine-сеанс и только после 10 с без замера задержки', () => {
  assert.match(operatorJs, /const linkWatch = createLinkWatch\(\);/);
  assert.match(operatorJs, /pcBornAt = Date\.now\(\);[^\n]*\n\s*linkWatch\.reset\(\);/, 'новое соединение — отсчёт заново');
  const timer = operatorJs.match(/qualityTimer = setInterval\(async \(\) => \{[\s\S]*?\n\s*\}, 2000\);/)?.[0] ?? '';
  assert.match(timer, /const checking = Boolean\(state\.connect\?\.machineId\) && linkWatch\.unconfirmed\(\{ rttMs: summary\?\.rttMs \}\);\n\s*const quality = checking \? t\('op\.checkingLink'\) : formatQuality\(t\('status\.connected'\), summary\);\n\s*showStatus\(videoNote \? `\$\{videoNote\} · \$\{quality\}` : quality\);/,
    'обычный сеанс помощи не затронут; без подтверждённой задержки — подпись без «0% потерь»; статус видео — поверх');
  assert.match(resumeJs, /export function createLinkWatch\(/);
  assert.match(resumeJs, /export const LINK_WATCH_MS = 10_000;/);
  assert.ok(ru['op.checkingLink'] && en['op.checkingLink'], 'текст подписи — в обоих словарях');
});

// ---- панель «Машины» (R07): только существующий machines API, admin-only ----

test('web/operator.html: панель машин скрыта для не-admin и держит контрактные id', () => {
  const ids = [
    'view-machines', 'machines-list', 'machines-empty', 'machines-error',
    'machines-page', 'btn-machines-prev', 'btn-machines-next', 'btn-machines-refresh',
    'machines-claim', 'machines-claim-name', 'machines-claim-error',
    'machines-claim-form', 'machines-claim-reason', 'machines-claim-pin-field', 'machines-claim-pin',
    'btn-machines-claim', 'btn-machines-claim-cancel',
    'btn-nav-machines', 'btn-nav-connect',
  ];
  for (const id of ids) {
    assert.ok(new RegExp(`id="${id}"`).test(html), `панель машин: нет id «${id}»`);
  }
  // RBAC в разметке: кнопка «Машины» скрыта по умолчанию — показывает её
  // только JS после проверки роли admin; не-admin панель не видит вовсе.
  const nav = /<button[^>]*id="btn-nav-machines"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(nav, /class="[^"]*\bhidden\b/, 'кнопка «Машины» должна быть скрыта в разметке (admin-only)');
  const claimPinField = /<div[^>]*id="machines-claim-pin-field"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(claimPinField, /class="[^"]*\bhidden\b/, 'поле PIN закрыто до проверки hasPin');
  // PIN-поле — парольного типа, чтобы PIN не светился на экране
  assert.match(html, /id="machines-claim-pin"[^>]*type="password"|type="password"[^>]*id="machines-claim-pin"/, 'PIN вводится закрытым полем');
});

test('web/*.mjs: панель машин — admin и operator, управление машиной — только admin; ходит в machines API (включая toast R08)', () => {
  // видимость разделов собрана в applyRoleUi (таблица ROLE_TABS проверяется в тесте B6);
  // с 24.10 «Машины» видит и operator (как разрешает сервер)
  assert.match(operatorJs, /const tabs = ROLE_TABS\[role\] \?\? \[\];\s*for \(const id of PANEL_TABS\) \(tabs\.includes\(id\) \? show : hide\)\(\$\(id\)\);/, 'вкладки панели показывает таблица ролей');
  assert.match(operatorJs, /\(role === 'admin' \? show : hide\)\(\$\('btn-machines-add'\)\)/, '«Добавить машину» — только admin');
  assert.match(operatorJs, /const ADMIN_MACHINE_ACTIONS = \['pin', 'pinUnlock', 'revoke', 'deleteAction'\]/, 'PIN, снятие блокировки PIN, отзыв и удаление — действия только admin');
  assert.match(operatorJs, /currentRole !== 'admin' && ADMIN_MACHINE_ACTIONS\.includes\(action\)\) continue/, 'оператору кнопки управления машиной не рисуются');
  const paths = [...operatorJs.matchAll(/api\('(?:GET|POST|DELETE)',\s*(`[^`]*`|'[^']*')/g)].map((m) => m[1]);
  const machinePaths = paths.filter((p) => p.includes('/machines'));
  assert.ok(machinePaths.length >= 5, 'панель машин должна использовать machines API (список, claim, pin, revoke, delete, toast)');
  const allowed = [
    /^'\/machines'$/, // «Добавить машину»: POST /machines → одноразовый код
    /^`\/machines\?[^`]*`$/, // список с пагинацией limit/offset
    /^`\/machines\/\$\{[^`]+\}\/(claim|pin|pin\/unlock|revoke|toast|wol|power)`$/, // действия одной машины
    /^`\/machines\/\$\{[^`]+\}`$/, // GET/DELETE одной машины
  ];
  for (const p of machinePaths) {
    assert.ok(allowed.some((re) => re.test(p)), `неизвестный machines-маршрут: ${p}`);
  }
  // сообщение на экран (R08, T08) и пробуждение (R10) вызываются со страницы машин;
  // инвентарь приезжает в списке машин — отдельного inventory-вызова нет
  assert.ok(machinePaths.some((p) => /toast/.test(p)), 'toast-маршрут вызывается со страницы машин');
  assert.ok(machinePaths.some((p) => /wol/.test(p)), 'wol-маршрут вызывается со страницы машин');
  assert.ok(!machinePaths.some((p) => /inventory/.test(p)), 'отдельного inventory-маршрута на странице нет');
});

test('панель машин: заблокированный PIN — отметка и кнопка «Снять блокировку PIN» только при блокировке', () => {
  assert.match(operatorJs, /if \(action === 'pinUnlock' && !m\.pinLocked\) btn\.classList\.add\('hidden'\);/);
  assert.match(operatorJs, /pin\.className = m\.pinLocked \? 'badge off' : 'badge';/);
  assert.match(operatorJs, /else if \(action === 'pinUnlock'\) void machinePinUnlock\(m\);/);
  const fn = /async function machinePinUnlock\(m\) \{[\s\S]*?\n\}/.exec(operatorJs)?.[0] ?? '';
  assert.match(fn, /window\.confirm\(t\('web\.machines\.pinUnlockConfirm'/, 'с подтверждением');
  assert.match(fn, /api\('POST', `\/machines\/\$\{encodeURIComponent\(m\.id\)\}\/pin\/unlock`\)/);
  assert.match(operatorJs, /const PIN_MIN = 6;/, 'новый PIN — от 6 символов, как требует сервер');
});

test('«Добавить машину»: POST /machines, код показывается один раз и стирается при закрытии', () => {
  assert.match(operatorJs, /api\('POST', '\/machines', /, 'создание машины идёт в POST /machines');
  for (const id of ['btn-machines-add', 'machines-add-form', 'machines-add-code', 'machines-add-server', 'btn-machines-add-close']) {
    assert.ok(new RegExp(`id="${id}"`).test(html), `нет id «${id}» в web/operator.html`);
  }
  const clear = /function clearMachineAddResult\(\) \{[\s\S]*?\n\}/.exec(operatorJs)?.[0] ?? '';
  assert.match(clear, /text\(\$\('machines-add-code'\), ''\)/, 'закрытие стирает код из DOM');
  const close = /function closeMachineAdd\(\) \{[\s\S]*?\n\}/.exec(operatorJs)?.[0] ?? '';
  assert.match(close, /clearMachineAddResult\(\)/, 'closeMachineAdd стирает результат');
  for (const fn of ['showMachines', 'forgetSession']) {
    const body = new RegExp(`function ${fn}\\(\\) \\{[\\s\\S]*?\\n\\}`).exec(operatorJs)?.[0] ?? '';
    assert.match(body, /closeMachineAdd\(\)/, `${fn} закрывает карточку с кодом`);
  }
  const submit = /async function submitMachineAdd\(\) \{[\s\S]*?\n\}/.exec(operatorJs)?.[0] ?? '';
  assert.ok(!/clipboard|localStorage|sessionStorage|console\./.test(submit), 'код не уходит в буфер, хранилище или консоль');
});

test('web/*.mjs: действия строк машин подключены через data-action (анти-мёртвые-кнопки)', () => {
  const listDecl = /MACHINE_ACTIONS = \[([^\]]+)\]/.exec(allJs)?.[1] ?? '';
  const declared = [...listDecl.matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]);
  assert.ok(declared.length >= 4, 'у строк машин должны быть действия (терминал, PIN, отзыв, удаление)');
  for (const action of declared) {
    assert.ok(allJs.includes(`action === '${action}'`), `действие «${action}» не обрабатывается в делегировании machines-list`);
  }
});

// ---- SEC-002: входящий буфер не пишется автоматически — только явный клик ----

test('SEC-002: incomingClip не пишет в буфер; writeText на странице ровно один — в клике кнопки', () => {
  const incoming = /function incomingClip\([\s\S]*?\n\}/.exec(operatorJs)?.[0] ?? '';
  assert.ok(incoming, 'incomingClip определён');
  assert.ok(!/writeText|copyText|clipboard/.test(incoming), 'incomingClip не должен трогать буфер оператора');
  assert.match(incoming, /btn-op-clip-paste/, 'incomingClip показывает кнопку «Вставить из сеанса»');
  const handler = /\$\('btn-op-clip-paste'\)\?\.addEventListener\('click'[\s\S]*?\n\s{2}\}\);/.exec(operatorJs)?.[0] ?? '';
  assert.ok(handler, 'кнопка «Вставить из сеанса» подключена кликом');
  assert.match(handler, /navigator\.clipboard\.writeText/, 'запись буфера — только по явному клику');
  const writes = [...operatorJs.matchAll(/navigator\.clipboard\s*\.\s*writeText/g)].length;
  assert.equal(writes, 1, 'writeText встречается ровно один раз на странице');
  assert.match(operatorJs, /pendingClip = null;\n\s{2}hide\(\$\('btn-op-clip-paste'\)\)/, 'текст сеанса не переживает сеанс');
  assert.ok('web.clip.paste' in ru && 'web.clip.paste' in en, 'ключ кнопки в обоих словарях');
});

// ---- Волна C: арбитраж ввода (W-C4) + честный статус видеослотов (W-C5) ----

test('W-C4/W-C5: кнопки «Взять/Отдать управление» и статус подключены; служебный протокол по input-каналу', () => {
  // разметка: статус + обе кнопки (анти-мёртвые-кнопки выше проверят обработчики)
  for (const id of ['control-status', 'btn-take-control', 'btn-give-control']) {
    assert.ok(new RegExp(`id="${id}"`).test(html), `нет id «${id}» в web/operator.html`);
  }
  // служебные сообщения: оператор шлёт claim/release, слушает grants/session-info
  assert.match(operatorJs, /'claim-input'/, 'кнопка шлёт claim-input');
  assert.match(operatorJs, /'release-input'/, 'кнопка шлёт release-input');
  assert.match(operatorJs, /msg\.type === 'input-grant'[\s\S]{0,120}setControl/,
    'grant переключает статус управления');
  assert.match(operatorJs, /msg\.type === 'session-info' && msg\.video === false[\s\S]{0,120}setVideoStatus/,
    'честный статус занятых видеослотов (W-C5)');
  // гранты слушают ОБЕ роли (attended input-канал от хоста и machine созданный)
  const wired = [...operatorJs.matchAll(/wireControlChannel\(/g)].length;
  assert.ok(wired >= 2, `гранты слушают обе роли страницы (найдено ${wired})`);
  // сброс статуса при конце сеанса
  assert.match(operatorJs, /setControl\(null\)/, 'статус управления не переживает сеанс');
  // словарные ключи общие с desktop-оператором
  assert.ok('op.takeControl' in ru && 'op.giveControl' in ru, 'ключи кнопок в словарях');
  assert.ok('op.videoSlotsFull' in en, 'ключ видеослотов в en');
});
// ---- SEC-008: bearer только в памяти страницы, cookie — только роль ----

test('SEC-008: токен не хранится в cookie/sessionStorage — только переменная модуля', () => {
  const code = operatorJs.replace(/\/\/[^\n]*/g, ''); // проверяем код, не комментарии
  assert.ok(!code.includes('sessionStorage'), 'sessionStorage не используется');
  assert.ok(!code.includes('enot-op-token'), 'старый ключ хранения токена убран');
  assert.match(code, /let token = null/, 'токен живёт в памяти модуля');
  assert.ok(!/encodeURIComponent\(token\)/.test(code), 'токен не сериализуется в cookie');
  assert.match(code, /encodeURIComponent\(role\)/, 'в cookie пишется роль');
  assert.match(code, /ALLOWED_ROLES\.includes\(role\) \? role : null/, 'cookie читается только как роль из allowlist');
  assert.match(code, /const hadRole = Boolean\(readRoleCookie\(\)\)/, 'роль из cookie — только признак старой сессии: без токена в памяти честный вход заново');
  assert.match(code, /res\.status === 401 && hadToken/, '401 при живом bearer возвращает на форму входа, а не оставляет мёртвую сессию');
});

// ---- Приёмка C+D (16.10): лог чата не переживает конец сеанса ----
test('C+D (minor UI): лог чата чистится в обеих точках старта нового сеанса', () => {
  const points = operatorJs.match(/state\.connect = \{[^\n]*\n[^\n]*text\(\$\('op-chat-log'\), ''\)/g) ?? [];
  assert.ok(points.length >= 2,
    `лог чата (#op-chat-log) обязан очищаться при старте нового сеанса — форма подключения и claim машины (найдено ${points.length})`);
});

// ---- G1 (волна G, 16.10): карточка «Подключение коллег» машинного сеанса ----
test('G1: машинный claim показывает карточку «Подключение коллег» (ID+пароль); пароль не переживает сеанс', () => {
  for (const id of ['op-join-card', 'op-join-id', 'op-join-pass']) {
    assert.ok(new RegExp(`id="${id}"`).test(html), `нет id «${id}» в web/operator.html`);
  }
  assert.match(operatorJs, /showJoinCard\(sessionId, password\)/, 'карточка наполняется паролем из claim-ответа');
  const cleanup = operatorJs.match(/function showConnectForm\([^)]*\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.match(cleanup, /hideJoinCard\(\)/, 'карточка гасится при разборе сеанса (пароль не переживает сеанс)');
  // копирование без clipboard-API (SEC-002: writeText на странице ровно один):
  // клик выделяет значение целиком — user-select:all + Range
  assert.match(operatorJs, /selectNodeContents/, 'выделение кликом вместо clipboard-API');
  assert.match(html, /user-select:all/, 'значение карточки выделяется целиком стилем');
});

// ---- Гигиена 19.10 (B2): вход в /operator с 2FA, паритет с desktop-оператором ----
test('B2: форма входа держит скрытое поле TOTP и шлёт код только после totp_required', () => {
  assert.match(html, /<div class="field hidden" id="field-login-totp">/, 'поле кода скрыто до ответа сервера');
  assert.match(html, /<input id="login-totp" name="totp" inputmode="numeric" autocomplete="one-time-code"/, 'поле кода — числовое, автозаполнение одноразового кода');
  const code = operatorJs.replace(/\/\/[^\n]*/g, '');
  assert.match(code, /res\.status === 401 && res\.body\?\.error\?\.code === 'totp_required'/, 'ответ totp_required обрабатывается отдельно от прочих ошибок');
  assert.match(code, /show\(\$\('field-login-totp'\)\)/, 'по totp_required поле кода показывается');
  assert.match(code, /\$\('field-login-totp'\)\.classList\.contains\('hidden'\) \? '' :/, 'пока поле скрыто, код не отправляется');
  assert.match(code, /\.\.\.\(totp \? \{ totp \} : \{\}\)/, 'поле totp в теле запроса — только когда код введён');
  assert.match(code, /\$\('login-totp'\)\.value = '';\s*\n\s*hide\(\$\('field-login-totp'\)\)/, 'после входа одноразовый код стирается и поле прячется');
});

// ---- B6 этап 1 (19.10): паритет web с desktop — записи и режим аудитора ----
test('B6: разделы адресной книги, истории и журнала есть в разметке и в списке экранов', () => {
  for (const id of ['view-contacts', 'view-history', 'view-audit']) {
    assert.match(html, new RegExp(`<section id="${id}" class="card hidden">`), `раздел ${id} в разметке`);
    assert.match(operatorJs, new RegExp(`'${id}'`), `${id} в VIEWS — showOnly умеет его прятать`);
  }
  assert.match(html, /<select id="conn-contact"><\/select>/, 'выбор контакта в форме подключения (как desktop)');
});

test('B6: права разделов — как у сервера (контакты и машины admin/operator, журнал admin/auditor, история — всем, команда admin)', () => {
  const code = operatorJs.replace(/\/\/[^\n]*/g, '');
  assert.match(code, /const ALLOWED_ROLES = \['admin', 'operator', 'auditor'\]/, 'аудитор допускается на страницу');
  assert.match(code, /const CONNECT_ROLES = \['admin', 'operator'\]/, 'подключаются только admin и operator');
  assert.match(code, /const tabs = ROLE_TABS\[role\] \?\? \[\];\s*for \(const id of PANEL_TABS\) \(tabs\.includes\(id\) \? show : hide\)\(\$\(id\)\);/, 'вкладки панели показывает таблица ролей');
  assert.match(code, /\(role === 'admin' \? show : hide\)\(\$\('btn-machines-add'\)\)/, 'добавление машины — только admin');
  assert.match(code, /records\.showHistory\(\); \/?/, 'стартовый экран аудитора — история');
  // Таблица вкладок разбирается из исходника и проверяется как данные: при редизайне
  // 20.10 у аудитора не осталось ни одной видимой вкладки, а «Журнал» обещан ему
  // ADR 0033 и WEB-OPERATOR (решение владельца 21.12 — вернуть).
  const start = operatorJs.indexOf('const ROLE_TABS = {');
  const table = operatorJs.slice(start, operatorJs.indexOf('};', start));
  const tabsOf = {};
  for (const m of table.matchAll(/^\s*(\w+): \[([^\]]*)\],?\r?$/gm)) {
    tabsOf[m[1]] = m[2].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
  }
  assert.deepEqual(tabsOf, {
    admin: ['btn-nav-contacts', 'btn-nav-machines', 'btn-nav-team', 'btn-nav-history', 'btn-nav-audit'],
    operator: ['btn-nav-contacts', 'btn-nav-machines', 'btn-nav-history'],
    auditor: ['btn-nav-history', 'btn-nav-audit'],
  });
  for (const tabs of Object.values(tabsOf)) {
    for (const id of tabs) assert.ok(html.includes(`id="${id}"`), `вкладка «${id}» есть в разметке`);
  }
  // прежние кнопки-переходы «История ↔ Журнал» заменены вкладками и всегда были скрыты CSS
  assert.doesNotMatch(html, /btn-history-audit|btn-audit-history/);
  assert.doesNotMatch(operatorJs, /btn-history-audit|btn-audit-history/);
});

test('B6: подключение передаёт contactId из адресной книги только когда он выбран', () => {
  assert.match(operatorJs, /const contactId = \$\('conn-contact'\)\.value \|\| undefined;/);
  assert.match(operatorJs, /\{ password, \.\.\.\(contactId \? \{ contactId \} : \{\}\) \}/);
});

test('B6: модуль записей строит DOM через textContent и ходит в те же REST, что desktop', () => {
  const code = recordsJs.replace(/\/\/[^\n]*/g, '');
  assert.ok(!/innerHTML/.test(code), 'пользовательские строки не попадают в HTML');
  for (const route of ["'/contacts'", "'/history'", "'/audit'"]) assert.ok(code.includes(route), `маршрут ${route}`);
  assert.match(code, /api\('PATCH', `\/contacts\/\$\{encodeURIComponent\(editing\.id\)\}`, \{ \.\.\.base, revision: editing\.revision \}\)/, 'правка с revision (409 — конфликт)');
  assert.match(code, /api\('DELETE', `\/contacts\/\$\{encodeURIComponent\(c\.id\)\}`, \{ revision: c\.revision \}\)/, 'удаление с revision');
  assert.match(code, /window\.confirm\(t\('contacts\.deleteConfirm'/, 'удаление — с явным подтверждением');
});

test('B6 этап 2: «запомнить меня» — только через мост окна desktop, в браузере поле скрыто', () => {
  assert.match(html, /<label class="check hidden" id="field-login-remember"><input type="checkbox" id="login-remember">/, 'поле скрыто по умолчанию');
  assert.match(html, /data-i18n="op.remember"/);
  assert.match(operatorJs, /const desk = typeof window\.enotOperator === 'object' && window\.enotOperator \? window\.enotOperator : null;/);
  // креды сохраняются только после успешного входа (в ветке успеха, после токена)
  const success = operatorJs.indexOf('token = res.body.token;');
  const remember = operatorJs.indexOf('rememberAfterLogin();');
  assert.ok(success > 0 && remember > success, 'rememberAfterLogin — после получения токена');
  assert.equal((operatorJs.match(/desk\.credentialsSave\(/g) ?? []).length, 1, 'одна точка сохранения');
  assert.match(operatorJs, /if \(!desk\) return;/, 'без моста — ничего не делаем');
  // в браузере window.enotOperator нет — страница не трогает storage ради паролей
  assert.ok(!/localStorage\.setItem\([^)]*(password|login)/i.test(allJs), 'пароли не в localStorage');
});

// G2 (приёмная сторона, перенесено из удалённого desktop-оператора, этап 3):
// сообщения коллеги (from:'operator') — «Оператор {имя}», хост и старые хосты
// без поля — «Клиент»; без имени — прежний ключ chat.operator.
test('G2: оператор-получатель подписывает коллегу «Оператор {имя}», хоста и легаси — «Клиент»', () => {
  assert.match(operatorJs, /if \(msg\.from === 'operator'\) appendChat\('operator', msg\.text, typeof msg\.name === 'string' \? msg\.name : ''\);\s*else appendChat\('client', msg\.text\);/);
  assert.match(operatorJs, /whoKey === 'operator' && opName \? t\('op\.messageBy', \{ name: opName \}\) : t\(`chat\.\$\{whoKey\}`\)/);
  for (const k of ['op.messageBy', 'chat.client', 'chat.operator']) assert.ok(k in ru && k in en, `ключ ${k}`);
});

test('B6 этап 3: раздел «Аккаунт» — смена пароля и 2FA тем же REST, что был у desktop', () => {
  assert.match(html, /<section id="view-account" class="card hidden">/);
  assert.match(operatorJs, /'view-account'/, 'раздел в списке экранов');
  assert.match(operatorJs, /show\(\$\('btn-nav-account'\)\); \/\/ аккаунт — у любой вошедшей роли/);
  assert.match(accountJs, /api\('PATCH', '\/auth\/password', \{ oldPassword: \$\('password-old'\)\.value, newPassword: \$\('password-new'\)\.value \}\)/);
  assert.match(accountJs, /api\('POST', '\/auth\/totp\/enable', \{ password \}\)/, 'шаг 1: секрет по паролю');
  assert.match(accountJs, /api\('POST', '\/auth\/totp\/enable', \{ password: totpSetupPassword, code:/, 'шаг 2: подтверждение кодом');
  assert.match(accountJs, /api\('POST', '\/auth\/totp\/disable', \{ password: \$\('totp-disable-password'\)\.value, code: \$\('totp-disable-code'\)\.value\.trim\(\) \}\)/);
  // пароль настройки и секрет не переживают уход из раздела
  assert.match(accountJs, /btn-account-back'\)\.addEventListener\('click', \(\) => \{\s*resetPassword\(\);\s*resetTotp\(\);/);
  assert.ok(!/innerHTML/.test(accountJs), 'DOM — только через textContent/value');
  assert.match(operatorJs, /account\.setUser\(res\.body\.user\)/, 'флаг 2FA — из ответа входа');
  assert.match(operatorJs, /account\.setUser\(user\)/, 'и из /auth/me после перезагрузки');
});

// ---- ADR 0041: «Выйти» скрыта до входа и никогда не уводит на /downloads;
// поле ссылки — type="text"; смена языка не делает location.reload() ----
test('ADR 0041: «Выйти» скрыта до входа и не уводит на /downloads; ссылка — type=text; язык без reload', () => {
  assert.match(html, /<button id="btn-logout" class="btn ghost hidden" type="button"/, 'кнопка «Выйти» скрыта до входа');
  assert.match(html, /<input id="guest-link" type="text"/, 'поле ссылки — type="text", не password');
  assert.ok(!/<input id="guest-link"[^>]*type="password"/.test(html), 'ссылка не маскируется точками');
  const code = operatorJs.replace(/\/\/[^\n]*/g, '');
  const logoutHandler = code.slice(code.indexOf("$('btn-logout')?.addEventListener"), code.indexOf("$('lang-select')"));
  assert.ok(!logoutHandler.includes("'/downloads'"), 'кнопка «Выйти» никогда не уводит на сайт /downloads');
  assert.match(logoutHandler, /desk\?\.notifyLogout/, 'в desktop-приложении выход уведомляет main-процесс');
  assert.match(code, /btn-logout'\)\?\.classList\.add\('hidden'\)/, 'forgetSession прячет «Выйти»');
  const langHandler = code.slice(code.indexOf("$('lang-select')?.addEventListener"), code.indexOf('async function boot('));
  assert.ok(!langHandler.includes('location.reload'), 'смена языка не перезагружает страницу и не стирает RAM-токен');
  assert.match(code, /desk\?\.isDesktopApp/, 'desktop-режим отключает внешние ссылки на /downloads');
  assert.match(code, /desk\?\.takeConsoleInit/, 'предавторизация консоли по одноразовому RAM-nonce');
  assert.match(code, /init\.guestToken/, 'окно управления ПК поддерживает гостевой/ID-only сеанс');
  assert.equal(ru['web.machines.action.terminal'], 'Подключиться');
  assert.equal(en['web.machines.action.terminal'], 'Connect');
});

// ---- ADR 0039: выключение помощи по ссылке в панели действовало на открытой ----
// странице только после перезагрузки (самопроверка 20.12).
test('помощь по ссылке: выключатель панели применяется сразу — форма, признак страницы и другие вкладки', () => {
  const code = operatorJs.replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(code, /const guestHelp = /, 'значение должно меняться при смене выключателя');
  assert.match(code, /let guestHelp = document\.body\.dataset\.guestHelp === '1';/);
  assert.match(code, /function setGuestHelp\(enabled\) \{[\s\S]*?guestHelp = enabled === true;[\s\S]*?document\.body\.dataset\.guestHelp = guestHelp \? '1' : '0';[\s\S]*?\$\('guest-form'\)[\s\S]*?if \(guestHelp\) show\(form\); else hide\(form\);/);
  // панель → страница: успешная смена на сервере сразу применяется и рассылается вкладкам
  assert.match(code, /onGuestHelpChange: \(enabled\) => \{ setGuestHelp\(enabled\); guestHelpChannel\?\.postMessage\(\{ type: 'guest-help', enabled \}\); \}/);
  // чужое сообщение вкладки меняет только видимость формы, и только с логическим значением
  assert.match(code, /e\.data\?\.type === 'guest-help' && typeof e\.data\.enabled === 'boolean'\) setGuestHelp\(e\.data\.enabled\)/);
  assert.match(teamJs, /else onGuestHelpChange\(box\.checked === true\);/, 'панель сообщает странице только после ответа 200');
});

test('отдельное окно управления ПК и панель инструментов Neon Emerald: безопасная передача и ключевые элементы', () => {
  for (const id of [
    'session-toolbar', 'btn-toolbar-toggle', 'btn-toolbar-reveal', 'session-target-title',
    'btn-stats-popover', 'stats-popover', 'monitor-bar',
    'btn-menu-display', 'menu-display', 'btn-scale-fit', 'btn-scale-original', 'toggle-local-cursor', 'btn-block-input',
    'btn-menu-actions', 'menu-actions', 'combo-list', 'type-text-input', 'btn-type-text',
    'power-menu-group', 'btn-power-lock', 'btn-power-reboot',
    'btn-soft-keys', 'soft-keys-bar', 'btn-soft-keys-close',
    'btn-screenshot', 'btn-record', 'op-rec-badge',
    'session-drawer', 'btn-drawer-chat', 'btn-drawer-files', 'btn-drawer-clip', 'btn-drawer-term', 'btn-drawer-participants', 'btn-drawer-close',
    'op-ended', 'btn-close-window',
  ]) {
    assert.ok(new RegExp(`id="${id}"`).test(html), `окно управления ПК: нет id «${id}»`);
  }
  assert.match(operatorJs, /desk\?\.openSessionWindow/, 'desktop открывает отдельное окно управления ПК через мост');
  assert.match(operatorJs, /desk\?\.takeSessionWindowInit/, 'дочернее окно забирает init-payload один раз по nonce');
  assert.match(operatorJs, /ev\.origin !== location\.origin \|\| ev\.source !== window\.opener/, 'browser popup проверяет origin и source opener-а');
  assert.match(operatorJs, /document\.body\.classList\.toggle\('session-window', sessionActive\)/, 'полноразмерный режим окна управления');
  assert.match(operatorJs, /window\.confirm\(t\(confirmKey\)\)/, 'команды питания машины требуют подтверждения');
});

test('ADR 0044: указка/рисование, multi-file drop overlay, буфер с превью и Alt+1..9 мониторы', () => {
  for (const id of [
    'btn-annotate', 'menu-annotate', 'btn-annotate-off', 'btn-annotate-laser', 'btn-annotate-draw',
    'annotate-colors', 'btn-annotate-clear', 'annotate-canvas',
    'file-drop-overlay', 'btn-hud-clip-grab',
    'op-clip-incoming', 'op-clip-preview', 'btn-op-clip-send', 'op-clip-send-input', 'btn-op-clip-send-text', 'op-clip-status',
  ]) {
    assert.ok(new RegExp(`id="${id}"`).test(html), `ADR 0044: нет id «${id}» в operator.html`);
  }
  assert.match(html, /id="op-file-input"[^>]*multiple/, 'op-file-input поддерживает множественный выбор');
  assert.match(operatorJs, /createAnnotateStore/, 'operator.mjs использует чистый client/lib/annotate.mjs');
  assert.match(operatorJs, /enqueueFilesToSend/, 'operator.mjs поддерживает очередь multi-file drop');
  assert.match(operatorJs, /dragenter/, 'dragDepth без мерцания на дочерних элементах');
  assert.match(operatorJs, /Digit\[1-9\]/, 'горячие клавиши Alt+1..9 для переключения мониторов');
  // Инвариант OPERATOR_ASSETS в server/app.mjs
  const appSrc = readFileSync(path.join(import.meta.dirname, '..', '..', 'server', 'app.mjs'), 'utf8');
  assert.match(appSrc, /'annotate\.mjs':\s*'text\/javascript'/, 'annotate.mjs добавлен в OPERATOR_ASSETS');
});
