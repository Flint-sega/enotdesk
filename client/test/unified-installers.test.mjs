// Тесты единых установщиков (ADR 0043): генератор манифеста + latest.yml,
// подготовка cross-arch koffi (триплет <os>_<arch>/koffi.node), контракт
// build/unified-setup.nsi (включая --updated/--force-run и fail-closed SHA-256),
// и живой интеграционный прогон скрипта EnotDesk-linux-setup.sh (онлайн против
// локального HTTP-сервера, отказ при битом SHA-256, защита от автоподхвата без
// манифеста и --uninstall).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

import {
  buildManifest,
  validateManifest,
  buildWindowsLatestYml,
  writeInstallMetadata,
  MANIFEST_NAME,
} from '../../scripts/make-install-manifest.mjs';
import { ensureKoffiPackages, koffiVersion, ARCH_GROUPS, KOFFI_TRIPLETS } from '../../scripts/prepare-arch-deps.mjs';
import { renderLinuxInstaller, normalizePrimaryBaseUrl } from '../../scripts/build-linux-unified.mjs';
import { toFourPartVersion, ELECTRON_IA32_VERSION } from '../../scripts/build-win-unified.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function mkTmp(t, prefix = 'enot-uni-') {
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

test('make-install-manifest: собирает SHA-256 всех payload-пакетов и пишет latest.yml на EnotDesk-Setup.exe', (t) => {
  const dist = mkTmp(t);
  fs.writeFileSync(path.join(dist, 'EnotDesk-win-x64-payload.exe'), 'WIN64-BYTES');
  fs.writeFileSync(path.join(dist, 'EnotDesk-win-ia32-payload.exe'), 'WIN32-BYTES');
  fs.writeFileSync(path.join(dist, 'EnotDesk-linux-x64-payload.tar.gz'), 'LIN64-BYTES');
  fs.writeFileSync(path.join(dist, 'EnotDesk-mac-universal.dmg'), 'MAC-UNI-BYTES');
  fs.writeFileSync(path.join(dist, 'EnotDesk-Setup.exe'), 'SETUP-STUB');
  fs.writeFileSync(path.join(dist, 'random-ignore.bin'), 'IGNORED');

  const { manifest, manifestPath, latestPath } = writeInstallMetadata({ distDir: dist, version: '1.1.0' });
  assert.ok(fs.existsSync(manifestPath));
  assert.ok(fs.existsSync(latestPath));
  assert.equal(path.basename(manifestPath), MANIFEST_NAME);
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.version, '1.1.0');
  assert.deepEqual(Object.keys(manifest.targets).sort(), ['linux-x64', 'mac-universal', 'win-ia32', 'win-x64']);
  assert.equal(manifest.targets['mac-universal'].minOs, '13.0');
  assert.equal(manifest.targets['mac-universal'].sha256, crypto.createHash('sha256').update('MAC-UNI-BYTES').digest('hex'));
  assert.equal(manifest.targets['win-x64'].electron, '44.9.3');
  assert.equal(manifest.targets['win-ia32'].electron, ELECTRON_IA32_VERSION);
  assert.equal(manifest.targets['win-x64'].sha256, crypto.createHash('sha256').update('WIN64-BYTES').digest('hex'));
  assert.equal(validateManifest(manifest), true);

  const yml = fs.readFileSync(latestPath, 'utf8');
  assert.match(yml, /^version: 1\.1\.0$/m);
  assert.match(yml, /^path: EnotDesk-Setup\.exe$/m);
  assert.match(yml, /^\s+- url: EnotDesk-Setup\.exe$/m);
  const expectedSha512 = crypto.createHash('sha512').update('SETUP-STUB').digest('base64');
  assert.ok(yml.includes(`sha512: ${expectedSha512}`));

  assert.equal(buildWindowsLatestYml({ distDir: mkTmp(t), version: '1.1.0' }), null);
});

