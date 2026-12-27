#!/usr/bin/env node
// Подготовка платформенных бинарников @koromix/koffi-* для мультиархитектурных
// сборок (ADR 0043). npm ci ставит optionalDependency только под архитектуру
// хоста сборки, поэтому для macOS universal (arm64+x64) и Windows dual-arch
// (x64+ia32) недостающий пакет докачивается по точному URL и SHA-512 из
// package-lock.json (или из локального кэша ENOT_KOFFI_CACHE) без shell: true.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// P0-1: koffi 3.3.3 кладёт нативный модуль в подкаталог триплета (<os>_<arch>/koffi.node).
export const KOFFI_TRIPLETS = Object.freeze({
  '@koromix/koffi-darwin-arm64': 'darwin_arm64',
  '@koromix/koffi-darwin-x64': 'darwin_x64',
  '@koromix/koffi-win32-x64': 'win32_x64',
  '@koromix/koffi-win32-ia32': 'win32_ia32',
  '@koromix/koffi-linux-x64': 'linux_x64',
  '@koromix/koffi-linux-arm64': 'linux_arm64',
});

export const ARCH_GROUPS = Object.freeze({
  'mac-universal': ['@koromix/koffi-darwin-arm64', '@koromix/koffi-darwin-x64'],
  'win-dual': ['@koromix/koffi-win32-x64', '@koromix/koffi-win32-ia32'],
  'win-x64': ['@koromix/koffi-win32-x64'],
  'win-ia32': ['@koromix/koffi-win32-ia32'],
  'linux-x64': ['@koromix/koffi-linux-x64'],
  'linux-arm64': ['@koromix/koffi-linux-arm64'],
});

export function koffiVersion(rootDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const ver = String(pkg.dependencies?.koffi ?? '').replace(/^[^\d]*/, '');
  if (!/^\d+\.\d+\.\d+$/.test(ver)) throw new Error(`prepare-arch-deps: не удалось определить точную версию koffi (${pkg.dependencies?.koffi})`);
  return ver;
}

export function expectedKoffiBinary(rootDir, pkgName) {
  const triplet = KOFFI_TRIPLETS[pkgName];
  if (!triplet) throw new Error(`prepare-arch-deps: неизвестный пакет koffi «${pkgName}»`);
  return path.join(rootDir, 'node_modules', ...pkgName.split('/'), triplet, 'koffi.node');
}

function tarBin() {
  // P1-3: под Git Bash на Windows GNU tar в PATH трактует «C:\...» как удалённый хост;
  // системный bsdtar в System32\tar.exe работает с Windows-путями нативно.
  if (process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

function unpackTarball(tgzPath, targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  execFileSync(tarBin(), ['-xzf', tgzPath, '-C', targetDir, '--strip-components=1'], { stdio: 'inherit' });
}

function lockfilePackageSpec(rootDir, pkgName, ver) {
  const lockPath = path.join(rootDir, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const entry = lock.packages?.[`node_modules/${pkgName}`];
    if (entry?.resolved) {
      return { url: entry.resolved, integrity: entry.integrity || null };
    }
  }
  const short = pkgName.split('/')[1];
  return {
    url: `https://registry.npmjs.org/${pkgName}/-/${short}-${ver}.tgz`,
    integrity: null,
  };
}

function verifyIntegrity(buf, integrity) {
  if (!integrity) return;
  const m = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(String(integrity).trim());
  if (!m) throw new Error(`prepare-arch-deps: неподдерживаемый формат integrity: ${integrity}`);
  const actual = crypto.createHash(m[1]).update(buf).digest('base64');
  if (actual !== m[2]) {
    throw new Error(`prepare-arch-deps: несовпадение ${m[1]} integrity (${actual} != ${m[2]})`);
  }
}

export async function ensureKoffiPackages(group, {
  rootDir = path.resolve(import.meta.dirname, '..'),
  cacheDir = process.env.ENOT_KOFFI_CACHE || '',
  fetchTarball = null,
} = {}) {
  const pkgs = ARCH_GROUPS[group];
  if (!pkgs) throw new Error(`prepare-arch-deps: неизвестная группа «${group}» (${Object.keys(ARCH_GROUPS).join(', ')})`);
  const ver = koffiVersion(rootDir);
  const installed = [];
  for (const pkgName of pkgs) {
    const binPath = expectedKoffiBinary(rootDir, pkgName);
    if (fs.existsSync(binPath)) {
      installed.push({ pkg: pkgName, status: 'present', path: binPath });
      continue;
    }
    const targetDir = path.join(rootDir, 'node_modules', ...pkgName.split('/'));
    const safeFile = `${pkgName.replace(/^@/, '').replace(/\//g, '-')}-${ver}.tgz`;
    const cachedTgz = cacheDir ? path.join(cacheDir, safeFile) : '';
    const spec = lockfilePackageSpec(rootDir, pkgName, ver);

    if (cachedTgz && fs.existsSync(cachedTgz)) {
      verifyIntegrity(fs.readFileSync(cachedTgz), spec.integrity);
      unpackTarball(cachedTgz, targetDir);
    } else if (fetchTarball) {
      const tgz = await fetchTarball(pkgName, ver);
      unpackTarball(tgz, targetDir);
    } else {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-koffi-'));
      try {
        const res = await fetch(spec.url, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
        if (!res.ok) throw new Error(`prepare-arch-deps: HTTP ${res.status} при загрузке ${spec.url}`);
        const buf = Buffer.from(await res.arrayBuffer());
        verifyIntegrity(buf, spec.integrity);
        const tgz = path.join(tmp, safeFile);
        fs.writeFileSync(tgz, buf);
        if (cacheDir) {
          fs.mkdirSync(cacheDir, { recursive: true });
          fs.copyFileSync(tgz, path.join(cacheDir, safeFile));
        }
        unpackTarball(tgz, targetDir);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    if (!fs.existsSync(binPath)) {
      throw new Error(`prepare-arch-deps: после установки ${pkgName}@${ver} не найден ${binPath}`);
    }
    installed.push({ pkg: pkgName, status: 'fetched', path: binPath });
  }
  return installed;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const group = process.argv[2];
  if (!group) {
    console.error(`Usage: node scripts/prepare-arch-deps.mjs <${Object.keys(ARCH_GROUPS).join('|')}>`);
    process.exit(2);
  }
  const res = await ensureKoffiPackages(group);
  for (const r of res) console.log(`  • koffi: ${r.pkg} (${r.status})`);
}
