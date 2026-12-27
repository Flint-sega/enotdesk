#!/usr/bin/env node
// Сборка единого универсального установщика macOS (arm64 + x64 DMG, ADR 0043).
// Гарантирует наличие обоих нативных модулей @koromix/koffi-darwin-{arm64,x64}
// до вызова electron-builder --mac и проверяет итоговый universal бинарник.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureKoffiPackages } from './prepare-arch-deps.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_FEED = 'https://github.com/Flint-sega/enotdesk/releases/latest/download/';

export async function buildMacUniversal({
  bakedServerUrl = process.env.ENOT_BAKED_SERVER_URL || '',
  feedUrl = process.env.ENOT_FEED_URL || DEFAULT_FEED,
} = {}) {
  await ensureKoffiPackages('mac-universal', { rootDir: ROOT });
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
  execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });

  const dmgPath = path.join(ROOT, 'dist', 'EnotDesk-mac-universal.dmg');
  if (!fs.existsSync(dmgPath)) {
    throw new Error(`build-mac-unified: не найден итоговый образ ${dmgPath}`);
  }
  const appBin = path.join(ROOT, 'dist', 'mac-universal', 'EnotDesk.app', 'Contents', 'MacOS', 'EnotDesk');
  if (fs.existsSync(appBin)) {
    const archs = execFileSync('lipo', ['-archs', appBin], { encoding: 'utf8' }).trim();
    console.log(`  • lipo -archs: ${archs}`);
    if (!archs.includes('x86_64') || !archs.includes('arm64')) {
      throw new Error(`build-mac-unified: ожидались обе архитектуры (x86_64 arm64), получено: ${archs}`);
    }
  }
  return dmgPath;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dmg = await buildMacUniversal();
  console.log(`• macOS universal installer: ${dmg}`);
}