test('validateManifest: отклоняет path traversal, чужие цели и кривой SHA-256', () => {
  assert.throws(() => validateManifest({ schema: 2, version: '1.0.0', targets: {} }), /неподдерживаемая схема/);
  assert.throws(() => validateManifest({
    schema: 1,
    version: '1.0.0',
    targets: { 'win-x64': { file: '../evil.exe', sha256: 'a'.repeat(64), size: 10 } },
  }), /недопустимое имя файла/);
  assert.throws(() => validateManifest({
    schema: 1,
    version: '1.0.0',
    targets: { 'win-x64': { file: 'EnotDesk-win-x64-payload.exe', sha256: 'short', size: 10 } },
  }), /некорректный sha256/);
  assert.throws(() => validateManifest({
    schema: 1,
    version: '1.0.0',
    targets: { 'win7-x64': { file: 'EnotDesk-win7.exe', sha256: 'a'.repeat(64), size: 10 } },
  }), /неизвестный target/);
});

test('prepare-arch-deps: проверяет реальную структуру <triplet>/koffi.node и не перекачивает готовые', async (t) => {
  assert.match(koffiVersion(ROOT), /^\d+\.\d+\.\d+$/);
  assert.deepEqual(ARCH_GROUPS['mac-universal'], ['@koromix/koffi-darwin-arm64', '@koromix/koffi-darwin-x64']);
  assert.deepEqual(ARCH_GROUPS['win-dual'], ['@koromix/koffi-win32-x64', '@koromix/koffi-win32-ia32']);

  if (process.platform === 'win32') return;
  const fakeRoot = mkTmp(t, 'enot-koffi-root-');
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ dependencies: { koffi: '3.3.3' } }));

  const tgzDir = mkTmp(t, 'enot-koffi-tgz-');
  const makeFakeTgz = (pkgName) => {
    const triplet = KOFFI_TRIPLETS[pkgName];
    const stage = path.join(tgzDir, pkgName.replace(/[/@]/g, '_'));
    fs.mkdirSync(path.join(stage, 'package', triplet), { recursive: true });
    fs.writeFileSync(path.join(stage, 'package', triplet, 'koffi.node'), `FAKE-${pkgName}`);
    const tgz = `${stage}.tgz`;
    execFileSync('tar', ['-czf', tgz, '-C', stage, 'package']);
    return tgz;
  };

  const fetched = await ensureKoffiPackages('mac-universal', {
    rootDir: fakeRoot,
    fetchTarball: (pkg) => makeFakeTgz(pkg),
  });
  assert.deepEqual(fetched.map((r) => r.status), ['fetched', 'fetched']);
  assert.ok(fs.existsSync(path.join(fakeRoot, 'node_modules/@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node')));
  assert.ok(fs.existsSync(path.join(fakeRoot, 'node_modules/@koromix/koffi-darwin-x64/darwin_x64/koffi.node')));

  // Повторный вызов видит готовые бинарники и не перекачивает их
  const second = await ensureKoffiPackages('mac-universal', {
    rootDir: fakeRoot,
    fetchTarball: () => { throw new Error('не должно вызываться повторно'); },
  });
  assert.deepEqual(second.map((r) => r.status), ['present', 'present']);
});

