#!/usr/bin/env node
// Генератор манифеста единых установщиков (EnotDesk-install-manifest.json) и
// фида автообновления Windows (latest.yml -> EnotDesk-Setup.exe), ADR 0043.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const ROOT_PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const ELECTRON_MAIN_VERSION = String(ROOT_PKG.devDependencies?.electron ?? '44.9.3').replace(/^[^\d]*/, '');
const ELECTRON_IA32_VERSION = '43.10.1';

export const MANIFEST_NAME = 'EnotDesk-install-manifest.json';

// Строгий allowlist всех известных внутренних payload-пакетов.
export const PAYLOAD_SPECS = Object.freeze({
  'win-x64': {
    file: 'EnotDesk-win-x64-payload.exe',
    electron: ELECTRON_MAIN_VERSION,
    minOs: '10.0',
  },
  'win-ia32': {
    file: 'EnotDesk-win-ia32-payload.exe',
    electron: ELECTRON_IA32_VERSION,
    minOs: '10.0',
  },
  'linux-x64': {
    file: 'EnotDesk-linux-x64-payload.tar.gz',
    electron: ELECTRON_MAIN_VERSION,
  },
  'linux-arm64': {
    file: 'EnotDesk-linux-arm64-payload.tar.gz',
    electron: ELECTRON_MAIN_VERSION,
  },
  'mac-universal': {
    file: 'EnotDesk-mac-universal.dmg',
    electron: ELECTRON_MAIN_VERSION,
    minOs: '13.0',
  },
});

export const PAYLOAD_FILE_RE = /^EnotDesk-(?:win-(?:x64|ia32)-payload\.exe|linux-(?:x64|arm64)-payload\.tar\.gz|mac-universal\.dmg)$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export function hashFile(filePath, algo = 'sha256', enc = 'hex') {
  const h = crypto.createHash(algo);
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest(enc);
}

export function buildManifest({ distDir, version, electronVersions = {} }) {
  const ver = String(version ?? '').trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ver)) {
    throw new Error(`make-install-manifest: некорректная версия «${ver}»`);
  }
  const targets = {};
  for (const [key, spec] of Object.entries(PAYLOAD_SPECS)) {
    const full = path.join(distDir, spec.file);
    if (!fs.existsSync(full)) continue;
    const st = fs.statSync(full);
    targets[key] = {
      file: spec.file,
      sha256: hashFile(full, 'sha256', 'hex'),
      size: st.size,
      electron: String(electronVersions[key] || spec.electron),
      ...(spec.minOs ? { minOs: spec.minOs } : {}),
    };
  }
  return { schema: 1, version: ver, targets };
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest: ожидается объект');
  if (manifest.schema !== 1) throw new Error(`manifest: неподдерживаемая схема ${manifest.schema}`);
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    throw new Error(`manifest: некорректная версия ${manifest.version}`);
  }
  if (!manifest.targets || typeof manifest.targets !== 'object') throw new Error('manifest: отсутствует targets');
  for (const [key, entry] of Object.entries(manifest.targets)) {
    const spec = PAYLOAD_SPECS[key];
    if (!spec) throw new Error(`manifest: неизвестный target ${key}`);
    if (entry?.file !== spec.file || !PAYLOAD_FILE_RE.test(entry.file)) {
      throw new Error(`manifest: недопустимое имя файла для ${key}: ${entry?.file}`);
    }
    if (!SHA256_RE.test(String(entry?.sha256 ?? ''))) {
      throw new Error(`manifest: некорректный sha256 для ${key}`);
    }
    if (!Number.isInteger(entry?.size) || entry.size <= 0) {
      throw new Error(`manifest: некорректный size для ${key}`);
    }
  }
  return true;
}

export function buildWindowsLatestYml({ distDir, version, setupFile = 'EnotDesk-Setup.exe', now = new Date() }) {
  const full = path.join(distDir, setupFile);
  if (!fs.existsSync(full)) return null;
  const sha512 = hashFile(full, 'sha512', 'base64');
  const size = fs.statSync(full).size;
  const releaseDate = now.toISOString();
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${setupFile}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${setupFile}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    '',
  ].join('\n');
}

export function writeInstallMetadata({ distDir, version, writeLatestYml = true }) {
  const manifest = buildManifest({ distDir, version });
  validateManifest(manifest);
  const manifestPath = path.join(distDir, MANIFEST_NAME);
  // Pretty-print с 2 пробелами: читается и человеком, и чистым NSIS/awk-парсером.
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  let latestPath = null;
  if (writeLatestYml) {
    const yml = buildWindowsLatestYml({ distDir, version });
    if (yml) {
      latestPath = path.join(distDir, 'latest.yml');
      fs.writeFileSync(latestPath, yml, 'utf8');
    }
  }
  return { manifest, manifestPath, latestPath };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const distDir = path.resolve(process.argv[2] || 'dist');
  const version = process.argv[3] || process.env.ENOT_VERSION || ROOT_PKG.version;
  const { manifest, manifestPath, latestPath } = writeInstallMetadata({ distDir, version });
  const keys = Object.keys(manifest.targets);
  console.log(`• ${path.basename(manifestPath)}: v${manifest.version} (${keys.join(', ') || 'empty'})`);
  if (latestPath) console.log(`• ${path.basename(latestPath)}: EnotDesk-Setup.exe`);
}
