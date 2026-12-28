// A-2w (стенд 22.10, GNOME Wayland): клиент помощи не обещает «оператор видит ваш
// экран», пока захват не пошёл; на Wayland подсказывает выбрать экран в окне GNOME и
// честно сообщает оператору статус (machine-video); /operator показывает понятный текст.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ru from '../locales/ru.mjs';
import en from '../locales/en.mjs';

const dir = path.join(import.meta.dirname, '..');
const read = (...p) => readFileSync(path.join(dir, ...p), 'utf8');
const media = read('renderer', 'session-media.js');
const app = read('renderer', 'app.js');
const html = read('renderer', 'index.html');
const main = read('main.mjs');
const preload = read('preload.cjs');
const operator = readFileSync(path.join(dir, '..', 'web', 'operator.mjs'), 'utf8');

test('клиент помощи: «оператор видит ваш экран» — только после старта захвата', () => {
  assert.match(html, /<p id="connected-intro" class="hidden" data-i18n-html="client\.connectedIntroHtml">/);
  assert.match(app, /updateSeenStatus\(\);\s*try \{ await startHostRtc\(\);/, 'после согласия подпись спрятана');
  assert.match(media, /state\.localStream = stream;\s*captureStartedStatus\(\);/, 'подпись — когда поток есть');
  assert.match(media.slice(media.indexOf('function captureStartedStatus')), /^function captureStartedStatus\(\) \{\s*updateSeenStatus\(\);/);
});

test('клиент помощи: «видит экран» — только когда у оператора с видео соединение установлено (one-click, 24.10)', () => {
  // в one-click из хаба согласие и захват проходят раньше, чем оператор открыл окно сеанса
  const fn = media.slice(media.indexOf('export function updateSeenStatus'), media.indexOf('function captureStartedStatus'));
  assert.match(fn, /const seen = !!state\.localStream\s*&& \[\.\.\.state\.operators\.values\(\)\]\.some\(\(op\) => !op\.noVideo && op\.pc\?\.connectionState === 'connected'\);/);
  assert.match(fn, /if \(seen\) \{ show\(\$\('connected-intro'\)\); hide\(\$\('connecting-intro'\)\); \} else \{ hide\(\$\('connected-intro'\)\); show\(\$\('connecting-intro'\)\); \}/);
  // пересчёт — на каждую смену состояния pc оператора и на его уход
  const pcState = media.slice(media.indexOf('pc.onconnectionstatechange = () => {'));
  assert.match(pcState, /if \(!op \|\| op\.pc !== pc\) return;[^\n]*\n\s*updateSeenStatus\(\);/);
  const drop = media.slice(media.indexOf('export function dropOperator'), media.indexOf('function videoOperatorCount'));
  assert.match(drop, /state\.operators\.delete\(claimId\);\s*updateSeenStatus\(\);/);
  assert.match(html, /<p id="connecting-intro" class="note hidden" data-i18n="client\.operatorConnecting">/);
  assert.equal(ru['client.operatorConnecting'], 'Оператор подключается…');
  assert.ok(en['client.operatorConnecting']);
});

test('клиент помощи: на Wayland подсказка и статус оператору — до запроса экранов', () => {
  const acquire = media.slice(media.indexOf('async function acquirePrimaryStream'), media.indexOf('let portalPending'));
  const hint = acquire.indexOf("t('client.waylandPick')");
  const status = acquire.indexOf("enot.captureStatus('connecting', 'wayland-portal')");
  const select = acquire.indexOf('enot.selectPrimaryScreen(');
  assert.ok(hint > 0 && status > 0 && select > hint && select > status, 'системное окно GNOME открывает уже список экранов');
  assert.equal((acquire.match(/captureFailedStatus\(\)/g) ?? []).length, 3, 'каждый сбой захвата сообщается оператору');
  assert.match(media, /enot\.captureStatus\('error', 'capture-denied'\)/);
  assert.match(media, /enot\.captureStatus\('running'\)/);
});

test('клиент помощи: на Wayland окно GNOME «поделиться экраном» — один раз (единый capture-policy)', () => {
  // стенд 24.10 + ADR 0041: источник из первого выбора переиспользуется через
  // resolveDisplayMediaRequest на всех платформах (включая Wayland) без второго getSources
  const pick = main.slice(main.indexOf('async function selectPrimaryScreen'), main.indexOf('function permissionsReport'));
  assert.match(pick, /source: res\.source,/);
  const pickAny = main.slice(main.indexOf('async function selectSource'), main.indexOf('async function selectPrimaryScreen'));
  assert.equal((pickAny.match(/source: src,/g) ?? []).length, 2, 'и при смене экрана');
  const policy = read('lib', 'capture-policy.mjs');
  const handler = policy.slice(policy.indexOf('export async function resolveDisplayMediaRequest'));
  const reuse = handler.indexOf('if (selectedSource.source) return { video: selectedSource.source, ...audioOpt };');
  assert.ok(reuse > 0 && reuse < handler.indexOf('await getSources()'), 'до повторного getSources');
  assert.match(main, /function configureDisplayMediaHandler\([\s\S]{0,600}resolveDisplayMediaRequest\(/);
  assert.match(main, /function permissionsReport\(\) \{\s*const wayland = isWaylandSession\(\);/);
});

test('клиент помощи: «Сменить экран» на Wayland — одно окно GNOME и без второго списка', () => {
  const list = main.slice(main.indexOf('async function listSources'), main.indexOf('const coordScale'));
  assert.match(list, /listedSources = new Map\(isWaylandSession\(\) \? sources\.map\(\(s\) => \[s\.id, s\]\) : \[\]\);/);
  const sel = main.slice(main.indexOf('async function selectSource'), main.indexOf('async function selectPrimaryScreen'));
  assert.match(sel, /const listed = listedSources\.get\(id\);\s*const sources = listed \? \[listed\] : await desktopCapturer\.getSources/);
  assert.match(main, /selectedSource = null;[^\n]*\n\s*listedSources = new Map\(\);/, 'конец сеанса забывает список');
  assert.match(main, /ipcMain\.handle\('enot:sources', async \(e\) => \{ guard\(e\); return \{ items: await listSources\(\), systemPicked: isWaylandSession\(\) \}; \}\);/);
  const picker = media.slice(media.indexOf('async function showSourcePicker'), media.indexOf('async function acquireStream'));
  assert.match(picker, /if \(srcs\.systemPicked && srcs\.items\.length === 1\) return onChoose\(srcs\.items\[0\]\.id, document\.createElement\('div'\)\);/);
  assert.ok(picker.indexOf('srcs.systemPicked') < picker.indexOf("pick.className = 'card'"), 'до показа своего списка');
});

test('клиент помощи: подсказка про окно GNOME уходит, когда захват пошёл', () => {
  const started = media.slice(media.indexOf('function captureStartedStatus'), media.indexOf('let hostRtcEpoch'));
  assert.match(started, /if \(portalPending\) \{\s*portalPending = false;[\s\S]*text\(\$\('client-live-note'\), streamPaused \? t\('client\.pausedNote'\) : ''\);/);
});

test('мост: enot:captureStatus проверяет отправителя и пускает только allowlist', () => {
  assert.match(preload, /captureStatus: \(state, reason\) => ipcRenderer\.invoke\('enot:captureStatus', \{ state, reason \}\)/);
  const h = main.slice(main.indexOf("ipcMain.handle('enot:captureStatus'"), main.indexOf("ipcMain.handle('enot:sendSignal'"));
  assert.match(h, /^ipcMain\.handle\('enot:captureStatus', \(e, status\) => \{\s*guard\(e\);/);
  assert.match(h, /\['connecting', 'running', 'error', 'paused'\]\.includes\(status\?\.state\)/);
  assert.match(h, /\['wayland-portal', 'capture-denied', 'host-hidden'\]\.includes\(status\?\.reason\)/);
  assert.match(h, /signal\.sendMachineVideo\(/);
});

// «Скрыть экран» (приёмка 21.12): помощник видел немое чёрное поле, а «Сменить
// экран» на паузе показывал ему новую картинку. Хост сообщает статус (machine-video:
// paused / снова running), /operator пишет поверх поля, новый источник на паузе гасится.
test('клиент помощи: «Скрыть экран» объясняет помощнику чёрное поле', () => {
  const toggle = media.slice(media.indexOf('function toggleHostStreamPause('), media.indexOf('// Адаптивный битрейт'));
  assert.match(toggle, /setVideoEnabled\(state\.localStream, !streamPaused\);[\s\S]*enot\.captureStatus\(streamPaused \? 'paused' : 'running', streamPaused \? 'host-hidden' : ''\)\.catch\(\(\) => \{\}\);/);
  assert.match(toggle, /\$\('btn-pause-stream'\)\.addEventListener\('click', toggleHostStreamPause\);/);
  // оператор, (пере)подключившийся при скрытом экране, получает статус заново — до своего оффера
  const attach = media.slice(media.indexOf('export async function attachOperator('), media.indexOf('function scheduleReattach'));
  assert.match(attach, /^export async function attachOperator\([^)]*\) \{\s*if \(!claimId \|\| typeof claimId !== 'string'\) return;\s*(?:\/\/[^\n]*\n\s*)*if \(streamPaused && state\.localStream\) enot\.captureStatus\('paused', 'host-hidden'\)\.catch\(\(\) => \{\}\);/);
});

test('клиент помощи: «Сменить экран» на паузе гасит новый источник (приватность)', () => {
  const start = media.indexOf("$('btn-switch-source').addEventListener('click'");
  const swap = media.slice(start);
  const assigned = swap.indexOf('state.localStream = stream;');
  const paused = swap.indexOf('setVideoEnabled(stream, !streamPaused);', assigned);
  const replaced = swap.indexOf('replaceTrack(', assigned);
  assert.ok(assigned > 0 && paused > assigned, 'новый поток сразу гасится на паузе');
  assert.ok(paused < replaced, 'до подмены трека в pc операторов');
});

test('/operator: «Пользователь скрыл экран» — подпись поверх поля по статусу paused; ключи в ru и en', () => {
  const operatorHtml = readFileSync(path.join(dir, '..', 'web', 'operator.html'), 'utf8');
  assert.match(operatorHtml, /<video id="remote-video"[^\n]*<\/video>\s*<div id="op-remote-hidden" class="video-note hidden" role="status" data-i18n="web\.video\.hidden"><\/div>/);
  // подпись лежит поверх видео и не перехватывает ввод помощника
  assert.match(operatorHtml, /\.video-note\{[^}]*position:absolute[^}]*pointer-events:none[^}]*\}/);
  assert.match(operator, /case 'machine-video':[\s\S]{0,400}showHostHidden\(msg\.state === 'paused'\);/);
  assert.match(operator, /if \(hidden\) show\(\$\('op-remote-hidden'\)\); else hide\(\$\('op-remote-hidden'\)\);/);
  assert.match(operator, /videoNote = null;[^\n]*\n\s*showHostHidden\(false\);/, 'подпись не протекает в следующий сеанс');
  for (const k of ['web.video.hidden', 'op.end.denied']) {
    assert.ok(ru[k] && en[k], `нет ключа ${k}`);
  }
  assert.equal(ru['web.video.hidden'], 'Пользователь скрыл экран');
});

test('/operator: помощнику — свои тексты завершения (op.end.*), без слов от лица получателя помощи', () => {
  // Словарь end.* написан от лица получателя помощи («Вы отклонили запрос оператора»,
  // «Создайте новый сеанс»), а сеанс создаёт клиент, не помощник.
  const ended = operator.slice(operator.indexOf("case 'ended': {"), operator.indexOf("case 'error':", operator.indexOf("case 'ended': {")));
  assert.match(ended, /const reason = operatorEndReasonText\(msg\.reason\);\s*showConnectForm\(reason\);/);
  assert.match(operator, /const message = operatorEndReasonText\('rtc'\);/);
  assert.doesNotMatch(operator, /\bendReasonText\(/, 'страница помощника не берёт тексты получателя помощи');
  const stateSrc = read('renderer', 'state.js');
  const list = stateSrc.match(/export const END_REASONS = \[([^\]]*)\]/)[1].match(/'[^']+'/g).map(s => s.replace(/'/g, ''));
  assert.ok(list.length >= 11, 'список причин прочитан');
  assert.match(stateSrc, /if \(reason && END_REASONS\.includes\(reason\)\) return t\(`op\.end\.\$\{reason\}`\);/);
  for (const r of list) {
    assert.ok(ru[`op.end.${r}`] && en[`op.end.${r}`], `нет ключа op.end.${r}`);
    for (const [loc, dict] of [['ru', ru], ['en', en]]) {
      assert.doesNotMatch(dict[`op.end.${r}`], /Создайте новый|Create a new|(?<!Ask the user to )start a new session|You denied|Вы отклонили/i,
        `op.end.${r} (${loc}) говорит от лица клиента`);
    }
  }
  assert.equal(ru['op.end.denied'], 'Пользователь отклонил запрос.');
  assert.equal(en['op.end.denied'], 'The user declined the request.');
  assert.match(ru['op.end.consent-timeout'], /^Пользователь не ответил на запрос за отведённое время/);
  assert.match(ru['op.end.idle'], /Попросите пользователя создать новый сеанс\.$/);
});

test('/operator: понятные тексты для Wayland и сбоя захвата; ключи в ru и en', () => {
  assert.match(operator, /msg\.reason === 'wayland-portal'\) setVideoStatus\(t\('web\.video\.waylandPortal'\)\)/);
  assert.match(operator, /msg\.reason === 'capture-denied'\) setVideoStatus\(t\('web\.video\.captureDenied'\)\)/);
  for (const k of ['client.waylandPick', 'web.video.waylandPortal', 'web.video.captureDenied']) {
    assert.ok(ru[k] && en[k], `нет ключа ${k}`);
  }
  assert.match(ru['client.waylandPick'], /GNOME/);
});
