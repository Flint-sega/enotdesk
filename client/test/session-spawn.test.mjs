// session-spawn (ADR 0027): спавн хелпера в консольном сеансе на моке koffi.
// Цепочка по живой диагностике (diag-spawn.cjs): WTSGetActiveConsoleSessionId →
// WTSQueryUserToken → CreateProcessAsUserW (_Inout_ StartupInfo / _Out_ ProcessInfo).

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSessionSpawner, helperLaunchPlan } from '../lib/session-spawn.mjs';

function makeKoffi(script) {
  const calls = [];
  const koffiMock = {
    calls,
    load(dll) {
      calls.push(['load', dll]);
      return {
        func(sig) {
          // имя функции: первый идентификатор, за которым сразу '('
          const name = /([A-Za-z_]\w*)\s*\(/.exec(sig)?.[1] ?? sig;
          calls.push(['decl', name]);
          return (...args) => {
            calls.push([name, ...args]);
            switch (name) {
              case 'WTSGetActiveConsoleSessionId':
                return script.sessionId;
              case 'WTSQueryUserToken':
                if (script.tokenOk === false) return false;
                args[1].writeUInt32LE(script.tokenHandle ?? 0xdeadbeef, 0);
                return true;
              case 'CloseHandle':
                (script.closed ??= []).push(args[0]);
                return true;
              case 'GetCurrentProcess':
                return 0xffff;
              case 'OpenProcessToken':
                if (script.ownOk === false) return false;
                args[2].writeUInt32LE(0x5151, 0);
                return true;
              case 'DuplicateTokenEx':
                if (script.dupOk === false) return false;
                args[5].writeUInt32LE(0x5252, 0);
                return true;
              case 'SetTokenInformation':
                script.gotSession = args[2].readUInt32LE(0);
                script.gotClass = args[1];
                return script.setOk !== false;
              case 'CreateProcessAsUserW': {
                const si = args[9];
                const pi = args[10];
                script.gotSi = si;
                script.gotToken = args[0];
                (script.tokens ??= []).push(args[0]);
                script.createCalls = (script.createCalls ?? 0) + 1;
                if (script.spawnOk === false) return false;
                if (script.spawnFailFirst && script.createCalls <= script.spawnFailFirst) return false;
                pi.dwProcessId = script.spawnPid ?? 4242;
                return true;
              }
              default:
                throw new Error(`мок: неожиданная функция ${name}`);
            }
          };
        },
      };
    },
    struct(name) {
      calls.push(['struct', name]);
      return { name }; // TypeObject, не конструктор (как реальный koffi 3.2.1)
    },
    sizeof() {
      return 104; // StartupInfoW x64, точность не важна — поле просто пишется
    },
    decode(buf) {
      return Number(buf.readBigUInt64LE(0));
    },
  };
  return { koffiMock, calls };
}

const SCRIPT = { sessionId: 1, spawnPid: 4242 };

test('happy path: токен сеанса → процесс создан с pid, cb и lpDesktop заполнены', async () => {
  const script = { ...SCRIPT, cursor: 0 };
  const { koffiMock, calls } = makeKoffi(script);
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock });
  const r = await spawnInConsoleSession({ exePath: 'C:\\x\\helper.exe', commandLine: '"C:\\x\\helper.exe" --token abc' });
  assert.deepEqual(r, { ok: true, pid: 4242 });

  const create = calls.find(([n]) => n === 'CreateProcessAsUserW');
  assert.ok(create, 'CreateProcessAsUserW вызван');
  // create = ['CreateProcessAsUserW', token, exe, cmd, pa, ta, inherit, flags, env, dir, si, pi]
  assert.equal(create[1], 0xdeadbeef, 'токен из WTSQueryUserToken (декодирован из буфера)');
  assert.ok(create[2].toString('utf16le').includes('helper.exe'), 'exe в lpApplicationName');
  assert.equal(create[7], 0x408, 'DETACHED_PROCESS|CREATE_UNICODE_ENVIRONMENT');
  assert.equal(script.gotSi.cb, 104, 'cb = sizeof(StartupInfoW)');
  assert.ok(script.gotSi.lpDesktop.length > 4, 'lpDesktop — буфер winsta0\\default');
});

