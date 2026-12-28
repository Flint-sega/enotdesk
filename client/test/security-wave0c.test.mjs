import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAnnotateRateLimiter, createAnnotateStore } from '../lib/annotate.mjs';
import { loadPlatformAdapter } from '../lib/native-input.mjs';
import { createKeepAwake } from '../lib/keep-awake.mjs';
import { createSessionSpawner } from '../lib/session-spawn.mjs';
import { showToast } from '../lib/notify.mjs';
import { secureProgramDataDir, aclPlan } from '../lib/programdata-acl.mjs';
import { createMachineServices, writeUniqueWin32Handle } from '../lib/machine-services.mjs';
import { spawnShellFor } from '../lib/term.mjs';
import { runElevatedAgentInstall, RESULT_OK } from '../lib/agent-install.mjs';
import { fileMeta, fileDone } from '../lib/file-transfer.mjs';

const MAIN_SRC = fs.readFileSync(new URL('../main.mjs', import.meta.url), 'utf8');
const WIN_SVC_SRC = fs.readFileSync(new URL('../lib/win-service.mjs', import.meta.url), 'utf8');
const CLIENT_VIEW_SRC = fs.readFileSync(new URL('../renderer/views/client-view.js', import.meta.url), 'utf8');

test('0C-1, 0C-2, 0C-3, 0C-8: main.mjs закрывает join bypass, ротирует helpPassword, блокирует ввод/буфер в паузе и не шлёт waiting hostToken в диагностику', () => {
  // 0C-1 + P1-4: applyJoinLink / startJoin не рвут активный сеанс, уважают firstRun() и #toggle-accept
  const applyFn = MAIN_SRC.slice(MAIN_SRC.indexOf('function applyJoinLink(raw)'), MAIN_SRC.indexOf('async function confirmJoinServer'));
  assert.match(applyFn, /if \(gate\.isOpen\(\) \|\| firstRun\(\)\)/);
  const startJoinFn = MAIN_SRC.slice(MAIN_SRC.indexOf('function startJoin(parsed)'), MAIN_SRC.indexOf('function flushPendingInvite'));
  assert.match(startJoinFn, /if \(gate\.isOpen\(\) \|\| firstRun\(\)\)/);
  assert.match(startJoinFn, /nextSessionForJoin = true/);
  assert.match(startJoinFn, /rotateHelpPassword\(\)/);
  assert.match(MAIN_SRC, /autoApprovePassword:\s*!nextSessionForJoin/);
  const joinViewFn = CLIENT_VIEW_SRC.slice(CLIENT_VIEW_SRC.indexOf('async function handleJoinStart('), CLIENT_VIEW_SRC.indexOf("$('btn-cancel-wait')"));
  assert.match(joinViewFn, /st === 'connected' \|\| st === 'consent'/);
  assert.match(joinViewFn, /if \(toggle && !toggle\.checked\) return;/);

  // 0C-2: ротация helpPassword в finishSignal() и при session.end
  const finishFn = MAIN_SRC.slice(MAIN_SRC.indexOf('function finishSignal()'), MAIN_SRC.indexOf('function startHeartbeat()'));
  assert.match(finishFn, /rotateHelpPassword\(\)/);
  assert.match(MAIN_SRC, /if \(operation === 'session\.end'\)[\s\S]{0,160}rotateHelpPassword\(\)/);

  // 0C-3: hostStreamPaused блокирует input, remote copy, clip watcher и сбрасывает зажатые клавиши
  assert.match(MAIN_SRC, /ipcMain\.handle\('enot:input'[\s\S]{0,200}if \(hostStreamPaused\) return \{ ok: false, reason: 'screen-paused' \}/);
  assert.match(MAIN_SRC, /ipcMain\.handle\('enot:copy'[\s\S]{0,250}if \(opts\?\.fromRemote && hostStreamPaused\) return \{ ok: false, reason: 'screen-paused' \}/);
  assert.match(MAIN_SRC, /if \(!clipWatchEnabled \|\| !gate\.isOpen\(\) \|\| signalRole !== 'host' \|\| hostStreamPaused\) return;/);
  assert.match(MAIN_SRC, /if \(hostStreamPaused && !wasPaused\)[\s\S]{0,250}nativeInput\.end\(\)/);
  assert.match(MAIN_SRC, /else if \(!hostStreamPaused && wasPaused\)[\s\S]{0,200}clipEchoGuard\.seed/);

  // 0C-8: disableWebInstaller = true и gate.isOpen() для hostToken в runDiagnosticsSnapshot (CS-4: client/main/diagnostics-ipc.mjs)
  assert.ok((MAIN_SRC.match(/autoUpdater\.disableWebInstaller = true/g)?.length ?? 0) >= 2);
  const DIAG_IPC_SRC = fs.readFileSync(path.join(import.meta.dirname, '..', 'main', 'diagnostics-ipc.mjs'), 'utf8');
  assert.match(DIAG_IPC_SRC, /\(gate\.isOpen\(\) && api\.hostToken\) \? api\.hostToken : null/);
});

test('0C-4: annotate rate-limiter режет флуд clear и draw/end; осиротевший draw/end не создаёт штрих', () => {
  let clock = 5000;
  const lim = createAnnotateRateLimiter({ maxPerSec: 60, maxCtlPerSec: 15, now: () => clock });
  let allowed = 0;
  for (let i = 0; i < 200; i += 1) {
    if (lim.allow('op1', { type: 'annotate', action: 'clear' })) allowed += 1;
    if (lim.allow('op1', { type: 'annotate', action: 'draw', strokeId: `s${i}`, phase: 'end', x: 0.5, y: 0.5, color: 'emerald' })) allowed += 1;
  }
  assert.equal(allowed, 15, 'контрольный бакет ограничил 400 сообщений до 15/с');

  const store = createAnnotateStore();
  assert.equal(
    store.apply({ type: 'annotate', action: 'draw', strokeId: 'ghost', phase: 'end', x: 0.2, y: 0.3, color: 'coral' }, { now: 100 }),
    false,
    'осиротевший draw/end не создаёт штрих',
  );
  assert.equal(store.snapshot(100).strokes.length, 0);
});

test('0C-5: Win32 koffi сигнатуры содержат __stdcall, а native-input ветвит INPUT 28B (ia32) vs 40B (x64)', async () => {
  const sigs = [];
  const calls = [];
  const makeKoffi = () => ({
    struct() {},
    sizeof() { return 68; },
    decode() { return {}; },
    load() {
      return {
        func(sig) {
          sigs.push(sig);
          if (/GetSystemMetrics/.test(sig)) return (idx) => ({ 76: 0, 77: 0, 78: 1920, 79: 1080 }[idx] ?? 0);
          if (/WTSGetActiveConsoleSessionId/.test(sig)) return () => 1;
          if (/WTSSendMessageW/.test(sig)) {
            const fn = () => true;
            fn.async = (...args) => { args[args.length - 1](null, true); };
            return fn;
          }
          if (/SendInput/.test(sig)) return (count, buf, cbSize) => { calls.push({ count, len: buf.length, cbSize, buf: Buffer.from(buf) }); return count; };
          return () => 1;
        },
      };
    },
  });

  // ia32 INPUT = 28 байт, union@4, KEYBDINPUT wVk@4, MOUSEINPUT dwFlags@16
  const ad32 = loadPlatformAdapter(makeKoffi(), { platform: 'win32', arch: 'ia32' });
  ad32.key('a', true);
  ad32.button('left', true, [100, 100]);
  ad32.scroll(0, -3);
  assert.equal(calls[0].cbSize, 28);
  assert.equal(calls[0].len, 28);
  assert.equal(calls[0].buf.readUInt16LE(4), 0x41, 'ia32 wVk@4');
  assert.equal(calls[1].count, 2);
  assert.equal(calls[1].cbSize, 28);
  assert.equal(calls[1].len, 56, 'два ia32 INPUT = 56 байт');
  assert.equal(calls[1].buf.readUInt32LE(16), 0xc001, 'ia32 move dwFlags@16');
  assert.equal(calls[1].buf.readUInt32LE(28 + 16), 2, 'ia32 second button dwFlags@44');
  assert.equal(calls[2].cbSize, 28);
  assert.equal(calls[2].buf.readUInt32LE(16), 0x0800, 'ia32 wheel dwFlags@16');

  // x64 INPUT = 40 байт
  calls.length = 0;
  const ad64 = loadPlatformAdapter(makeKoffi(), { platform: 'win32', arch: 'x64' });
  ad64.key('a', true);
  assert.equal(calls[0].cbSize, 40);
  assert.equal(calls[0].buf.readUInt16LE(8), 0x41, 'x64 wVk@8');

  // keep-awake, session-spawn, notify, win-service — все Win32 сигнатуры с __stdcall
  const ka = createKeepAwake({ koffi: makeKoffi(), platform: 'win32' });
  ka.acquire();
  const sp = createSessionSpawner({ koffi: makeKoffi() });
  await sp.spawnInConsoleSession({ exePath: 'C:\\a.exe', commandLine: 'a.exe' });
  await showToast('win32', 'hi', { koffi: makeKoffi() });

  assert.ok(sigs.length >= 15);
  for (const sig of sigs) {
    assert.match(sig, /__stdcall/, `отсутствует __stdcall в сигнатуре: ${sig}`);
  }
  assert.match(WIN_SVC_SRC, /unsigned long __stdcall HandlerProc/);
  assert.match(WIN_SVC_SRC, /void __stdcall ServiceMainProc/);
  assert.match(WIN_SVC_SRC, /void \* __stdcall RegisterServiceCtrlHandlerExA/);
  assert.match(WIN_SVC_SRC, /int __stdcall SetServiceStatus/);
  assert.match(WIN_SVC_SRC, /int __stdcall StartServiceCtrlDispatcherA/);
});

test('0C-6 (ProgramData): dropLinks чистит ссылки на глубине >= 2, все icacls содержат /L', () => {
  const DIR = 'C:\\ProgramData\\EnotDesk';
  const map = new Map([
    [DIR, { kind: 'dir' }],
    [`${DIR}\\helper`, { kind: 'dir' }],
    [`${DIR}\\sub`, { kind: 'dir' }],
    [`${DIR}\\sub\\deep`, { kind: 'dir' }],
    [`${DIR}\\sub\\deep\\evil-junction`, { kind: 'link' }],
    [`${DIR}\\sub\\deep\\hardlink.txt`, { kind: 'file', nlink: 2 }],
  ]);
  const stat = (e) => ({
    isSymbolicLink: () => e.kind === 'link',
    isDirectory: () => e.kind === 'dir',
    isFile: () => e.kind === 'file',
    nlink: e.nlink ?? 1,
  });
  const fsApi = {
    lstatSync: (p) => { const e = map.get(p); if (!e) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return stat(e); },
    mkdirSync: (p) => { if (!map.has(p)) map.set(p, { kind: 'dir' }); },
    readdirSync: (d) => [...map.keys()].filter((k) => path.win32.dirname(k) === d).map((k) => ({ name: path.win32.basename(k) })),
    rmdirSync: (p) => { if (map.get(p)?.kind !== 'link') throw new Error('not link'); map.delete(p); },
    unlinkSync: (p) => { map.delete(p); },
  };
  const plan = aclPlan(DIR);
  assert.ok(plan.every((cmd) => cmd.includes('/L')));
  const res = secureProgramDataDir({ platform: 'win32', programData: 'C:\\ProgramData', fsApi, run: () => {} });
  assert.equal(res.ok, true);
  assert.deepEqual(res.removed.sort(), ['evil-junction', 'hardlink.txt']);
  assert.equal(map.has(`${DIR}\\sub\\deep\\evil-junction`), false);

  // P1-8: если корень подменён на junction после icacls — fail-closed (dir-is-link-after-lock)
  let swapped = false;
  const raceFs = {
    ...fsApi,
    lstatSync: (p) => {
      if (p === DIR && swapped) return stat({ kind: 'link' });
      return fsApi.lstatSync(p);
    },
  };
  const raceRes = secureProgramDataDir({
    platform: 'win32',
    programData: 'C:\\ProgramData',
    fsApi: raceFs,
    run: (args) => { if (args[1] === '/inheritance:r') swapped = true; },
  });
  assert.equal(raceRes.ok, false);
  assert.match(raceRes.error, /dir-is-link-after-lock/);

  // P1-8: глубина > 64 падает fail-closed
  const deepMap = new Map([[DIR, { kind: 'dir' }]]);
  let cur = DIR;
  for (let i = 0; i < 70; i += 1) {
    cur = `${cur}\\d${i}`;
    deepMap.set(cur, { kind: 'dir' });
  }
  const deepFs = {
    lstatSync: (p) => { const e = deepMap.get(p); if (!e) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return stat(e); },
    mkdirSync: (p) => { if (!deepMap.has(p)) deepMap.set(p, { kind: 'dir' }); },
    readdirSync: (d) => [...deepMap.keys()].filter((k) => path.win32.dirname(k) === d).map((k) => ({ name: path.win32.basename(k) })),
    rmdirSync: () => {},
    unlinkSync: () => {},
  };
  const deepRes = secureProgramDataDir({ platform: 'win32', programData: 'C:\\ProgramData', fsApi: deepFs, run: () => {} });
  assert.equal(deepRes.ok, false);
  assert.match(deepRes.error, /dir-depth-exceeded/);
});

test('P1-7 (machine-services): Win32 handle-based write проверяет GetFinalPathNameByHandleW и удаляет чужой путь по хендлу', () => {
  const events = [];
  const makeWinApi = (finalPath) => ({
    CreateFileW: (p, access, share, sa, disp, flags) => {
      events.push({ fn: 'CreateFileW', p, disp, flags });
      return 42n;
    },
    GetFinalPathNameByHandleW: (_h, buf) => {
      const encoded = Buffer.from(finalPath, 'utf16le');
      new Uint8Array(buf.buffer).set(encoded);
      return finalPath.length;
    },
    WriteFile: (_h, slice, len, outWritten) => {
      events.push({ fn: 'WriteFile', len });
      outWritten[0] = len;
      return 1;
    },
    SetFileInformationByHandle: (_h, cls, info) => {
      events.push({ fn: 'SetFileInformationByHandle', cls, del: info[0] });
      return 1;
    },
    CloseHandle: () => { events.push({ fn: 'CloseHandle' }); return 1; },
    GetLastError: () => 0,
  });

  // 1) легитимный путь внутри C:\Users\Public\EnotDesk Files → пишет через WriteFile
  const ok = writeUniqueWin32Handle(
    'C:\\Users\\Public\\EnotDesk Files',
    'C:\\Users\\Public\\EnotDesk Files',
    'report.txt',
    Buffer.from('OK'),
    { winApi: makeWinApi('\\\\?\\C:\\Users\\Public\\EnotDesk Files\\report.txt') },
  );
  assert.equal(ok.ok, true);
  assert.ok(events.some((e) => e.fn === 'WriteFile'));
  assert.ok(!events.some((e) => e.fn === 'SetFileInformationByHandle'));

  // 2) подменённый junction указывает в C:\Windows\System32 → отказ + SetFileInformationByHandle(4, 1), без WriteFile
  events.length = 0;
  const evil = writeUniqueWin32Handle(
    'C:\\Users\\Public\\EnotDesk Files',
    'C:\\Users\\Public\\EnotDesk Files',
    'pwn.dll',
    Buffer.from('BAD'),
    { winApi: makeWinApi('\\\\?\\C:\\Windows\\System32\\pwn.dll') },
  );
  assert.equal(evil.ok, false);
  assert.ok(!events.some((e) => e.fn === 'WriteFile'), 'WriteFile не вызван на чужом пути');
  assert.ok(events.some((e) => e.fn === 'SetFileInformationByHandle' && e.cls === 4 && e.del === 1), 'удаление только по открытому хендлу');
});

test('0C-6 (machine-services): атомарная запись O_EXCL не перезаписывает существующий файл и режет symlink на реальной ФС', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-ms-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filesDir = path.join(tmp, 'EnotDesk Files');
  fs.mkdirSync(filesDir);
  // 1) обычный файл записывается через O_EXCL без затирания существующего
  fs.writeFileSync(path.join(filesDir, 'doc.txt'), 'existing');
  const notes = [];
  const svc = createMachineServices({ platform: 'linux', home: tmp, notify: (m) => notes.push(m), log: { warn() {} } });
  const ch = { sent: [], onmessage: null, onclose: null, send(d) { this.sent.push(d); } };
  svc.handleChannel('file', ch);
  ch.onmessage({ data: fileMeta('m1', 'doc.txt', 3) });
  ch.onmessage({ data: new Uint8Array([65, 66, 67]).buffer });
  ch.onmessage({ data: fileDone('m1') });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fs.readFileSync(path.join(filesDir, 'doc.txt'), 'utf8'), 'existing');
  assert.equal(fs.readFileSync(path.join(filesDir, 'doc-1.txt'), 'utf8'), 'ABC');

  // 2) подложенный symlink-каталог отклоняется
  const evilTarget = path.join(tmp, 'victim');
  fs.mkdirSync(evilTarget);
  const linkHome = path.join(tmp, 'link-home');
  fs.mkdirSync(linkHome);
  fs.symlinkSync(evilTarget, path.join(linkHome, 'EnotDesk Files'));
  const svc2 = createMachineServices({ platform: 'linux', home: linkHome, notify() {}, log: { warn() {} } });
  const ch2 = { sent: [], onmessage: null, onclose: null, send(d) { this.sent.push(d); } };
  svc2.handleChannel('file', ch2);
  ch2.onmessage({ data: fileMeta('m2', 'pwn.txt', 2) });
  ch2.onmessage({ data: new Uint8Array([1, 2]).buffer });
  ch2.onmessage({ data: fileDone('m2') });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fs.existsSync(path.join(evilTarget, 'pwn.txt')), false);
});