test('build/unified-setup.nsi: контракт безопасности, ОС, архитектуры, --updated/--force-run, SHA-256 и $SYSDIR', () => {
  const nsi = fs.readFileSync(path.join(ROOT, 'build', 'unified-setup.nsi'), 'utf8');
  assert.match(nsi, /^Unicode True$/m);
  assert.match(nsi, /^ManifestSupportedOS all$/m, 'без ManifestSupportedOS WinVer врёт на Win 10/11');
  assert.match(nsi, /^RequestExecutionLevel admin$/m);
  assert.match(nsi, /\$\{IfNot\} \$\{AtLeastWin10\}/, 'честный отказ на Windows < 10');
  assert.match(nsi, /\$\{If\} \$\{RunningX64\}[\s\S]*?EnotDesk-win-x64-payload\.exe[\s\S]*?\$\{Else\}[\s\S]*?EnotDesk-win-ia32-payload\.exe/);
  assert.match(nsi, /--proto "\$R3" --proto-redir "\$R3"/, 'строгое ограничение протокола и редиректов');
  assert.match(nsi, /nsExec::ExecToStack '"?\$SYSDIR\\certutil\.exe"? -hashfile /);
  // P2-1: защита стека при "error"/"timeout" от nsExec::ExecToStack
  assert.match(nsi, /\$\{If\} \$R0 == "error"[\s\S]*?\$\{OrIf\} \$R0 == "timeout"/);
  // Все nsExec вызовы — строго по $SYSDIR\...
  const cmds = [...nsi.matchAll(/nsExec::Exec(?:ToStack)?\s+(.+)$/gm)].map((m) => m[1].trim());
  assert.ok(cmds.length >= 2);
  for (const c of cmds) {
    assert.match(c, /^['"]+"?\$SYSDIR\\(curl|certutil)\.exe/, `команда без $SYSDIR: ${c}`);
  }
  // P0-2: проброс /S, --updated, --force-run до /D=$INSTDIR (без GetOptions, чтобы / в URL не резал /SERVER=)
  assert.match(nsi, /Push "--updated"\s*\r?\n\s*Call HasCliFlag/);
  assert.match(nsi, /Push "--force-run"\s*\r?\n\s*Call HasCliFlag/);
  assert.match(nsi, /Push "\/SERVER="\s*\r?\n\s*Call ExtractCliValue/);
  assert.ok(nsi.indexOf('--updated"') < nsi.indexOf('/D=$INSTDIR'), '--updated идёт до /D=');
  assert.ok(nsi.indexOf('--force-run"') < nsi.indexOf('/D=$INSTDIR'), '--force-run идёт до /D=');
  // 0E-12: автоподхват локального файла в $EXEDIR без /LOCAL= запрещён;
  // вшитые SHA-256 и проверка manifest.version обязательны, при отказе/несовпадении
  // PrimaryBase уходит в FALLBACK_BASE_URL до выхода с кодом 12.
  assert.doesNotMatch(nsi, /\$\{AndIf\} \$\{FileExists\} "\$EXEDIR\\\$ExpectedFile"/, 'автоподхват в $EXEDIR без /LOCAL= отключён');
  assert.match(nsi, /^!ifndef EXPECTED_SHA256_X64$/m);
  assert.match(nsi, /^!ifndef EXPECTED_SHA256_IA32$/m);
  assert.match(nsi, /StrCmpS \$ManifestVer "\$\{APP_VERSION\}"/);
  assert.match(nsi, /Delete "\$PayloadPath"[\s\S]*?StrCpy \$0 12/, 'удаление битого файла при провале SHA-256');
  assert.equal(toFourPartVersion('1.2.3-rc.1'), '1.2.3.0');
  assert.equal(normalizePrimaryBaseUrl('https://support.ruenot.site/'), 'https://support.ruenot.site/api/v1/downloads-files');
  assert.equal(normalizePrimaryBaseUrl(''), '');
  assert.throws(() => normalizePrimaryBaseUrl('https://a.b/"evil'), /недопустимые символы/);
  assert.throws(() => normalizePrimaryBaseUrl('ftp://a.b'), /неподдерживаемая схема/);
});

test('EnotDesk-linux-setup.sh: bash -n, онлайн-установка с SHA-256, fail-closed на битом хеше, пробелы в пути и --uninstall', async (t) => {
  if (process.platform === 'win32') return;
  const work = mkTmp(t, 'enot-linux-setup-');
  const distDir = path.join(work, 'dist');
  // Специально проверяем HOME с пробелом (P1-2)
  const fakeHome = path.join(work, 'home user');
  const pkgSrc = path.join(work, 'pkg-src', 'EnotDesk-1.1.0');
  fs.mkdirSync(path.join(pkgSrc, 'resources'), { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const fakeExe = path.join(pkgSrc, 'enotdesk');
  fs.writeFileSync(fakeExe, '#!/usr/bin/env sh\necho "ENOT_LAUNCH:$*"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(pkgSrc, 'resources', 'icon.png'), 'PNG-FAKE');
  const payloadFile = 'EnotDesk-linux-x64-payload.tar.gz';
  execFileSync('tar', ['-czf', path.join(distDir, payloadFile), '-C', path.join(work, 'pkg-src'), 'EnotDesk-1.1.0']);

  const manifest = buildManifest({ distDir, version: '1.1.0' });
  fs.writeFileSync(path.join(distDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n');

  let tamper = false;
  const srv = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.replace(/^\/api\/v1\/downloads-files\//, ''));
    const full = path.join(distDir, path.basename(name));
    if (!fs.existsSync(full)) { res.writeHead(404); res.end('no'); return; }
    let data = fs.readFileSync(full);
    if (tamper && name === payloadFile) data = Buffer.concat([data, Buffer.from('TAMPERED')]);
    res.writeHead(200, { 'Content-Length': data.length });
    res.end(data);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  const scriptPath = path.join(work, 'EnotDesk-linux-setup.sh');
  fs.writeFileSync(scriptPath, renderLinuxInstaller({
    version: '1.1.0',
    bakedServerUrl: baseUrl,
    allowHttp: true,
  }), { mode: 0o755 });

  // 1. Синтаксическая проверка bash -n и защита wget --https-only + --proto-redir
  execFileSync('bash', ['-n', scriptPath]);
  const scriptSrc = fs.readFileSync(scriptPath, 'utf8');
  assert.match(scriptSrc, /--proto "\$proto" --proto-redir "\$proto"/);
  assert.match(scriptSrc, /--https-only/);

  const env = { ...process.env, HOME: fakeHome, ENOT_FORCE_ARCH: 'x86_64' };

  // 2. Негативный тест: подменённый payload обязан быть отклонён по SHA-256 (код 12, fail-closed)
  tamper = true;
  const bad = await runAsync('bash', [scriptPath, '--user', '--yes'], { env });
  assert.equal(bad.status, 12, `ожидался код 12 (SHA-256), получено ${bad.status}: ${bad.stderr}`);
  assert.match(bad.stderr, /SHA-256/);
  assert.ok(!fs.existsSync(path.join(fakeHome, '.local/lib/enotdesk/enotdesk')), 'после провала SHA-256 ничего не ставится');

  // 3. Онлайн-установка с валидным SHA-256 (асинхронно, не блокируя event loop)
  tamper = false;
  const okRun = await runAsync('bash', [scriptPath, '--user', '--yes'], { env });
  assert.equal(okRun.status, 0, `установка упала:\n${okRun.stdout}\n${okRun.stderr}`);
  const bin = path.join(fakeHome, '.local/bin/enotdesk');
  const desktop = path.join(fakeHome, '.local/share/applications/enotdesk.desktop');
  assert.ok(fs.existsSync(bin), 'обёртка ~/.local/bin/enotdesk создана');
  assert.ok(fs.existsSync(desktop), 'ярлык enotdesk.desktop создан');
  assert.match(fs.readFileSync(desktop, 'utf8'), /MimeType=x-scheme-handler\/enotdesk;/);
  // Обёртка корректно работает с пробелом в HOME и выбирает headless / x11
  const runHeadless = execFileSync(bin, ['--test'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.match(runHeadless, /ENOT_LAUNCH:--ozone-platform=headless --test/);
  const runX11 = execFileSync(bin, ['--test'], { env: { PATH: process.env.PATH, DISPLAY: ':0' }, encoding: 'utf8' });
  assert.match(runX11, /ENOT_LAUNCH:--ozone-platform=x11 --test/);

  // 4. Чистое удаление через enotdesk-uninstall
  const unRun = await runAsync(path.join(fakeHome, '.local/bin/enotdesk-uninstall'), [], { env });
  assert.equal(unRun.status, 0, unRun.stderr);
  assert.ok(!fs.existsSync(bin), 'бинарник удалён');
  assert.ok(!fs.existsSync(desktop), 'ярлык удалён');
  assert.ok(!fs.existsSync(path.join(fakeHome, '.local/lib/enotdesk')), 'каталог установки удалён');

  // 5. 0E-12: подброшенный файл (даже с манифестом) рядом со скриптом НЕ подхватывается без --local
  const dropDir = mkTmp(t, 'enot-drop-');
  const dropScript = path.join(dropDir, 'EnotDesk-linux-setup.sh');
  fs.writeFileSync(dropScript, renderLinuxInstaller({
    version: '1.1.0',
    bakedServerUrl: 'http://127.0.0.1:1', // недоступный сервер
    fallbackBaseUrl: 'https://127.0.0.1:1',
    allowHttp: true,
  }), { mode: 0o755 });
  fs.copyFileSync(path.join(distDir, payloadFile), path.join(dropDir, payloadFile));
  fs.copyFileSync(path.join(distDir, MANIFEST_NAME), path.join(dropDir, MANIFEST_NAME));
  const dropRun = await runAsync('bash', [dropScript, '--user', '--yes'], { env });
  assert.notEqual(dropRun.status, 0, 'без --local автоподхват соседнего файла+манифеста запрещён');
  assert.ok(!fs.existsSync(path.join(fakeHome, '.local/lib/enotdesk/enotdesk')));
});
