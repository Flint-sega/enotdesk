// Тесты безопасности Волны 0E-2 (0E-12, 0E-13, 0E-15, 0E-16, 0E-17, 0E-18):
//   - 0E-12/0E-13: отключение автоподхвата, вшитые SHA-256, проверка manifest.version,
//     fallback при ошибке/несовпадении PrimaryBase, защита tar от .. и escaping symlinks.
//   - 0E-15: deploy-server.sh использует mktemp -d + chmod 0700 + валидацию + cleanup в trap.
//   - 0E-16: windows-*.bat вызывают утилиты только через %SystemRoot%\System32\...,
//     windows-diag.bat проверяет reparse points и применяет icacls /L.
//   - 0E-17: coturn (docker и install-server.sh) включает no-tcp-relay и полный
//     набор denied-peer-ip (если не задан ENOT_TURN_ALLOW_PRIVATE_PEERS=1).
//   - 0E-18: build-pre.yml не интерполирует inputs.version в run: и валидирует semver.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

import { buildManifest, MANIFEST_NAME } from '../../scripts/make-install-manifest.mjs';
import { renderLinuxInstaller, normalizeSha256Arg as normalizeLinuxSha } from '../../scripts/build-linux-unified.mjs';
import { compileUnifiedSetup, normalizeSha256Arg as normalizeWinSha } from '../../scripts/build-win-unified.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const skipPosix = process.platform === 'win32' ? 'POSIX bash test' : false;

