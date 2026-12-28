// Установка машины (службы агента) прямо из работающего клиента — Windows
// (ADR 0029). Чистые функции без Electron: генератор install-скрипта, строгая
// валидация входа и выбор источника установки. Весь IO (скачивание setup.exe,
// запуск с UAC, чтение журнала) живёт в main.mjs — здесь только
// детерминированный текст, шов для юнит-тестов.
//
// Контракт действий скрипта зеркалит client/agent-service/windows-install.bat:
// настройки агента — в профиль LocalSystem без BOM (JSON.parse падает на BOM),
// права по well-known SID (имена групп локализованы), sc.exe create/config
// идемпотентно, Environment+AppEnvironment (SCM читает только Environment),
// failure actions 5/10/30 с. Отличия от bat: start= delayed-auto — холодная
// загрузка не роняет старт службы (таймаут старта SCM failure-действиями не
// лечится, ADR 0026/0029), и одноразовый код регистрации кладётся во
// Environment только до сохранения токена — после чего обязан быть стёрт
// (одноразовый секрет в реестре хранить нельзя).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync as nodeExecFileSync } from 'node:child_process';
import { UPDATE_REPO, updateFeedUrl } from './updater.mjs';
import { secureProgramDataDir, isPlainFile } from './programdata-acl.mjs';

export const SVC_NAME = 'EnotDeskAgent';

// Приложение, которое ставит NSIS-setup (electron-builder perMachine).
export const APP_EXE_STANDARD = '%ProgramFiles%\\EnotDesk\\EnotDesk.exe';

export const RESULT_OK = 'ENOT_INSTALL_RESULT=OK';

// --- Валидация входа. Всё, что попадает в текст .cmd, проходит строгий
// --- белый список символов: подстановки без проверки не существует.

export function safeCode(code) {
  const s = String(code ?? '').trim();
  return /^[A-Za-z0-9_-]{8,300}$/.test(s) ? s : null;
}

export function safeServerUrl(url) {
  const s = String(url ?? '').trim();
  return /^https?:\/\/[A-Za-z0-9._-]+(:\d{1,5})?([/?][A-Za-z0-9._~=/-]*)?$/.test(s) ? s : null;
}

export function safeName(name) {
  const s = String(name ?? '').trim();
  return /^[A-Za-z0-9 ._-]{1,60}$/.test(s) ? s : null;
}

// --- Источник файлов установки.
// Портативная сборка (electron-builder portable) сообщает о себе переменной
// PORTABLE_EXECUTABLE_FILE. Саму портативку службой делать нельзя: она
// самораспаковывается на каждый старт (медленный старт службы — класс 7009 на
// холодной загрузке). Берём полноценный setup.exe из релиз-фида. Установленная
// (NSIS в Program Files) — используем как есть.
export function setupFeedUrl(repo = UPDATE_REPO) {
  const base = updateFeedUrl(repo);
  return base ? `${base}EnotDesk-Setup.exe` : null;
}

// Ревью безопасности 22.10 (P2-6): «уже установлено» — только если exe лежит
// ВНУТРИ самой папки Program Files (сравнение префикса), а не где угодно с
// «\program files\» в пути (например, Downloads\program files\…): служба от
// LocalSystem получила бы binPath на файл, который пользователь может подменить.
export function resolveInstallSource({
  execPath = '', portableFile = process.env.PORTABLE_EXECUTABLE_FILE ?? '',
  programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files',
} = {}) {
  if (portableFile) {
    const setupUrl = setupFeedUrl();
    return setupUrl ? { mode: 'download', setupUrl } : null;
  }
  const norm = (x) => String(x ?? '').toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
  const p = norm(execPath);
  const root = norm(programFiles);
  if (root && !p.includes('\\..\\') && p.startsWith(`${root}\\`)) return { mode: 'local', appExe: String(execPath) };
  return null;
}

// Рабочая папка установки службы. install.cmd, run.cmd и setup.exe читает cmd.exe
// (в OEM-кодировке), а путь setup проходит белый список символов скрипта: %TEMP%
// пользователя с кириллицей в имени (C:\Users\Иван\…) ломал и то и другое —
// установка службы из клиента падала (ревью безопасности 1.13, 24.10). Такой путь
// заменяется системным %SystemRoot%\Temp: он ASCII, а папку, созданную там
// пользователем, кроме него читают только администраторы (CREATOR OWNER).
const ASCII_WIN_PATH = /^[A-Za-z]:\\[A-Za-z0-9._\- \\]+$/;
export function installWorkRoot({ tempDir = '', systemRoot = 'C:\\Windows' } = {}) {
  const tmp = String(tempDir ?? '').replace(/\\+$/, '');
  return ASCII_WIN_PATH.test(tmp) ? tmp : `${String(systemRoot || 'C:\\Windows').replace(/\\+$/, '')}\\Temp`;
}