test('нет активной консольной сессии — честный no-active-session', async () => {
  const { koffiMock } = makeKoffi({ ...SCRIPT, sessionId: 0xFFFFFFFF });
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock });
  const r = await spawnInConsoleSession({ exePath: 'x.exe', commandLine: 'x.exe' });
  assert.deepEqual(r, { ok: false, reason: 'no-active-session' });
});

test('WTSQueryUserToken отказал — token-failed', async () => {
  const { koffiMock } = makeKoffi({ ...SCRIPT, tokenOk: false });
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock });
  const r = await spawnInConsoleSession({ exePath: 'x.exe', commandLine: 'x.exe' });
  assert.deepEqual(r, { ok: false, reason: 'token-failed' });
});

test('CreateProcessAsUserW отказал — create-failed', async () => {
  const { koffiMock } = makeKoffi({ ...SCRIPT, spawnOk: false });
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock });
  const r = await spawnInConsoleSession({ exePath: 'x.exe', commandLine: 'x.exe' });
  assert.deepEqual(r, { ok: false, reason: 'create-failed' });
});

test('мусорные аргументы и отсутствие koffi — честные отказы', async () => {
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: null });
  assert.deepEqual(await spawnInConsoleSession({ exePath: 'x', commandLine: 'x' }), { ok: false, reason: 'koffi-unavailable' });
  const { koffiMock } = makeKoffi({ ...SCRIPT });
  const spawner = createSessionSpawner({ koffi: koffiMock });
  assert.deepEqual(await spawner.spawnInConsoleSession({ commandLine: 'x' }), { ok: false, reason: 'bad-exe' });
  assert.deepEqual(await spawner.spawnInConsoleSession({ exePath: 'x' }), { ok: false, reason: 'bad-commandline' });
});

// ---- ADR 0036: SYSTEM в консольном сеансе ----

test('tokenMode system: свой токен → DuplicateTokenEx → TokenSessionId сеанса → спавн', async () => {
  const script = { ...SCRIPT, sessionId: 3 };
  const { koffiMock, calls } = makeKoffi(script);
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock, tokenMode: 'system' });
  const r = await spawnInConsoleSession({ exePath: 'C:\\x\\helper.exe', commandLine: 'x --token abc' });
  assert.deepEqual(r, { ok: true, pid: 4242, token: 'system' });
  assert.equal(script.gotToken, 0x5252, 'процесс создан дубликатом токена службы');
  assert.equal(script.gotClass, 12, 'TokenSessionId');
  assert.equal(script.gotSession, 3, 'номер консольного сеанса записан в токен');
  assert.ok(!calls.some(([n]) => n === 'WTSQueryUserToken'), 'токен пользователя не нужен');
  assert.ok(script.closed.includes(0x5151) && script.closed.includes(0x5252), 'оба токена закрыты');
});

test('tokenMode system: сбой SetTokenInformation — честный откат на токен пользователя', async () => {
  const warns = [];
  const script = { ...SCRIPT, setOk: false };
  const { koffiMock } = makeKoffi(script);
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock, tokenMode: 'system', log: { warn: (m) => warns.push(m) } });
  const r = await spawnInConsoleSession({ exePath: 'C:\\x\\helper.exe', commandLine: 'x --token abc' });
  assert.deepEqual(r, { ok: true, pid: 4242, token: 'user' });
  assert.equal(script.gotToken, 0xdeadbeef, 'процесс создан токеном пользователя');
  assert.ok(script.closed.includes(0x5252), 'неудавшийся дубликат закрыт');
  assert.match(warns.join(' '), /откат на токен пользователя/);
});

test('tokenMode system без вошедшего пользователя: SYSTEM работает, токен пользователя не нужен', async () => {
  const script = { ...SCRIPT, tokenOk: false };
  const { koffiMock } = makeKoffi(script);
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock, tokenMode: 'system' });
  const r = await spawnInConsoleSession({ exePath: 'C:\\x\\helper.exe', commandLine: 'x --token abc' });
  assert.equal(r.ok, true, 'экран входа без пользователя — хелпер всё равно запускается');
});

