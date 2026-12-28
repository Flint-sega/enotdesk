#!/usr/bin/env node
// Сборка единого установщика Linux (ADR 0043):
//   1. Подготовка @koromix/koffi-linux-<arch>
//   2. Сборка payload tar.gz через electron-builder (--linux tar.gz) напрямую через node (без shell: true)
//   3. Генерация dist/EnotDesk-linux-setup.sh из scripts/linux-setup.sh.in
//   4. Обновление dist/EnotDesk-install-manifest.json
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureKoffiPackages } from './prepare-arch-deps.mjs';
import { hashFile, writeInstallMetadata } from './make-install-manifest.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_FALLBACK = 'https://github.com/Flint-sega/enotdesk/releases/latest/download';

export function normalizePrimaryBaseUrl(bakedServerUrl) {
  const raw = String(bakedServerUrl ?? '').trim();
  if (!raw) return '';
  if (/["'`$\\\s\p{Cc}]/u.test(raw)) {
    throw new Error(`build-linux-unified: недопустимые символы в ENOT_BAKED_SERVER_URL: ${raw}`);
  }
  let parsed;
  try { parsed = new URL(raw); } catch {
    throw new Error(`build-linux-unified: некорректный ENOT_BAKED_SERVER_URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`build-linux-unified: неподдерживаемая схема URL: ${parsed.protocol}`);
  }
  const clean = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return clean.endsWith('/api/v1/downloads-files') ? clean : `${clean}/api/v1/downloads-files`;
}

export function normalizeSha256Arg(value, label = 'sha256') {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return '';
  if (!/^[0-9a-f]{64}$/.test(s)) {
    throw new Error(`build-linux-unified: некорректный ${label} (ожидается 64 hex-символа): ${value}`);
  }
  return s;
}

export function renderLinuxInstaller({
  version,
  bakedServerUrl = '',
  fallbackBaseUrl = DEFAULT_FALLBACK,
  allowHttp = false,
  expectedSha256X64 = '',
  expectedSha256Arm64 = '',
  templatePath = path.join(ROOT, 'scripts', 'linux-setup.sh.in'),
}) {
  const primary = normalizePrimaryBaseUrl(bakedServerUrl);
  const httpFlag = allowHttp || primary.startsWith('http://') ? '1' : '0';
  const shaX64 = normalizeSha256Arg(expectedSha256X64, 'sha256-x64');
  const shaArm64 = normalizeSha256Arg(expectedSha256Arm64, 'sha256-arm64');
  return fs.readFileSync(templatePath, 'utf8')
    .replaceAll('__APP_VERSION__', () => String(version))
    .replaceAll('__PRIMARY_BASE_URL__', () => primary)
    .replaceAll('__FALLBACK_BASE_URL__', () => fallbackBaseUrl)
    .replaceAll('__ALLOW_HTTP_PRIMARY__', () => httpFlag)
    .replaceAll('__EXPECTED_SHA256_X64__', () => shaX64)
    .replaceAll('__EXPECTED_SHA256_ARM64__', () => shaArm64);
}

export async function buildLinuxUnified({
  arch = 'x64',
  bakedServerUrl = process.env.ENOT_BAKED_SERVER_URL || '',
  feedUrl = process.env.ENOT_FEED_URL || `${DEFAULT_FALLBACK}/`,
  skipPack = false,
  sha256X64 = '',
  sha256Arm64 = '',
} = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const distDir = path.join(ROOT, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  if (!skipPack) {
    await ensureKoffiPackages(arch === 'arm64' ? 'linux-arm64' : 'linux-x64', { rootDir: ROOT });
    const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
    const args = [
      cli,
      '--config', 'build/electron-builder.yml',
      '--linux', 'tar.gz',
      arch === 'arm64' ? '--arm64' : '--x64',
      '--publish', 'never',
      '-c.publish.provider=generic',
      `-c.publish.url=${feedUrl}`,
      `-c.extraMetadata.ENOT_BAKED_SERVER_URL=${bakedServerUrl}`,
    ];
    execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  }

  let resolvedShaX64 = normalizeSha256Arg(sha256X64, 'sha256-x64');
  let resolvedShaArm64 = normalizeSha256Arg(sha256Arm64, 'sha256-arm64');
  const x64Payload = path.join(distDir, 'EnotDesk-linux-x64-payload.tar.gz');
  const arm64Payload = path.join(distDir, 'EnotDesk-linux-arm64-payload.tar.gz');
  if (!resolvedShaX64 && fs.existsSync(x64Payload)) resolvedShaX64 = hashFile(x64Payload, 'sha256', 'hex');
  if (!resolvedShaArm64 && fs.existsSync(arm64Payload)) resolvedShaArm64 = hashFile(arm64Payload, 'sha256', 'hex');

  const outScript = path.join(distDir, 'EnotDesk-linux-setup.sh');
  const content = renderLinuxInstaller({
    version: pkg.version,
    bakedServerUrl,
    allowHttp: process.env.ENOT_ALLOW_HTTP_INSTALLER === '1',
    expectedSha256X64: resolvedShaX64,
    expectedSha256Arm64: resolvedShaArm64,
  });
  fs.writeFileSync(outScript, content, { mode: 0o755 });
  fs.chmodSync(outScript, 0o755);

  const meta = writeInstallMetadata({ distDir, version: pkg.version, writeLatestYml: false });
  return { outScript, ...meta };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const skipPack = process.argv.includes('--script-only');
  const archArg = process.argv.find((a) => a.startsWith('--arch='));
  const arch = archArg ? archArg.split('=')[1] : 'x64';
  const shaX64Arg = process.argv.find((a) => a.startsWith('--sha256-x64='));
  const shaArm64Arg = process.argv.find((a) => a.startsWith('--sha256-arm64='));
  const sha256X64 = shaX64Arg ? shaX64Arg.slice('--sha256-x64='.length) : '';
  const sha256Arm64 = shaArm64Arg ? shaArm64Arg.slice('--sha256-arm64='.length) : '';
  const res = await buildLinuxUnified({ arch, skipPack, sha256X64, sha256Arm64 });
  console.log(`• Linux unified installer: ${res.outScript}`);
}