function mkTmp(t, prefix = 'enot-0e2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function makeFakeLinuxTarball(t, version = '1.2.0') {
  const work = mkTmp(t, 'enot-tar-');
  const distDir = path.join(work, 'dist');
  const pkgSrc = path.join(work, 'pkg-src', `EnotDesk-${version}`);
  fs.mkdirSync(path.join(pkgSrc, 'resources'), { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(pkgSrc, 'enotdesk'), '#!/usr/bin/env sh\necho OK\n', { mode: 0o755 });
  fs.writeFileSync(path.join(pkgSrc, 'resources', 'icon.png'), 'PNG-FAKE');
  const payloadFile = 'EnotDesk-linux-x64-payload.tar.gz';
  const payloadPath = path.join(distDir, payloadFile);
  execFileSync('tar', ['-czf', payloadPath, '-C', path.join(work, 'pkg-src'), `EnotDesk-${version}`]);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(payloadPath)).digest('hex');
  const manifest = buildManifest({ distDir, version });
  fs.writeFileSync(path.join(distDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n');
  return { work, distDir, payloadFile, payloadPath, sha256, manifest };
}

test('0E-12/0E-13 (Windows): build-win-unified и unified-setup.nsi валидируют вшитый SHA-256, версию и fallback', (t) => {
  const h = 'A'.repeat(64);
  assert.equal(normalizeWinSha(h), 'a'.repeat(64));
  assert.equal(normalizeWinSha(''), '');
  assert.throws(() => normalizeWinSha('not-hex'), /некорректный/);

  if (process.platform !== 'win32') {
    const bin = mkTmp(t, 'enot-makensis-');
    const logFile = path.join(bin, 'args.txt');
    const fakeMakensis = path.join(bin, 'makensis');
    fs.writeFileSync(fakeMakensis, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${logFile}"\n`, { mode: 0o755 });
    const prevBin = process.env.MAKENSIS_BIN;
    process.env.MAKENSIS_BIN = fakeMakensis;
    t.after(() => {
      if (prevBin === undefined) delete process.env.MAKENSIS_BIN;
      else process.env.MAKENSIS_BIN = prevBin;
    });
    compileUnifiedSetup({
      version: '1.2.0',
      bakedServerUrl: 'https://support.example.test',
      outFile: path.join(bin, 'EnotDesk-Setup.exe'),
      sha256X64: '1'.repeat(64),
      sha256Ia32: '2'.repeat(64),
    });
    const args = fs.readFileSync(logFile, 'utf8').split('\n');
    assert.ok(args.includes(`/DEXPECTED_SHA256_X64=${'1'.repeat(64)}`));
    assert.ok(args.includes(`/DEXPECTED_SHA256_IA32=${'2'.repeat(64)}`));
  }

  const nsi = fs.readFileSync(path.join(ROOT, 'build', 'unified-setup.nsi'), 'utf8');
  assert.match(nsi, /StrCpy \$ExpectedSha "\$\{EXPECTED_SHA256_X64\}"/);
  assert.match(nsi, /StrCpy \$ExpectedSha "\$\{EXPECTED_SHA256_IA32\}"/);
  // Даже при /LOCAL= без локального манифеста проверяется вшитый ExpectedSha
  assert.match(nsi, /\$\{If\} \$ExpectedSha != ""[\s\S]*?StrCmp \$ComputedSha \$ExpectedSha sha_local_ok/);
  // При отказе PrimaryBase (даже с rc=12) пробуем FALLBACK_BASE_URL до FailInstall 12
  const primaryCall = nsi.indexOf('Call FetchAndVerifyFromBase');
  const fallbackCall = nsi.indexOf('Push "${FALLBACK_BASE_URL}"');
  const fail12 = nsi.indexOf('Push 12', primaryCall);
  assert.ok(primaryCall > 0 && fallbackCall > primaryCall && fail12 > fallbackCall, 'fallback выполняется до финального FailInstall 12');
});

test('0E-12/0E-13 (Linux): --local с вшитым SHA-256 без манифеста, отказ на плохом хеше и fallback при отказе PrimaryBase', { skip: skipPosix }, async (t) => {
  assert.equal(normalizeLinuxSha('B'.repeat(64)), 'b'.repeat(64));
  assert.throws(() => normalizeLinuxSha('xyz'), /некорректный/);

  const { work, distDir, payloadFile, payloadPath, sha256 } = makeFakeLinuxTarball(t, '1.2.0');
  const fakeHome = path.join(work, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const env = { ...process.env, HOME: fakeHome, ENOT_FORCE_ARCH: 'x86_64' };

  // 1. --local без манифеста рядом, но со вшитым SHA-256 -> успех
  const isolatedPayload = path.join(work, 'isolated', payloadFile);
  fs.mkdirSync(path.dirname(isolatedPayload), { recursive: true });
  fs.copyFileSync(payloadPath, isolatedPayload);
  const localScript = path.join(work, 'setup-local.sh');
  fs.writeFileSync(localScript, renderLinuxInstaller({
    version: '1.2.0',
    expectedSha256X64: sha256,
  }), { mode: 0o755 });
  execFileSync('bash', ['-n', localScript]);
  assert.match(fs.readFileSync(localScript, 'utf8'), /tar --no-same-owner --no-same-permissions -xzf/);
  assert.match(fs.readFileSync(localScript, 'utf8'), /chmod -R a\+rX,go-w "\$NEW_DIR"/, 'P1-10b: системная установка нормализует права под umask 0077');

  const okLocal = await runAsync('bash', [localScript, '--user', '--yes', '--local', isolatedPayload], { env });
  assert.equal(okLocal.status, 0, okLocal.stderr);
  assert.ok(fs.existsSync(path.join(fakeHome, '.local/lib/enotdesk/enotdesk')));

  // 2. --local с неверным вшитым SHA-256 -> код 12
  const badLocalScript = path.join(work, 'setup-local-bad.sh');
  fs.writeFileSync(badLocalScript, renderLinuxInstaller({
    version: '1.2.0',
    expectedSha256X64: 'f'.repeat(64),
  }), { mode: 0o755 });
  const failLocal = await runAsync('bash', [badLocalScript, '--user', '--yes', '--local', isolatedPayload], { env });
  assert.equal(failLocal.status, 12, `ожидался код 12, получено ${failLocal.status}: ${failLocal.stderr}`);

  // 3. PrimaryBase отдаёт чужую версию или битый payload -> script переключается на FALLBACK_BASE_URL (HTTP в тесте отключён, но curl/wget пойдут только на https; проверим primary bad -> https fallback attempt + отказ на wrong version)
  const primarySrv = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.replace(/^\/api\/v1\/downloads-files\//, ''));
    if (name === MANIFEST_NAME) {
      const badVerManifest = {
        schema: 1,
        version: '0.9.9',
        targets: { 'linux-x64': { file: payloadFile, sha256, size: 100 } },
      };
      const body = JSON.stringify(badVerManifest);
      res.writeHead(200, { 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    res.writeHead(200);
    res.end(fs.readFileSync(payloadPath));
  });
  await new Promise((r) => primarySrv.listen(0, '127.0.0.1', r));
  t.after(() => primarySrv.close());
  const primaryUrl = `http://127.0.0.1:${primarySrv.address().port}`;

  const verScript = path.join(work, 'setup-ver.sh');
  fs.writeFileSync(verScript, renderLinuxInstaller({
    version: '1.2.0',
    bakedServerUrl: primaryUrl,
    fallbackBaseUrl: 'https://127.0.0.1:1',
    allowHttp: true,
    expectedSha256X64: sha256,
  }), { mode: 0o755 });
  const badVerRun = await runAsync('bash', [verScript, '--user', '--yes'], { env });
  assert.notEqual(badVerRun.status, 0);
  assert.match(badVerRun.stdout + badVerRun.stderr, /пробую HTTPS-фолбэк/);

  // 4. PrimaryBase отдаёт битый payload (rc=12), но не роняет скрипт до попытки fallback
  const badHashSrv = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.replace(/^\/api\/v1\/downloads-files\//, ''));
    if (name === MANIFEST_NAME) {
      const body = fs.readFileSync(path.join(distDir, MANIFEST_NAME));
      res.writeHead(200, { 'Content-Length': body.length });
      res.end(body);
      return;
    }
    res.writeHead(200);
    res.end('TAMPERED-BYTES');
  });
  await new Promise((r) => badHashSrv.listen(0, '127.0.0.1', r));
  t.after(() => badHashSrv.close());
  const badHashScript = path.join(work, 'setup-badhash.sh');
  fs.writeFileSync(badHashScript, renderLinuxInstaller({
    version: '1.2.0',
    bakedServerUrl: `http://127.0.0.1:${badHashSrv.address().port}`,
    fallbackBaseUrl: 'https://127.0.0.1:1',
    allowHttp: true,
    expectedSha256X64: sha256,
  }), { mode: 0o755 });
  const badHashRun = await runAsync('bash', [badHashScript, '--user', '--yes'], { env });
  assert.equal(badHashRun.status, 12);
  assert.match(badHashRun.stdout + badHashRun.stderr, /пробую HTTPS-фолбэк/);

  // 5. aarch64 без встроенного arm64-хеша и без --local -> честный отказ
  const armRun = await runAsync('bash', [localScript, '--user', '--yes'], {
    env: { ...env, ENOT_FORCE_ARCH: 'aarch64' },
  });
  assert.notEqual(armRun.status, 0);
  assert.match(armRun.stderr, /arm64.*встроенного SHA-256.*--local/);

  // 6. Tarball с опасным симлинком, выводящим за пределы корня, отклоняется до распаковки
  const evilSrc = path.join(work, 'evil-src');
  fs.mkdirSync(path.join(evilSrc, 'EnotDesk-1.2.0'), { recursive: true });
  fs.writeFileSync(path.join(evilSrc, 'EnotDesk-1.2.0', 'enotdesk'), '#!/bin/sh\n', { mode: 0o755 });
  fs.symlinkSync('../../etc/passwd', path.join(evilSrc, 'EnotDesk-1.2.0', 'escape'));
  const evilTar = path.join(work, 'evil.tar.gz');
  execFileSync('tar', ['-czf', evilTar, '-C', evilSrc, 'EnotDesk-1.2.0']);
  const evilSha = crypto.createHash('sha256').update(fs.readFileSync(evilTar)).digest('hex');
  const evilScript = path.join(work, 'setup-evil.sh');
  fs.writeFileSync(evilScript, renderLinuxInstaller({
    version: '1.2.0',
    expectedSha256X64: evilSha,
  }), { mode: 0o755 });
  const evilRun = await runAsync('bash', [evilScript, '--user', '--yes', '--local', evilTar], { env });
  assert.notEqual(evilRun.status, 0);
  assert.match(evilRun.stderr, /симлинк за пределы архива/);
});

test('0E-15: deploy-server.sh создаёт REMOTE_DIR через mktemp -d + chmod 0700, валидирует путь и чистит в trap', { skip: skipPosix }, (t) => {
  const deploySrc = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy-server.sh'), 'utf8');
  assert.doesNotMatch(deploySrc, /REMOTE_DIR="\/tmp\/enotdesk-install"/);
  assert.match(deploySrc, /mktemp -d \/tmp\/enotdesk-install\.XXXXXX/);
  assert.match(deploySrc, /chmod 0700/);
  assert.match(deploySrc, /\^\/tmp\/enotdesk-install\\\.\[A-Za-z0-9\]\+\$/);

  const dir = mkTmp(t, 'enot-0e15-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'ssh-calls.log');
  const remoteDir = '/tmp/enotdesk-install.AbCd12';
  const writeBin = (name, body) => {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\nprintf '%s %s\\n' "${name}" "$*" >> "${log}"\n${body}\n`, { mode: 0o755 });
  };
  writeBin('ssh', `
    case "$*" in
      *"mktemp -d /tmp/enotdesk-install.XXXXXX"*) echo "\${FAKE_REMOTE_DIR:-${remoteDir}}" ;;
      *"nohup bash -c"*) echo 1001 ;;
      *__ENOT_DONE__*) echo __ENOT_DONE__ ;;
      *"install.rc"*) echo 0 ;;
      *api/v1/health*) echo '{"ok":true}' ;;
    esac
    exit 0
  `);
  writeBin('scp', 'exit 0');
  writeBin('curl', 'exit 28');

  const ok = spawnSync('bash', [path.join(ROOT, 'scripts', 'deploy-server.sh')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      HOME: process.env.HOME,
      ENOT_DEPLOY_HOST: 'deploy.test',
    },
  });
  assert.equal(ok.status, 0, ok.stderr);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /mktemp -d \/tmp\/enotdesk-install\.XXXXXX/);
  assert.match(calls, new RegExp(`rm -rf '${remoteDir}'`));

  // Если сервер вернул опасный путь — отказ без вызова rm -rf на этот путь
  fs.writeFileSync(log, '');
  const bad = spawnSync('bash', [path.join(ROOT, 'scripts', 'deploy-server.sh')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      HOME: process.env.HOME,
      ENOT_DEPLOY_HOST: 'deploy.test',
      FAKE_REMOTE_DIR: '/etc/passwd',
    },
  });
  assert.notEqual(bad.status, 0);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /rm -rf '\/etc\/passwd'/);
});

test('0E-16: windows-{diag,install,remove}.bat используют %SystemRoot%\\System32\\... и проверку reparse points + icacls /L', () => {
  const diag = fs.readFileSync(path.join(ROOT, 'client', 'agent-service', 'windows-diag.bat'), 'utf8');
  const inst = fs.readFileSync(path.join(ROOT, 'client', 'agent-service', 'windows-install.bat'), 'utf8');
  const rem = fs.readFileSync(path.join(ROOT, 'client', 'agent-service', 'windows-remove.bat'), 'utf8');

  for (const [name, content] of [['windows-diag.bat', diag], ['windows-install.bat', inst], ['windows-remove.bat', rem]]) {
    assert.match(content, /%SystemRoot%\\System32/, `${name}: задаёт %SystemRoot%\\System32`);
    const lines = content.split(/\r?\n/).filter((l) => {
      const t = l.trim().toLowerCase();
      return t && !t.startsWith('rem ') && !t.startsWith('echo') && !t.startsWith('::');
    });
    for (const line of lines) {
      assert.doesNotMatch(
        line,
        /(?:^|[&|(\s])(?:fltmc|sc|reg|net|wevtutil|icacls|powershell|timeout)(?:\.exe)?(?=\s|$)/i,
        `${name}: голый вызов системной утилиты без %SystemRoot%\\System32: ${line}`,
      );
    }
  }

  assert.match(diag, /ReparsePoint/);
  assert.match(diag, /icacls\.exe"\s+"%ENOT_DIR%"\s+\/L\s+\/setowner\s+"\*S-1-5-18"/);
  assert.match(diag, /icacls\.exe"\s+"%ENOT_DIR%"\s+\/L\s+\/inheritance:r/);
  assert.match(diag, /FileMode\]::CreateNew/);
  assert.doesNotMatch(diag, /if errorlevel 2/i, 'P1-9: fail closed на errorlevel 1, не errorlevel 2');
  assert.ok(diag.indexOf('/setowner "*S-1-5-18"') < diag.indexOf('FileMode]::CreateNew'), 'ACL и owner до создания маркера');
});

test('0E-17: coturn (docker и install-server.sh) пишет no-tcp-relay и полный набор denied-peer-ip', { skip: skipPosix }, (t) => {
  const expectedRules = [
    'no-tcp-relay',
    'denied-peer-ip=0.0.0.0-0.255.255.255',
    'denied-peer-ip=10.0.0.0-10.255.255.255',
    'denied-peer-ip=100.64.0.0-100.127.255.255',
    'denied-peer-ip=127.0.0.0-127.255.255.255',
    'denied-peer-ip=169.254.0.0-169.254.255.255',
    'denied-peer-ip=172.16.0.0-172.31.255.255',
    'denied-peer-ip=192.168.0.0-192.168.255.255',
    'denied-peer-ip=::-::1',
    'denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    'denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    'denied-peer-ip=::ffff:0.0.0.0-::ffff:255.255.255.255',
  ];

  const installSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'install-server.sh'), 'utf8');
  const entrySrc = fs.readFileSync(path.join(ROOT, 'docker', 'coturn', 'entrypoint.sh'), 'utf8');
  assert.ok(installSrc.includes('no-tcp-relay'), 'install-server.sh: отсутствует no-tcp-relay');
  assert.ok(installSrc.includes('echo "denied-peer-ip=$ip_range"'), 'install-server.sh: отсутствует вывод denied-peer-ip');
  for (const rule of expectedRules) {
    assert.ok(entrySrc.includes(rule), `docker/coturn/entrypoint.sh: отсутствует ${rule}`);
    if (rule.startsWith('denied-peer-ip=')) {
      const range = rule.slice('denied-peer-ip='.length);
      assert.ok(installSrc.includes(range), `install-server.sh: отсутствует диапазон ${range}`);
    }
  }
  assert.match(installSrc, /ENOT_TURN_ALLOW_PRIVATE_PEERS/);
  assert.match(entrySrc, /ENOT_TURN_ALLOW_PRIVATE_PEERS/);

  // Прогоняем docker/coturn/entrypoint.sh на временном пути конфига с фейковым turnserver
  const dir = mkTmp(t, 'enot-coturn-');
  const conf = path.join(dir, 'turnserver.conf');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'turnserver'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const testEntry = path.join(dir, 'entrypoint.sh');
  fs.writeFileSync(testEntry, entrySrc.replaceAll('/run/turnserver.conf', conf), { mode: 0o755 });

  const runDefault = spawnSync('sh', [testEntry], {
    encoding: 'utf8',
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, TURN_SECRET: 'test-secret', DOMAIN: 'turn.example.com' },
  });
  assert.equal(runDefault.status, 0, runDefault.stderr);
  const confDefault = fs.readFileSync(conf, 'utf8');
  for (const rule of expectedRules) {
    assert.ok(confDefault.includes(`${rule}\n`), `отсутствует в сгенерированном конфиге: ${rule}`);
  }

  const runOptIn = spawnSync('sh', [testEntry], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      TURN_SECRET: 'test-secret',
      ENOT_TURN_ALLOW_PRIVATE_PEERS: '1',
    },
  });
  assert.equal(runOptIn.status, 0, runOptIn.stderr);
  const confOptIn = fs.readFileSync(conf, 'utf8');
  assert.match(confOptIn, /^no-tcp-relay$/m);
  assert.doesNotMatch(confOptIn, /^denied-peer-ip=/m);
});

test('0E-18: build-pre.yml передаёт input version через env и отклоняет не-semver инъекции', { skip: skipPosix }, () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build-pre.yml'), 'utf8');
  const setVerStep = wf.slice(wf.indexOf('- name: Set version'), wf.indexOf('- name: Build Windows'));
  const runPart = setVerStep.slice(setVerStep.indexOf('run:'));
  assert.doesNotMatch(runPart, /\$\{\{\s*github\.event\.inputs\./, 'запрещена прямая интерполяция ${{ github.event.inputs.* }} в run:');
  assert.match(setVerStep, /INPUT_VERSION:\s*\$\{\{\s*github\.event\.inputs\.version\s*\}\}/);
  assert.match(runPart, /\[\[ ! "\$INPUT_VERSION" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\(-\[0-9A-Za-z\.-\]\+\)\?\$ \]\]/);
  assert.match(runPart, /npm version "\$INPUT_VERSION"/);

  const checkVer = (v) => spawnSync(
    'bash',
    ['-c', 'if [[ ! "$INPUT_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then exit 1; fi'],
    { env: { ...process.env, INPUT_VERSION: v } },
  ).status;

  assert.equal(checkVer('1.2.0-pre.1'), 0);
  assert.equal(checkVer('1.2.0'), 0);
  for (const bad of ['1.0.0; id', '1.0.0$(whoami)', '1.0.0`id`', '1.0.0\nwhoami', 'v1.0.0', '']) {
    assert.notEqual(checkVer(bad), 0, `должно отклоняться: ${JSON.stringify(bad)}`);
  }
});
