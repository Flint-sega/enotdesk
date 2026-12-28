// Юнит- и контрактные тесты Волны 4: прозрачное SHA-256 самообновление (self-update.mjs),
// mac-universal в манифесте и ENOT_MAC_SIGN_PASS_FILE в build-mac-unified.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MANIFEST_NAME, targetKeyForPlatform, manifestBaseUrls, validateUpdateManifest,
  checkManifestUpdate, verifyFileSha256, downloadAndVerifyUpdate, applyDownloadedUpdate,
} from '../lib/self-update.mjs';
import { prepareMacSigningEnv } from '../../scripts/build-mac-unified.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function mkTmp(t, prefix = 'enot-su-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('self-update: targetKeyForPlatform и строгий HTTPS в manifestBaseUrls', () => {
  assert.equal(targetKeyForPlatform('darwin', 'arm64'), 'mac-universal');
  assert.equal(targetKeyForPlatform('darwin', 'x64'), 'mac-universal');
  assert.equal(targetKeyForPlatform('linux', 'x64'), 'linux-x64');
  assert.equal(targetKeyForPlatform('linux', 'arm64'), 'linux-arm64');
  assert.equal(targetKeyForPlatform('win32', 'x64'), 'win-x64');
  assert.equal(targetKeyForPlatform('win32', 'ia32'), 'win-ia32');
  assert.equal(targetKeyForPlatform('freebsd', 'x64'), null);

  // HTTP primary без allowHttpPrimary отбрасывается; остаётся только HTTPS fallback
  const strict = manifestBaseUrls({ serverUrl: 'http://192.168.1.5:8080', allowHttpPrimary: false });
  assert.equal(strict.length, 1);
  assert.ok(strict[0].baseUrl.startsWith('https://'));

  const httpsPrimary = manifestBaseUrls({ serverUrl: 'https://support.ruenot.site' });
  assert.equal(httpsPrimary[0].baseUrl, 'https://support.ruenot.site/api/v1/downloads-files');
  assert.equal(httpsPrimary.length, 2);
});

test('self-update: checkManifestUpdate с fallback primary -> GitHub и валидация манифеста', async () => {
  const payload = Buffer.from('DMG-BINARY-CONTENT-V120');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const goodManifest = {
    schema: 1,
    version: '1.2.0',
    targets: {
      'mac-universal': { file: 'EnotDesk-mac-universal.dmg', sha256: sha, size: payload.length },
    },
  };
  assert.equal(validateUpdateManifest(goodManifest).ok, true);
  assert.equal(validateUpdateManifest({
    schema: 1, version: '1.2.0',
    targets: { 'mac-universal': { file: '../evil.dmg', sha256: sha, size: 10 } },
  }).ok, false);

  const calls = [];
  const fetchFake = async (url) => {
    calls.push(url);
    if (url.includes('support.ruenot.site')) return { ok: false, status: 503, url };
    return { ok: true, status: 200, url, json: async () => goodManifest };
  };

  const res = await checkManifestUpdate({
    currentVersion: '1.1.0',
    platform: 'darwin',
    arch: 'arm64',
    serverUrl: 'https://support.ruenot.site',
    fetchImpl: fetchFake,
  });
  assert.equal(res.ok, true);
  assert.equal(res.update, true);
  assert.equal(res.version, '1.2.0');
  assert.equal(res.targetKey, 'mac-universal');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].endsWith(`/${MANIFEST_NAME}`));
  assert.ok(calls[1].startsWith('https://github.com/'));

  const sameVer = await checkManifestUpdate({
    currentVersion: '1.2.0',
    platform: 'darwin',
    arch: 'arm64',
    serverUrl: 'https://support.ruenot.site',
    fetchImpl: fetchFake,
  });
  assert.equal(sameVer.ok, true);
  assert.equal(sameVer.update, false);
});