// --- Генератор install-скрипта (.cmd). Запускается с правами администратора
// --- (UAC-запрос показывает Windows), вывод уводится в журнал обёрткой.
// Требует: serverUrl (валидный), code (валидный, обязателен — регистрация
// машины на сервере), agentName (валидный), и ровно один источник: setupExe
// (тихая установка setup /S, потом стандартный путь) или appExe (уже
// установленное приложение).
export function buildInstallScript({ serverUrl, code, agentName, appExe = '', setupExe = '', svcName = SVC_NAME } = {}) {
  const url = safeServerUrl(serverUrl);
  if (!url) throw new Error('invalid-server-url');
  const safe = safeCode(code);
  if (!safe) throw new Error('invalid-code');
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(svcName))) throw new Error('invalid-svc-name');
  const name = safeName(agentName) ?? 'PC';
  const setup = String(setupExe ?? '').trim();
  const app = String(appExe ?? '').trim();
  if (!setup && !app) throw new Error('invalid-source');
  if (setup && app) throw new Error('invalid-source');
  for (const [k, v] of [['setupExe', setup], ['appExe', app]]) {
    if (v && !/^[A-Za-z]:\\[A-Za-z0-9._\- \\]+$/.test(v)) throw new Error(`invalid-${k}`);
  }

  const APP = setup ? APP_EXE_STANDARD : app;
  const ENV_BASE = 'EDESK_AGENT=1\\0EDESK_AGENT_NAME=%AGENT_NAME%\\0EDESK_AGENT_SVC=1';
  const svcKey = `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${svcName}`;

  const setupBlock = setup
    ? [
        'if "%SETUP_EXE%"=="" goto :have-app',
        'if exist "%APP_EXE%" goto :have-app',
    'echo Installing application (setup /S)...',
    '"%SETUP_EXE%" /S',
    'if errorlevel 1 (',
    '  echo ENOT_INSTALL_RESULT=FAIL setup',
    '  exit /b 1',
    ')',
    'set /a TRIES=0',
        ':wait-setup',
        'if exist "%APP_EXE%" goto :have-app',
        '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Start-Sleep -Seconds 2"',
        'set /a TRIES=%TRIES%+1',
        'if %TRIES% lss 90 goto :wait-setup',
        'echo ENOT_INSTALL_RESULT=FAIL setup-timeout',
        'exit /b 1',
      ]
    : [];

  return [
    '@echo off',
    'setlocal EnableExtensions',
    'REM Generated by EnotDesk client (ADR 0029). ASCII only: the result marker',
    'REM is parsed by the main process, keep marker lines pure ASCII.',
    `set "APP_EXE=${APP}"`,
    `set "SETUP_EXE=${setup}"`,
    `set "SERVER_URL=${url}"`,
    // PowerShell-литералы ($true/$false): голое true PS считает командой
    // (живая приёмка ВМ101 10.10: запись настроек молча не прошла)
    `set "INSECURE_HTTP=${url.startsWith('http://') ? '$true' : '$false'}"`,
    `set "AGENT_NAME=${name}"`,
    `set "AGENT_CODE=${safe}"`,
    `set "SVC_NAME=${svcName}"`,
    'set "AGENT_PROFILE=%SystemRoot%\\System32\\config\\systemprofile\\AppData\\Roaming\\EnotDesk\\agent"',
    'set "ENV_BASE=' + ENV_BASE + '"',
    '',
    ...setupBlock,
    ':have-app',
    'if not exist "%APP_EXE%" (',
    '  echo ENOT_INSTALL_RESULT=FAIL no-app-exe',
    '  exit /b 1',
    ')',
    '',
    'REM Settings for the LocalSystem profile (the service does not run as the',
    'REM admin). WriteAllText = UTF-8 WITHOUT BOM; rights by well-known SIDs',
    'REM (group names are localized). allowInsecureHttp mirrors the UI checkbox:',
    'REM loadSettings re-validates the saved URL on every start and an http://',
    'REM URL without the flag is silently dropped to the default (SEC-006/007).',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "$d=\'%AGENT_PROFILE%\'; New-Item -ItemType Directory -Force -Path $d | Out-Null; [System.IO.File]::WriteAllText((Join-Path $d \'settings.json\'), (@{serverUrl=\'%SERVER_URL%\'; allowInsecureHttp=%INSECURE_HTTP%} | ConvertTo-Json) + [Environment]::NewLine); & \'%SystemRoot%\\System32\\icacls.exe\' $d /inheritance:r /grant \'*S-1-5-18:(OI)(CI)F\' /grant \'*S-1-5-32-544:(OI)(CI)F\' /L | Out-Null; exit $LASTEXITCODE"',
    'if errorlevel 1 (',
    '  echo ENOT_INSTALL_RESULT=FAIL settings',
    '  exit /b 1',
    ')',
    'REM Post-write verification: powershell -Command can exit 0 even when the',
    'REM inline hashtable failed to parse (live VM101 case, ADR 0029 review).',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "if (Test-Path (Join-Path \'%AGENT_PROFILE%\' \'settings.json\')) { exit 0 } else { exit 1 }"',
    'if errorlevel 1 (',
    '  echo ENOT_INSTALL_RESULT=FAIL settings',
    '  exit /b 1',
    ')',
    '',
    'REM Idempotent create-or-update; delayed start survives cold boots (a start',
    'REM timeout is not a failure for SCM recovery actions, ADR 0026/0029).',
    '"%SystemRoot%\\System32\\sc.exe" query "%SVC_NAME%" >nul 2>&1',
    'if errorlevel 1 (',
    '  "%SystemRoot%\\System32\\sc.exe" create "%SVC_NAME%" binPath= "\\"%APP_EXE%\\"" start= delayed-auto obj= LocalSystem DisplayName= "EnotDesk Agent"',
    '  if errorlevel 1 goto :fail',
    ') else (',
    '  "%SystemRoot%\\System32\\sc.exe" config "%SVC_NAME%" binPath= "\\"%APP_EXE%\\"" start= delayed-auto obj= LocalSystem DisplayName= "EnotDesk Agent"',
    '  if errorlevel 1 goto :fail',
    ')',
    `"%SystemRoot%\\System32\\sc.exe" description "%SVC_NAME%" "EnotDesk: unattended agent. Auto-registers on the EnotDesk server, waits for operator claims. No window by design; managed via this service (see docs/AGENT.md)."`,
    'if errorlevel 1 goto :fail',
    '',
    'REM Service process env. SCM reads Environment only; AppEnvironment is kept',
    'REM in sync for wrapper compatibility. The one-time code goes in temporarily',
    'REM and MUST be rewritten away after the token is saved (one-time secret).',
    'set "ENV_SET=%ENV_BASE%"',
    'if not "%AGENT_CODE%"=="" set "ENV_SET=%ENV_BASE%\\0EDESK_AGENT_CODE=%AGENT_CODE%"',
    `"%SystemRoot%\\System32\\reg.exe" add "${svcKey}" /v Environment /t REG_MULTI_SZ /d "%ENV_SET%" /f`,
    'if errorlevel 1 goto :fail',
    `"%SystemRoot%\\System32\\reg.exe" add "${svcKey}" /v AppEnvironment /t REG_MULTI_SZ /d "%ENV_SET%" /f`,
    'if errorlevel 1 goto :fail',
    '"%SystemRoot%\\System32\\sc.exe" failure "%SVC_NAME%" reset= 86400 actions= restart/5000/restart/10000/restart/30000',
    'if errorlevel 1 goto :fail',
    '',
    'REM Restart if running (locale-independent status via PowerShell), then start.',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "if ((Get-Service -Name \'%SVC_NAME%\' -ErrorAction SilentlyContinue).Status -eq \'Running\') { exit 0 } else { exit 1 }"',
    'if errorlevel 1 goto :ensure-started',
    '"%SystemRoot%\\System32\\sc.exe" stop "%SVC_NAME%" >nul 2>&1',
    'set /a WAITN=0',
    ':wait-stop',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Start-Sleep -Seconds 2"',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "if ((Get-Service -Name \'%SVC_NAME%\' -ErrorAction SilentlyContinue).Status -eq \'Running\') { exit 0 } else { exit 1 }"',
    'if errorlevel 1 goto :ensure-started',
    'set /a WAITN=%WAITN%+1',
    'if %WAITN% lss 10 goto :wait-stop',
    ':ensure-started',
    '"%SystemRoot%\\System32\\sc.exe" start "%SVC_NAME%" >nul 2>&1',
    'set /a WAITN=0',
    ':wait-run',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Start-Sleep -Seconds 2"',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "if ((Get-Service -Name \'%SVC_NAME%\' -ErrorAction SilentlyContinue).Status -eq \'Running\') { exit 0 } else { exit 1 }"',
    'if errorlevel 1 (',
    '  set /a WAITN=%WAITN%+1',
    '  if %WAITN% lss 10 goto :wait-run',
    '  echo ENOT_INSTALL_RESULT=FAIL start',
    '  exit /b 1',
    ')',
    '',
    'REM One-time registration: wait for the token in the LocalSystem profile.',
    'set "TOKEN_OK=0"',
    'if "%AGENT_CODE%"=="" set "TOKEN_OK=1"',
    'set /a TRIES=0',
    ':wait-token',
    'if exist "%AGENT_PROFILE%\\agent-token.json" set "TOKEN_OK=1"',
    'if "%TOKEN_OK%"=="1" goto :cleanup-env',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Start-Sleep -Seconds 3"',
    'set /a TRIES=%TRIES%+1',
    'if %TRIES% lss 40 goto :wait-token',
    ':cleanup-env',
    'REM Rewrite the env WITHOUT the one-time code (always, success or not).',
    `"%SystemRoot%\\System32\\reg.exe" add "${svcKey}" /v Environment /t REG_MULTI_SZ /d "%ENV_BASE%" /f >nul`,
    `"%SystemRoot%\\System32\\reg.exe" add "${svcKey}" /v AppEnvironment /t REG_MULTI_SZ /d "%ENV_BASE%" /f >nul`,
    'if "%TOKEN_OK%"=="1" goto :report-ok',
    'echo ENOT_INSTALL_RESULT=FAIL register-timeout',
    'exit /b 1',
    ':report-ok',
    'echo ENOT_INSTALL_RESULT=OK',
    'exit /b 0',
    ':fail',
    'echo ENOT_INSTALL_RESULT=FAIL sc',
    'exit /b 1',
    '',
    // CRLF обязателен: cmd-переходы по меткам ненадёжны с LF-файлами
    // (goto пропускает метки, ревью ADR 0029).
  ].join('\r\n');
}

// 0C-6: Иммутабельный elevated-установщик без исполнения .cmd из user-writable %TEMP%.
// Вызывается из повышенного EnotDesk.exe (--install-agent-service --job <file>
// --job-sha256 <hex> --result <file>): проверяет SHA-256 задания ДО любого действия,
// при наличии setupExe копирует его в защищённый %ProgramData%\EnotDesk\install-stage
// и перепроверяет SHA-256, затем настраивает службу прямыми вызовами %SystemRoot%\System32\*.
export function parseElevatedInstallArgs(argv = process.argv) {
  const out = { job: '', jobSha256: '', result: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--job' && i + 1 < argv.length) out.job = String(argv[++i]);
    else if (a === '--job-sha256' && i + 1 < argv.length) out.jobSha256 = String(argv[++i]).toLowerCase();
    else if (a === '--result' && i + 1 < argv.length) out.result = String(argv[++i]);
  }
  return out;
}

export const RESULT_FILE_RE = /^install-result-[a-f0-9]{16,32}\.txt$/;

export function runElevatedAgentInstall({
  argv = process.argv,
  env = process.env,
  fsApi = fs,
  execFileSyncImpl = nodeExecFileSync,
  secureDir = secureProgramDataDir,
  sleepSync = (ms) => {
    const buf = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(buf, 0, 0, ms);
  },
} = {}) {
  const args = parseElevatedInstallArgs(argv);
  const sysRoot = String(env.SystemRoot || 'C:\\Windows').replace(/\\+$/, '');
  const sys32 = `${sysRoot}\\System32`;
  const scExe = `${sys32}\\sc.exe`;
  const regExe = `${sys32}\\reg.exe`;
  const icaclsExe = `${sys32}\\icacls.exe`;

  // P1-6: запираем %ProgramData%\EnotDesk ДО любых файловых операций и пишем результат
  // строго в защищённую папку %ProgramData%\EnotDesk\install-results\<resultName>
  // (доступную на запись только SYSTEM/Администраторам, на чтение Users).
  // Повышенный процесс никогда не пишет и не удаляет файлы в пользовательском %TEMP%.
  const acl = secureDir({ programData: env.PROGRAMDATA, platform: 'win32', fsApi });
  if (!acl?.ok) return 1;

  const programData = String(env.PROGRAMDATA || 'C:\\ProgramData').replace(/\\+$/, '');
  const resultsDir = path.win32.join(programData, 'EnotDesk', 'install-results');
  let resultPath = '';
  if (RESULT_FILE_RE.test(args.result)) {
    try {
      fsApi.mkdirSync(resultsDir, { recursive: true });
      execFileSyncImpl(icaclsExe, [
        resultsDir, '/inheritance:r', '/grant:r',
        '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)R', '/L', '/Q',
      ], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
      resultPath = path.win32.join(resultsDir, args.result);
    } catch { /* fallback: не пишем результат */ }
  }
  const writeResult = (line) => {
    if (!resultPath) return;
    try {
      if (isPlainFile(resultPath, fsApi)) fsApi.writeFileSync(resultPath, `${line}\r\n`, 'utf8');
    } catch { /* результат недоступен */ }
  };

  if (!args.job || !/^[a-f0-9]{64}$/.test(args.jobSha256)) {
    writeResult('ENOT_INSTALL_RESULT=FAIL bad-args');
    return 1;
  }
  let raw;
  try {
    if (!isPlainFile(args.job, fsApi)) {
      writeResult('ENOT_INSTALL_RESULT=FAIL job-untrusted');
      return 1;
    }
    raw = fsApi.readFileSync(args.job);
  } catch {
    writeResult('ENOT_INSTALL_RESULT=FAIL job-read');
    return 1;
  }
  const actualSha = crypto.createHash('sha256').update(raw).digest('hex');
  if (actualSha !== args.jobSha256) {
    writeResult('ENOT_INSTALL_RESULT=FAIL job-tampered');
    return 1;
  }

  let job;
  try { job = JSON.parse(raw.toString('utf8')); } catch {
    writeResult('ENOT_INSTALL_RESULT=FAIL job-json');
    return 1;
  }
  const serverUrl = safeServerUrl(job?.serverUrl);
  const code = safeCode(job?.code);
  const agentName = safeName(job?.agentName) ?? 'PC';
  const svcName = /^[A-Za-z0-9_-]{1,60}$/.test(String(job?.svcName ?? SVC_NAME)) ? String(job?.svcName ?? SVC_NAME) : SVC_NAME;
  if (!serverUrl || !code) {
    writeResult('ENOT_INSTALL_RESULT=FAIL invalid-job');
    return 1;
  }

  const programFiles = String(env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files').replace(/\\+$/, '');
  const stdAppExe = `${programFiles}\\EnotDesk\\EnotDesk.exe`;
  let appExe;
  const setupExe = String(job?.setupExe ?? '').trim();
  const setupSha256 = String(job?.setupSha256 ?? '').trim().toLowerCase();

  if (setupExe) {
    if (!/^[a-f0-9]{64}$/.test(setupSha256)) {
      writeResult('ENOT_INSTALL_RESULT=FAIL setup-sha');
      return 1;
    }
    const stageDir = path.win32.join(programData, 'EnotDesk', 'install-stage');
    const stagedSetup = path.win32.join(stageDir, 'EnotDesk-Setup.exe');
    try {
      fsApi.mkdirSync(stageDir, { recursive: true });
      if (!isPlainFile(setupExe, fsApi)) throw new Error('untrusted-setup');
      const setupBytes = fsApi.readFileSync(setupExe);
      if (crypto.createHash('sha256').update(setupBytes).digest('hex') !== setupSha256) {
        writeResult('ENOT_INSTALL_RESULT=FAIL setup-verify');
        return 1;
      }
      fsApi.writeFileSync(stagedSetup, setupBytes);
      const recheck = crypto.createHash('sha256').update(fsApi.readFileSync(stagedSetup)).digest('hex');
      if (recheck !== setupSha256) {
        writeResult('ENOT_INSTALL_RESULT=FAIL setup-verify');
        return 1;
      }
      execFileSyncImpl(stagedSetup, ['/S'], { windowsHide: true, stdio: 'ignore', timeout: 300_000 });
    } catch {
      writeResult('ENOT_INSTALL_RESULT=FAIL setup');
      return 1;
    } finally {
      try { fsApi.rmSync?.(stageDir, { recursive: true, force: true }); } catch { /* ok */ }
    }
    let found = false;
    for (let i = 0; i < 90; i += 1) {
      if (fsApi.existsSync(stdAppExe)) { found = true; break; }
      sleepSync(2000);
    }
    if (!found) {
      writeResult('ENOT_INSTALL_RESULT=FAIL setup-timeout');
      return 1;
    }
    appExe = stdAppExe;
  } else {
    const candidate = String(job?.appExe ?? '').trim();
    const src = resolveInstallSource({ execPath: candidate, portableFile: '', programFiles });
    if (!src || src.mode !== 'local' || !fsApi.existsSync(src.appExe)) {
      writeResult('ENOT_INSTALL_RESULT=FAIL no-app-exe');
      return 1;
    }
    appExe = src.appExe;
  }

  const agentProfile = `${sys32}\\config\\systemprofile\\AppData\\Roaming\\EnotDesk\\agent`;
  const settingsFile = `${agentProfile}\\settings.json`;
  const tokenFile = `${agentProfile}\\agent-token.json`;
  try {
    fsApi.mkdirSync(agentProfile, { recursive: true });
    fsApi.writeFileSync(
      settingsFile,
      `${JSON.stringify({ serverUrl, allowInsecureHttp: serverUrl.startsWith('http://') }, null, 2)}\n`,
      'utf8',
    );
    execFileSyncImpl(icaclsExe, [
      agentProfile, '/inheritance:r', '/grant', '*S-1-5-18:(OI)(CI)F', '/grant', '*S-1-5-32-544:(OI)(CI)F', '/L', '/Q',
    ], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
  } catch {
    writeResult('ENOT_INSTALL_RESULT=FAIL settings');
    return 1;
  }

  const svcKey = `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${svcName}`;
  const envBase = `EDESK_AGENT=1\\0EDESK_AGENT_NAME=${agentName}\\0EDESK_AGENT_SVC=1`;
  const envWithCode = `${envBase}\\0EDESK_AGENT_CODE=${code}`;
  let wroteCode = false;
  try {
    let exists = true;
    try { execFileSyncImpl(scExe, ['query', svcName], { windowsHide: true, stdio: 'ignore', timeout: 15_000 }); } catch { exists = false; }
    const binPath = `"${appExe}"`;
    if (!exists) {
      execFileSyncImpl(scExe, ['create', svcName, 'binPath=', binPath, 'start=', 'delayed-auto', 'obj=', 'LocalSystem', 'DisplayName=', 'EnotDesk Agent'], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
    } else {
      execFileSyncImpl(scExe, ['config', svcName, 'binPath=', binPath, 'start=', 'delayed-auto', 'obj=', 'LocalSystem', 'DisplayName=', 'EnotDesk Agent'], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
    }
    execFileSyncImpl(scExe, ['description', svcName, 'EnotDesk: unattended agent.'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    execFileSyncImpl(regExe, ['add', svcKey, '/v', 'Environment', '/t', 'REG_MULTI_SZ', '/d', envWithCode, '/f'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    wroteCode = true;
    execFileSyncImpl(regExe, ['add', svcKey, '/v', 'AppEnvironment', '/t', 'REG_MULTI_SZ', '/d', envWithCode, '/f'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    execFileSyncImpl(scExe, ['failure', svcName, 'reset=', '86400', 'actions=', 'restart/5000/restart/10000/restart/30000'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    try { execFileSyncImpl(scExe, ['stop', svcName], { windowsHide: true, stdio: 'ignore', timeout: 20_000 }); } catch { /* not running */ }
    sleepSync(2000);
    try { execFileSyncImpl(scExe, ['start', svcName], { windowsHide: true, stdio: 'ignore', timeout: 30_000 }); } catch {
      writeResult('ENOT_INSTALL_RESULT=FAIL start');
      return 1;
    }
    let tokenOk = false;
    for (let i = 0; i < 40; i += 1) {
      if (fsApi.existsSync(tokenFile)) { tokenOk = true; break; }
      sleepSync(3000);
    }
    if (!tokenOk) {
      writeResult('ENOT_INSTALL_RESULT=FAIL register-timeout');
      return 1;
    }
    writeResult(RESULT_OK);
    return 0;
  } catch {
    writeResult('ENOT_INSTALL_RESULT=FAIL sc');
    return 1;
  } finally {
    if (wroteCode) {
      try { execFileSyncImpl(regExe, ['add', svcKey, '/v', 'Environment', '/t', 'REG_MULTI_SZ', '/d', envBase, '/f'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 }); } catch { /* best-effort */ }
      try { execFileSyncImpl(regExe, ['add', svcKey, '/v', 'AppEnvironment', '/t', 'REG_MULTI_SZ', '/d', envBase, '/f'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 }); } catch { /* best-effort */ }
    }
  }
}