// Волна F: отказ createAsUser с полученным SYSTEM-токеном — один повтор с
// токеном пользователя (прежний путь ADR 0027), а не провал сеанса.
test('tokenMode system: createAsUser от SYSTEM отказал — один повтор с токеном пользователя', async () => {
  const warns = [];
  const script = { ...SCRIPT, spawnFailFirst: 1 };
  const { koffiMock } = makeKoffi(script);
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock, tokenMode: 'system', log: { warn: (m) => warns.push(m) } });
  const r = await spawnInConsoleSession({ exePath: 'C:\\x\\helper.exe', commandLine: 'x --token abc' });
  assert.deepEqual(r, { ok: true, pid: 4242, token: 'user' }, 'сеанс запущен, режим токена — пользователь');
  assert.deepEqual(script.tokens, [0x5252, 0xdeadbeef], 'первая попытка SYSTEM-дубликатом, вторая — токеном пользователя');
  assert.equal(script.createCalls, 2, 'ровно один повтор, не каскад');
  assert.ok(script.closed.includes(0xdeadbeef), 'токен пользователя закрыт после попытки');
  assert.ok(script.closed.includes(0x5151) && script.closed.includes(0x5252), 'свой токен и дубликат закрыты');
  assert.match(warns.join(' '), /повтор с токеном пользователя/);
});

test('tokenMode system: обе попытки отказали — честный create-failed', async () => {
  const script = { ...SCRIPT, spawnOk: false };
  const { koffiMock } = makeKoffi(script);
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock, tokenMode: 'system' });
  const r = await spawnInConsoleSession({ exePath: 'C:\\x\\helper.exe', commandLine: 'x --token abc' });
  assert.deepEqual(r, { ok: false, reason: 'create-failed' });
  assert.equal(script.createCalls, 2, 'повтор был, но оба отказа');
  assert.ok(script.closed.includes(0xdeadbeef), 'токен пользователя закрыт и при отказе');
});

test('tokenMode user: createAsUser отказал — повтора нет, create-failed', async () => {
  const script = { ...SCRIPT, spawnOk: false };
  const { koffiMock } = makeKoffi(script);
  const { spawnInConsoleSession } = createSessionSpawner({ koffi: koffiMock, tokenMode: 'user' });
  const r = await spawnInConsoleSession({ exePath: 'C:\\x\\helper.exe', commandLine: 'x --token abc' });
  assert.deepEqual(r, { ok: false, reason: 'create-failed' });
  assert.equal(script.createCalls, 1, 'повтор только для system-режима');
});

test('helperLaunchPlan: SYSTEM только из Program Files; портативка/ProgramData — токен пользователя (security-review 21.10)', () => {
  const base = { platform: 'win32', programFiles: 'C:\\Program Files', envToken: undefined, pathApi: path.win32 };
  assert.deepEqual(helperLaunchPlan({ ...base, helperExe: 'C:\\Program Files\\EnotDesk\\resources\\enotdesk-video.exe' }),
    { tokenMode: 'system', copyToProgramData: false });
  assert.deepEqual(helperLaunchPlan({ ...base, helperExe: 'C:\\Windows\\TEMP\\3Kmj\\resources\\enotdesk-video.exe' }),
    { tokenMode: 'user', copyToProgramData: true }, 'распаковка портативки в TEMP доступна Users на запись');
  assert.deepEqual(helperLaunchPlan({ ...base, helperExe: 'C:\\Program Files Evil\\x\\enotdesk-video.exe' }),
    { tokenMode: 'user', copyToProgramData: true }, 'префикс без разделителя не считается Program Files');
  assert.equal(helperLaunchPlan({ ...base, helperExe: 'C:\\PROGRAM FILES\\EnotDesk\\resources\\enotdesk-video.exe' }).tokenMode, 'system', 'регистр не важен');
  assert.equal(helperLaunchPlan({ ...base, envToken: 'user', helperExe: 'C:\\Program Files\\EnotDesk\\resources\\enotdesk-video.exe' }).tokenMode, 'user', 'выключатель');
  assert.deepEqual(helperLaunchPlan({ ...base, platform: 'linux', helperExe: '/opt/x' }), { tokenMode: 'user', copyToProgramData: false });
});
