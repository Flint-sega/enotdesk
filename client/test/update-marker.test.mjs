import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScmParentLogic, updateMarkerActive, updateMarkerPath, UPDATE_MARKER_FRESH_MS } from '../lib/win-service.mjs';

// Маркер «идёт установка обновления» (волна F): quitAndInstall гасит агента и
// запускает установщик — SCM-родитель не перезапускает ребёнка, пока маркер в
// ProgramData свеж (≤120 с от mtime). Файл/окно/планировщик — по-настоящему, но
// всё в tmpdir; koffi и Windows не нужны.

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'client', 'main.mjs'), 'utf8');
const SVC_SRC = fs.readFileSync(path.join(ROOT, 'client', 'lib', 'win-service.mjs'), 'utf8');

test('updateMarkerPath: только Windows; PROGRAMDATA уважается, дефолт — C:\\ProgramData', () => {
  assert.equal(updateMarkerPath({ PROGRAMDATA: 'D:\\pd' }, 'win32'), 'D:\\pd\\EnotDesk\\update-in-progress');
  assert.equal(updateMarkerPath({}, 'win32'), 'C:\\ProgramData\\EnotDesk\\update-in-progress');
  assert.equal(updateMarkerPath({ PROGRAMDATA: 'D:\\pd' }, 'linux'), null, 'на других ОС маркера нет');
  assert.equal(updateMarkerPath({}, 'darwin'), null);
});

test('updateMarkerActive: свежий маркер активен, протухший (>120с) и отсутствующий — нет', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-marker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'update-in-progress');

  assert.equal(updateMarkerActive({ markerPath: marker }), false, 'маркера нет — установка не идёт');
  fs.writeFileSync(marker, 'x');
  assert.equal(updateMarkerActive({ markerPath: marker }), true, 'свежий mtime — установка идёт');
  fs.utimesSync(marker, new Date(Date.now() - UPDATE_MARKER_FRESH_MS - 1000), new Date(Date.now() - UPDATE_MARKER_FRESH_MS - 1000));
  assert.equal(updateMarkerActive({ markerPath: marker }), false, 'маркер старше окна — родитель не обязан ждать');
  fs.rmSync(marker, { force: true });
  assert.equal(updateMarkerActive({ markerPath: marker }), false);
  assert.equal(updateMarkerActive({ markerPath: null }), false, 'не Windows — проверка всегда отрицательна');
});

test('SCM-родитель: свежий маркер — рестарт отложен на окно маркера, попытка не растёт', async (t) => {
  const statuses = [];
  let exitCb = null;
  const spawns = [];
  const logic = createScmParentLogic({
    setStatus: (code) => statuses.push(code),
    spawnChild: (onExit) => { spawns.push('spawn'); exitCb = onExit; },
    killChild() {},
    updateInProgress: () => true,
    log: { info() {}, warn() {}, error() {} },
  });
  const timers = t.mock.timers;
  timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    logic.setStatusHandle({});
    logic.onServiceMain();
    assert.equal(spawns.length, 1);
    exitCb(); // ребёнок погашен установщиком
    timers.tick(1000);
    assert.equal(spawns.length, 1, 'в течение окна маркера ребёнка не перезапускаем');
    assert.equal(logic.state.restartAttempt, 0, 'это не падение агента — попытка не считается');
    timers.tick(UPDATE_MARKER_FRESH_MS);
    assert.equal(spawns.length, 2, 'после окна маркера перезапуск происходит');
  } finally {
    timers.reset();
  }
});

test('SCM-родитель: маркера нет — прежняя эскалация рестартов', async (t) => {
  const delays = [];
  let exitCb = null;
  const logic = createScmParentLogic({
    setStatus: () => {},
    spawnChild: (onExit) => { exitCb = onExit; },
    killChild() {},
    updateInProgress: () => false,
    log: { info() {}, warn() {}, error() {} },
  });
  const timers = t.mock.timers;
  timers.enable({ apis: ['setTimeout', 'Date'] });
  const origSet = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { delays.push(ms); return origSet(fn, 0); };
  try {
    logic.setStatusHandle({});
    logic.onServiceMain();
    exitCb();
    assert.deepEqual(delays, [1000], 'без маркера — немедленная эскалация 1с/2с/5с/10с/30с');
  } finally {
    globalThis.setTimeout = origSet;
    timers.reset();
  }
});

// Source-контракт main.mjs (startAgentUpdater исполняется только под Electron —
// как в волне A): onError сбрасывает installing и снимает маркер; маркер
// выставляется ДО quitAndInstall; клин на старте агента.
test('main.mjs: onError сбрасывает installing и снимает маркер; маркер до quitAndInstall', () => {
  const onErrorStart = MAIN_SRC.indexOf('const onError = (e) => {');
  const onErrorEnd = MAIN_SRC.indexOf("autoUpdater.on('error', onError)");
  assert.ok(onErrorStart > 0 && onErrorEnd > onErrorStart, 'onError найден');
  const onErrorBody = MAIN_SRC.slice(onErrorStart, onErrorEnd);
  assert.match(onErrorBody, /installing = false/, 'async-сбой updater не залипает навсегда');
  assert.match(onErrorBody, /markUpdateInProgress\(false/, 'маркер установки снимается при ошибке');

  const installStart = MAIN_SRC.indexOf('const installWhenIdle = () => {');
  const installEnd = MAIN_SRC.indexOf('const onAvailable = (info) => {');
  assert.ok(installStart > 0 && installEnd > installStart, 'installWhenIdle найден');
  const installBody = MAIN_SRC.slice(installStart, installEnd);
  const markerOn = installBody.indexOf('markUpdateInProgress(true');
  const quit = installBody.indexOf('quitAndInstall(');
  assert.ok(markerOn > -1 && quit > markerOn, 'маркер выставляется ДО quitAndInstall');
  assert.match(installBody, /installing = false/, 'синхронный throw тоже снимает флаг');
  assert.match(MAIN_SRC, /markUpdateInProgress\(false, 'старт агента'\)/, 'клин маркера на старте агента');
});

// Source-контракт win-service.mjs: проверка маркера стоит в onChildExit ДО
// обычной эскалации рестартов.
test('win-service.mjs: onChildExit проверяет маркер до планирования рестарта', () => {
  const exitStart = SVC_SRC.indexOf('const onChildExit = () => {');
  const exitEnd = SVC_SRC.indexOf('const spawnOnce = () => {');
  assert.ok(exitStart > 0 && exitEnd > exitStart, 'onChildExit найден');
  const body = SVC_SRC.slice(exitStart, exitEnd);
  const markerCheck = body.indexOf('updateInProgress()');
  const restartPlan = body.indexOf('restartAttempt < RESTART_DELAYS_MS.length');
  assert.ok(markerCheck > -1 && restartPlan > markerCheck, 'маркер проверяется раньше эскалации');
});
