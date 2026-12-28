#!/usr/bin/env node
// Сборка единого универсального установщика macOS (arm64 + x64 DMG, ADR 0043 + Волна 4).
// Гарантирует наличие обоих нативных модулей @koromix/koffi-darwin-{arm64,x64},
// поддерживает безопасную подпись EnotDesk Project Signing с чтением пароля
// строго из файла ENOT_MAC_SIGN_PASS_FILE (временный keychain + очистка в finally),
// проверяет lipo -archs и codesign --verify --deep --strict, и обновляет манифест.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureKoffiPackages } from './prepare-arch-deps.mjs';
import { writeInstallMetadata } from './make-install-manifest.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_FEED = 'https://github.com/Flint-sega/enotdesk/releases/latest/download/';
export const DEFAULT_MAC_SIGN_IDENTITY = 'EnotDesk Project Signing';

// Подготовка временного keychain для подписи macOS строго из ENOT_MAC_SIGN_PASS_FILE.
// Пароль никогда не принимается в argv/логах; keychain гарантированно удаляется в cleanup().
export function prepareMacSigningEnv(env = process.env, { execSyncImpl = execFileSync } = {}) {
  if (env.ENOT_MAC_SIGN_KEYCHAIN && env.ENOT_MAC_SIGN_IDENTITY) {
    return {
      env: { ...env },
      signed: true,
      cleanup: () => {},
    };
  }
  const p12PathEnv = String(env.ENOT_MAC_SIGN_P12 || '').trim();
  const p12Base64 = String(env.ENOT_MAC_SIGN_P12_BASE64 || '').trim();
  const passFile = String(env.ENOT_MAC_SIGN_PASS_FILE || '').trim();
  if ((!p12PathEnv && !p12Base64) || !passFile) {
    return { env: { ...env }, signed: false, cleanup: () => {} };
  }
  if (!fs.existsSync(passFile)) {
    throw new Error(`build-mac-unified: ENOT_MAC_SIGN_PASS_FILE не найден: ${passFile}`);
  }
  const pass = fs.readFileSync(passFile, 'utf8').replace(/\r?\n$/, '');
  if (!pass) {
    throw new Error('build-mac-unified: ENOT_MAC_SIGN_PASS_FILE пуст');
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-macsign-'));
  const kcPath = path.join(tmpDir, 'enot-sign.keychain-db');
  const kcPass = crypto.randomBytes(16).toString('hex');
  const identity = String(env.ENOT_MAC_SIGN_IDENTITY || DEFAULT_MAC_SIGN_IDENTITY).trim();
  let tempP12 = null;

  const cleanup = () => {
    try { execSyncImpl('security', ['delete-keychain', kcPath], { stdio: 'ignore' }); } catch { /* ignore */ }
    if (tempP12) { try { fs.unlinkSync(tempP12); } catch { /* ignore */ } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    let p12Path = p12PathEnv;
    if (!p12Path && p12Base64) {
      tempP12 = path.join(tmpDir, 'sign.p12');
      fs.writeFileSync(tempP12, Buffer.from(p12Base64, 'base64'), { mode: 0o600 });
      p12Path = tempP12;
    }
    if (!fs.existsSync(p12Path)) {
      throw new Error(`build-mac-unified: файл сертификата не найден: ${p12Path}`);
    }
    execSyncImpl('security', ['create-keychain', '-p', kcPass, kcPath], { stdio: 'ignore' });
    execSyncImpl('security', ['set-keychain-settings', '-lut', '3600', kcPath], { stdio: 'ignore' });
    execSyncImpl('security', ['unlock-keychain', '-p', kcPass, kcPath], { stdio: 'ignore' });
    execSyncImpl('security', ['import', p12Path, '-k', kcPath, '-P', pass, '-T', '/usr/bin/codesign'], { stdio: 'ignore' });
    execSyncImpl('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', kcPass, kcPath], { stdio: 'ignore' });
    if (tempP12) { try { fs.unlinkSync(tempP12); tempP12 = null; } catch { /* ignore */ } }
    return {
      env: {
        ...env,
        ENOT_MAC_SIGN_KEYCHAIN: kcPath,
        ENOT_MAC_SIGN_IDENTITY: identity,
      },
      signed: true,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export async function buildMacUniversal({
  bakedServerUrl = process.env.ENOT_BAKED_SERVER_URL || '',
  feedUrl = process.env.ENOT_FEED_URL || DEFAULT_FEED,
} = {}) {
  await ensureKoffiPackages('mac-universal', { rootDir: ROOT });
  const signing = prepareMacSigningEnv(process.env);
  try {
    const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
    const args = [
      cli,
      '--config', 'build/electron-builder.yml',
      '--mac', 'dmg',
      '--universal',
      '--publish', 'never',
      '-c.publish.provider=generic',
      `-c.publish.url=${feedUrl}`,
      `-c.extraMetadata.ENOT_BAKED_SERVER_URL=${bakedServerUrl}`,
    ];
    execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', env: signing.env });

    const dmgPath = path.join(ROOT, 'dist', 'EnotDesk-mac-universal.dmg');
    if (!fs.existsSync(dmgPath)) {
      throw new Error(`build-mac-unified: не найден итоговый образ ${dmgPath}`);
    }
    const appPath = path.join(ROOT, 'dist', 'mac-universal', 'EnotDesk.app');
    const appBin = path.join(appPath, 'Contents', 'MacOS', 'EnotDesk');
    if (fs.existsSync(appBin)) {
      const archs = execFileSync('lipo', ['-archs', appBin], { encoding: 'utf8' }).trim();
      console.log(`  • lipo -archs: ${archs}`);
      if (!archs.includes('x86_64') || !archs.includes('arm64')) {
        throw new Error(`build-mac-unified: ожидались обе архитектуры (x86_64 arm64), получено: ${archs}`);
      }
      if (signing.signed) {
        execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
        const req = execFileSync('codesign', ['-dr', '-', appPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        if (!/certificate root = H"[0-9a-f]{40}"/.test(req)) {
          throw new Error(`build-mac-unified: неожиданное designated requirement: ${req}`);
        }
        console.log('  • codesign: --verify --deep --strict OK');
      }
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    writeInstallMetadata({ distDir: path.join(ROOT, 'dist'), version: pkg.version, writeLatestYml: false });
    return dmgPath;
  } finally {
    signing.cleanup();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dmg = await buildMacUniversal();
  console.log(`• macOS universal installer: ${dmg}`);
}
