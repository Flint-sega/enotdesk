#!/usr/bin/env node
// Сборка единого установщика Windows (ADR 0043):
//   1. Подготовка @koromix/koffi-win32-x64 и @koromix/koffi-win32-ia32
//   2. Сборка Rust-хелпера (x64 + i686) в раздельные папки и NSIS payloads:
//      - dist/EnotDesk-win-x64-payload.exe  (Electron 44.9.3)
//      - dist/EnotDesk-win-ia32-payload.exe (Electron 43.10.1)
//   3. Компиляция единого dist/EnotDesk-Setup.exe (makensis build/unified-setup.nsi)
//   4. Генерация dist/EnotDesk-install-manifest.json и dist/latest.yml
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureKoffiPackages } from './prepare-arch-deps.mjs';
import { hashFile, writeInstallMetadata } from './make-install-manifest.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_FALLBACK = 'https://github.com/Flint-sega/enotdesk/releases/latest/download';
export const ELECTRON_IA32_VERSION = '43.10.1';

export function toFourPartVersion(version) {
  const m = String(version ?? '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}.${m[3]}.0` : '1.0.0.0';
}

export function normalizePrimaryBaseUrl(bakedServerUrl) {
  const raw = String(bakedServerUrl ?? '').trim();
  if (!raw) return '';
  if (/["'`$\\\s\p{Cc}]/u.test(raw)) {
    throw new Error(`build-win-unified: недопустимые символы в ENOT_BAKED_SERVER_URL: ${raw}`);
  }
  let parsed;
  try { parsed = new URL(raw); } catch {
    throw new Error(`build-win-unified: некорректный ENOT_BAKED_SERVER_URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`build-win-unified: неподдерживаемая схема URL: ${parsed.protocol}`);
  }
  const clean = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return clean.endsWith('/api/v1/downloads-files') ? clean : `${clean}/api/v1/downloads-files`;
}

function findMakensis() {
  if (process.env.MAKENSIS_BIN) return process.env.MAKENSIS_BIN;
  const candidates = [
    'makensis',
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ];
  for (const c of candidates) {
    if (c === 'makensis' || fs.existsSync(c)) {
      try {
        execFileSync(c, ['-VERSION'], { stdio: 'ignore' });
        return c;
      } catch { /* пробуем следующий путь */ }
    }
  }
  throw new Error('build-win-unified: не найден makensis (установите NSIS или задайте MAKENSIS_BIN)');
}

function buildHelper(rustTarget, archLabel) {
  const env = { ...process.env, RUSTFLAGS: '-C target-feature=+crt-static' };
  execFileSync('cargo', ['build', '--release', '--target', rustTarget, '--manifest-path', 'helper/video/Cargo.toml'], {
    cwd: ROOT,
    stdio: 'inherit',
    env,
  });
  const src = path.join(ROOT, 'helper', 'video', 'target', rustTarget, 'release', 'enotdesk-video.exe');
  // P2-5: храним хелперы раздельно по архитектурам, чтобы i686 никогда не перезаписал x64
  const archDir = path.join(ROOT, 'helper', 'video', 'bin', archLabel);
  fs.mkdirSync(archDir, { recursive: true });
  fs.copyFileSync(src, path.join(archDir, 'enotdesk-video.exe'));
  return path.join(archDir, 'enotdesk-video.exe');
}

function stageHelperForPack(archLabel) {
  const src = path.join(ROOT, 'helper', 'video', 'bin', archLabel, 'enotdesk-video.exe');
  const dst = path.join(ROOT, 'helper', 'video', 'bin', 'enotdesk-video.exe');
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dst);
  }
  return dst;
}

function packPayload({ arch, electronVersion, bakedServerUrl, feedUrl, electronCache }) {
  // P1-4: прямой вызов electron-builder через process.execPath без shell: true (без cmd.exe)
  const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
  const args = [
    cli,
    '--config', 'build/electron-builder.yml',
    '--win', 'nsis',
    arch === 'ia32' ? '--ia32' : '--x64',
    '--publish', 'never',
    '-c.publish.provider=generic',
    `-c.publish.url=${feedUrl}`,
    `-c.extraMetadata.ENOT_BAKED_SERVER_URL=${bakedServerUrl}`,
  ];
  if (electronVersion) args.push(`-c.electronVersion=${electronVersion}`);
  const env = { ...process.env };
  if (electronCache) env.ELECTRON_CACHE = electronCache;
  execFileSync(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env,
  });
}

export function normalizeSha256Arg(value, label = 'sha256') {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return '';
  if (!/^[0-9a-f]{64}$/.test(s)) {
    throw new Error(`build-win-unified: некорректный ${label} (ожидается 64 hex-символа): ${value}`);
  }
  return s;
}

export function compileUnifiedSetup({
  version,
  bakedServerUrl = '',
  fallbackBaseUrl = DEFAULT_FALLBACK,
  outFile = path.join(ROOT, 'dist', 'EnotDesk-Setup.exe'),
  allowHttp = false,
  sha256X64 = '',
  sha256Ia32 = '',
}) {
  const makensis = findMakensis();
  const primary = normalizePrimaryBaseUrl(bakedServerUrl);
  const normX64 = normalizeSha256Arg(sha256X64, 'sha256-x64');
  const normIa32 = normalizeSha256Arg(sha256Ia32, 'sha256-ia32');
  const defs = [
    '/INPUTCHARSET', 'UTF8',
    `/DAPP_VERSION=${version}`,
    `/DVI_VERSION=${toFourPartVersion(version)}`,
    `/DPRIMARY_BASE_URL=${primary}`,
    `/DFALLBACK_BASE_URL=${fallbackBaseUrl}`,
    `/DOUT_FILE=${outFile}`,
    `/DEXPECTED_SHA256_X64=${normX64}`,
    `/DEXPECTED_SHA256_IA32=${normIa32}`,
  ];
  if (allowHttp || primary.startsWith('http://')) defs.push('/DALLOW_HTTP_PRIMARY=1');
  execFileSync(makensis, [...defs, path.join(ROOT, 'build', 'unified-setup.nsi')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  return outFile;
}

export async function buildWinUnified({
  bakedServerUrl = process.env.ENOT_BAKED_SERVER_URL || '',
  feedUrl = process.env.ENOT_FEED_URL || `${DEFAULT_FALLBACK}/`,
  skipHelper = process.env.ENOT_SKIP_HELPER === '1',
  skipPayloads = false,
  arches = ['x64', 'ia32'],
  sha256X64 = '',
  sha256Ia32 = '',
} = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const distDir = path.join(ROOT, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  if (!skipPayloads) {
    await ensureKoffiPackages(arches.length > 1 ? 'win-dual' : `win-${arches[0]}`, { rootDir: ROOT });
    const stagedHelper = path.join(ROOT, 'helper', 'video', 'bin', 'enotdesk-video.exe');
    try {
      if (arches.includes('x64')) {
        if (!skipHelper) buildHelper('x86_64-pc-windows-msvc', 'x64');
        stageHelperForPack('x64');
        packPayload({
          arch: 'x64',
          electronVersion: null,
          bakedServerUrl,
          feedUrl,
          electronCache: process.env.ENOT_ELECTRON_CACHE_X64 || process.env.ELECTRON_CACHE || '',
        });
      }
      if (arches.includes('ia32')) {
        if (!skipHelper) buildHelper('i686-pc-windows-msvc', 'ia32');
        stageHelperForPack('ia32');
        packPayload({
          arch: 'ia32',
          electronVersion: ELECTRON_IA32_VERSION,
          bakedServerUrl,
          feedUrl,
          electronCache: process.env.ENOT_ELECTRON_CACHE_IA32 || process.env.ELECTRON_CACHE || '',
        });
      }
    } finally {
      // Убираем временный общий файл, чтобы случайный ручной pack не подхватил чужую архитектуру
      fs.rmSync(stagedHelper, { force: true });
    }
  }

  let resolvedShaX64 = normalizeSha256Arg(sha256X64, 'sha256-x64');
  let resolvedShaIa32 = normalizeSha256Arg(sha256Ia32, 'sha256-ia32');
  const x64Payload = path.join(distDir, 'EnotDesk-win-x64-payload.exe');
  const ia32Payload = path.join(distDir, 'EnotDesk-win-ia32-payload.exe');
  if (!resolvedShaX64 && fs.existsSync(x64Payload)) resolvedShaX64 = hashFile(x64Payload, 'sha256', 'hex');
  if (!resolvedShaIa32 && fs.existsSync(ia32Payload)) resolvedShaIa32 = hashFile(ia32Payload, 'sha256', 'hex');

  const setupPath = compileUnifiedSetup({
    version: pkg.version,
    bakedServerUrl,
    allowHttp: process.env.ENOT_ALLOW_HTTP_INSTALLER === '1',
    sha256X64: resolvedShaX64,
    sha256Ia32: resolvedShaIa32,
  });
  const meta = writeInstallMetadata({ distDir, version: pkg.version, writeLatestYml: true });
  return { setupPath, ...meta };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const skipPayloads = process.argv.includes('--setup-only');
  const skipHelper = process.argv.includes('--skip-helper') || process.env.ENOT_SKIP_HELPER === '1';
  const shaX64Arg = process.argv.find((a) => a.startsWith('--sha256-x64='));
  const shaIa32Arg = process.argv.find((a) => a.startsWith('--sha256-ia32='));
  const sha256X64 = shaX64Arg ? shaX64Arg.slice('--sha256-x64='.length) : '';
  const sha256Ia32 = shaIa32Arg ? shaIa32Arg.slice('--sha256-ia32='.length) : '';
  const res = await buildWinUnified({ skipPayloads, skipHelper, sha256X64, sha256Ia32 });
  console.log(`• Windows unified installer: ${res.setupPath}`);
}