test('0C-6 + P1-5 + P1-6 (UAC install): runElevatedAgentInstall режет подменённый job.json, пишет результат только в ProgramData и не удаляет %TEMP%', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-uac-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const jobFile = path.join(tmp, 'job.json');
  const resName = 'install-result-0123456789abcdef01234567.txt';
  const expectedResPath = `C:\\ProgramData\\EnotDesk\\install-results\\${resName}`;
  const goodJob = JSON.stringify({
    serverUrl: 'https://support.ruenot.site',
    code: 'valid-code-123456',
    agentName: 'WIN-PC1',
    appExe: 'C:\\Program Files\\EnotDesk\\EnotDesk.exe',
  });
  const goodHash = crypto.createHash('sha256').update(goodJob).digest('hex');

  // 1) подмена job.json после расчёта хеша → FAIL job-tampered, результат пишется только в ProgramData, job не удаляется админом
  const fakeBadFiles = new Map([[jobFile, Buffer.from(`${goodJob} `)]]);
  let unlinkedByAdmin = 0;
  const makeFakeFs = (store) => ({
    lstatSync: (p) => {
      if (store.has(p)) return { isFile: () => true, isSymbolicLink: () => false, nlink: 1 };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    readFileSync: (p) => store.get(p),
    unlinkSync: (p) => { unlinkedByAdmin += 1; store.delete(p); },
    mkdirSync: () => {},
    writeFileSync: (p, d) => store.set(p, Buffer.from(d)),
    existsSync: (p) => store.has(p),
  });
  const badExecCalls = [];
  const rcBad = runElevatedAgentInstall({
    argv: ['exe', '--install-agent-service', '--job', jobFile, '--job-sha256', goodHash, '--result', resName],
    env: { SystemRoot: 'C:\\Windows', ProgramW6432: 'C:\\Program Files', PROGRAMDATA: 'C:\\ProgramData' },
    fsApi: makeFakeFs(fakeBadFiles),
    execFileSyncImpl: (...a) => badExecCalls.push(a),
    secureDir: () => ({ ok: true }),
    sleepSync: () => {},
  });
  assert.equal(rcBad, 1);
  assert.equal(unlinkedByAdmin, 0, 'повышенный процесс не удаляет файлы в пользовательском %TEMP%');
  assert.ok(!badExecCalls.some(([bin]) => bin.endsWith('sc.exe')), 'sc.exe не вызван при подмене job');
  assert.match(fakeBadFiles.get(expectedResPath).toString('utf8'), /FAIL job-tampered/);

  // 1b) произвольный путь в --result отклоняется (никакой записи вне install-results)
  const evilStore = new Map([[jobFile, Buffer.from(`${goodJob} `)]]);
  runElevatedAgentInstall({
    argv: ['exe', '--install-agent-service', '--job', jobFile, '--job-sha256', goodHash, '--result', 'C:\\Windows\\win.ini'],
    env: { SystemRoot: 'C:\\Windows', ProgramW6432: 'C:\\Program Files', PROGRAMDATA: 'C:\\ProgramData' },
    fsApi: makeFakeFs(evilStore),
    execFileSyncImpl: () => {},
    secureDir: () => ({ ok: true }),
    sleepSync: () => {},
  });
  assert.equal(evilStore.has('C:\\Windows\\win.ini'), false);

  // 2) валидный job → прямые вызовы %SystemRoot%\System32\*, без .cmd, и очистка EDESK_AGENT_CODE в finally
  const execCalls = [];
  const fakeFiles = new Map([
    [jobFile, Buffer.from(goodJob)],
    ['C:\\Program Files\\EnotDesk\\EnotDesk.exe', Buffer.from('MZ')],
    ['C:\\Windows\\System32\\config\\systemprofile\\AppData\\Roaming\\EnotDesk\\agent\\agent-token.json', Buffer.from('{}')],
  ]);
  const rcOk = runElevatedAgentInstall({
    argv: ['exe', '--install-agent-service', '--job', jobFile, '--job-sha256', goodHash, '--result', resName],
    env: { SystemRoot: 'C:\\Windows', ProgramW6432: 'C:\\Program Files', PROGRAMDATA: 'C:\\ProgramData' },
    fsApi: makeFakeFs(fakeFiles),
    execFileSyncImpl: (bin, args) => execCalls.push([bin, args]),
    secureDir: () => ({ ok: true }),
    sleepSync: () => {},
  });
  assert.equal(rcOk, 0);
  assert.equal(fakeFiles.get(expectedResPath).toString('utf8').trim(), RESULT_OK);
  assert.ok(execCalls.every(([bin]) => bin.startsWith('C:\\Windows\\System32\\')), 'только абсолютные System32 бинарники');
  const regCalls = execCalls.filter(([bin]) => bin.endsWith('reg.exe'));
  assert.ok(regCalls.length >= 4);
  assert.ok(!regCalls.at(-1)[1].join(' ').includes('EDESK_AGENT_CODE'));
  // main.mjs: нет run.cmd, аргументы в кавычках (PS 5.1 пробелы), нет повышения process.execPath из %TEMP%
  const uacBlock = MAIN_SRC.slice(MAIN_SRC.indexOf('async function installAgentServiceByCode('), MAIN_SRC.indexOf("ipcMain.handle('enot:request'"));
  assert.doesNotMatch(uacBlock, /run\.cmd|install\.cmd/);
  assert.doesNotMatch(uacBlock, /elevatedExe\s*=.*process\.execPath/);
  assert.match(uacBlock, /quoteWinArg/);
  assert.match(uacBlock, /--install-agent-service/);
});

test('0C-7 + P2-11: macOS spawnShellFor при selfUid === 0 сбрасывает UID через sudo -n -u <consoleUser> -H --', () => {
  const rootDrop = spawnShellFor('darwin', { consoleUser: 'alice', uid: 501, selfUid: 0 });
  assert.equal(rootDrop.file, 'launchctl');
  assert.deepEqual(rootDrop.args, ['asuser', '501', '/usr/bin/sudo', '-n', '-u', 'alice', '-H', '--', '/bin/zsh']);
  assert.equal(rootDrop.context, 'alice');

  const nonRoot = spawnShellFor('darwin', { consoleUser: 'alice', uid: 501, selfUid: 501 });
  assert.deepEqual(nonRoot.args, ['asuser', '501', '/bin/zsh']);

  const badUser = spawnShellFor('darwin', { consoleUser: '-rf', uid: 501, selfUid: 0 });
  assert.equal(badUser.file, '/bin/zsh');
  assert.equal(badUser.context, 'service');
});