test('self-update: fail-closed SHA-256 при скачивании (битый файл немедленно удаляется)', async (t) => {
  const dir = mkTmp(t);
  const payload = Buffer.from('VALID-TARBALL-BYTES');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const entry = { file: 'EnotDesk-linux-x64-payload.tar.gz', sha256: sha, size: payload.length };

  // Успешная загрузка + проверка SHA-256
  const okRes = await downloadAndVerifyUpdate({
    baseUrl: 'https://support.ruenot.site/api/v1/downloads-files',
    entry,
    destDir: dir,
    fetchImpl: async (url) => ({ ok: true, status: 200, url, arrayBuffer: async () => payload }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.sha256, sha);
  assert.equal((await verifyFileSha256(okRes.filePath, sha)).ok, true);

  // Подменённые байты той же длины → sha256-mismatch, файл удалён
  const dirBad = mkTmp(t);
  const tampered = Buffer.from('XALID-TARBALL-BYTES');
  const badRes = await downloadAndVerifyUpdate({
    baseUrl: 'https://support.ruenot.site/api/v1/downloads-files',
    entry,
    destDir: dirBad,
    fetchImpl: async (url) => ({ ok: true, status: 200, url, arrayBuffer: async () => tampered }),
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, 'sha256-mismatch');
  assert.equal(fs.existsSync(path.join(dirBad, entry.file)), false, 'битый файл обязан быть удалён');

  // Запрет редиректа на HTTP
  const httpRedir = await downloadAndVerifyUpdate({
    baseUrl: 'https://support.ruenot.site/api/v1/downloads-files',
    entry,
    destDir: dirBad,
    fetchImpl: async () => ({ ok: true, status: 200, url: 'http://evil.example/a.tar.gz', arrayBuffer: async () => payload }),
  });
  assert.equal(httpRedir.ok, false);
  assert.equal(httpRedir.reason, 'https-required');
});

test('self-update: applyDownloadedUpdate для Linux (--system sudo copy / --user) и macOS', async (t) => {
  const dir = mkTmp(t);
  const pkg = path.join(dir, 'EnotDesk-linux-x64-payload.tar.gz');
  fs.writeFileSync(pkg, 'FAKE-TGZ');

  // Linux /opt/enotdesk -> копирует готовую команду sudo в буфер
  let copied = '';
  const sysRes = await applyDownloadedUpdate({
    platform: 'linux',
    filePath: pkg,
    execPath: '/opt/enotdesk/enotdesk',
    copyClipboard: (c) => { copied = c; },
  });
  assert.equal(sysRes.ok, true);
  assert.equal(sysRes.mode, 'sudo-command');
  assert.match(copied, /^sudo bash EnotDesk-linux-setup\.sh --system --local /);

  // Linux --user со скриптом установки
  const setup = path.join(dir, 'EnotDesk-linux-setup.sh');
  fs.writeFileSync(setup, '#!/bin/sh\nexit 0\n');
  const ranArgs = [];
  const usrRes = await applyDownloadedUpdate({
    platform: 'linux',
    filePath: pkg,
    execPath: '/home/user/.local/lib/enotdesk/enotdesk',
    setupScriptPath: setup,
    execFileImpl: (cmd, args, _opts, cb) => { ranArgs.push([cmd, ...args]); cb(null, 'ok', ''); },
  });
  assert.equal(usrRes.ok, true);
  assert.equal(usrRes.mode, 'linux-user-applied');
  assert.deepEqual(ranArgs[0], ['bash', setup, '--user', '--local', pkg, '--yes']);

  // macOS fallback: открытие проверенного .dmg при отказе hdiutil
  const dmg = path.join(dir, 'EnotDesk-mac-universal.dmg');
  fs.writeFileSync(dmg, 'FAKE-DMG');
  let opened = '';
  const macRes = await applyDownloadedUpdate({
    platform: 'darwin',
    filePath: dmg,
    execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error('no-hdiutil')),
    openPath: (p) => { opened = p; },
  });
  assert.equal(macRes.ok, true);
  assert.equal(macRes.mode, 'opened-dmg');
  assert.equal(opened, dmg);
});

test('build-mac-unified: prepareMacSigningEnv читает пароль из ENOT_MAC_SIGN_PASS_FILE и удаляет keychain в cleanup', (t) => {
  const dir = mkTmp(t);
  const p12 = path.join(dir, 'cert.p12');
  const passFile = path.join(dir, 'pass.txt');
  fs.writeFileSync(p12, 'FAKE-P12');
  fs.writeFileSync(passFile, 'super-secret-pass\n', { mode: 0o600 });

  const cmds = [];
  const res = prepareMacSigningEnv({
    ENOT_MAC_SIGN_P12: p12,
    ENOT_MAC_SIGN_PASS_FILE: passFile,
  }, {
    execSyncImpl: (cmd, args) => { cmds.push([cmd, ...args]); },
  });
  assert.equal(res.signed, true);
  assert.equal(res.env.ENOT_MAC_SIGN_IDENTITY, 'EnotDesk Project Signing');
  assert.ok(res.env.ENOT_MAC_SIGN_KEYCHAIN.endsWith('enot-sign.keychain-db'));
  assert.ok(cmds.some((c) => c[0] === 'security' && c[1] === 'import' && c.includes('super-secret-pass')));

  res.cleanup();
  assert.ok(cmds.some((c) => c[0] === 'security' && c[1] === 'delete-keychain'));
});

test('self-update: контракты preload, main SEC-010 confirmation и UI кнопок', () => {
  const diagIpc = read('client/main/diagnostics-ipc.mjs');
  const preload = read('client/preload.cjs');
  const html = read('client/renderer/index.html');
  assert.match(preload, /installUpdate:\s*\(\) => ipcRenderer\.invoke\('enot:installUpdate'\)/);
  assert.match(preload, /checkSelfUpdate:\s*\(\) => ipcRenderer\.invoke\('enot:checkSelfUpdate'\)/);
  assert.match(diagIpc, /ipcMain\.handle\('enot:installUpdate'/);
  assert.match(diagIpc, /dialog\.showMessageBox\(win/);
  assert.ok(html.includes('id="btn-update-now"'));
  assert.ok(html.includes('id="btn-settings-check-update"'));
});
