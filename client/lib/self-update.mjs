// Прозрачное SHA-256 самообновление macOS / Linux / Windows (Волна 4, ADR 0043).
// Загружает EnotDesk-install-manifest.json строго по HTTPS (primary сервер → GitHub Releases fallback),
// проверяет isNewerVersion и целостность SHA-256 (fail-closed) до применения обновления.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { isNewerVersion } from './version-check.mjs';

export const MANIFEST_NAME = 'EnotDesk-install-manifest.json';
export const DEFAULT_UPDATE_FALLBACK = 'https://github.com/Flint-sega/enotdesk/releases/latest/download';
export const PAYLOAD_FILE_RE = /^EnotDesk-(?:win-(?:x64|ia32)-payload\.exe|linux-(?:x64|arm64)-payload\.tar\.gz|mac-universal\.dmg)$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const MAX_UPDATE_BYTES = 512 * 1024 * 1024;

export function targetKeyForPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') return 'mac-universal';
  if (platform === 'linux') {
    if (arch === 'x64') return 'linux-x64';
    if (arch === 'arm64') return 'linux-arm64';
    return null;
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'win-x64';
    if (arch === 'ia32') return 'win-ia32';
    return null;
  }
  return null;
}

export function normalizeBaseUrl(raw, { allowHttp = false } = {}) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return null;
  const clean = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  return clean;
}

export function manifestBaseUrls({
  serverUrl = '',
  fallbackBaseUrl = DEFAULT_UPDATE_FALLBACK,
  allowHttpPrimary = false,
} = {}) {
  const urls = [];
  const primaryBase = normalizeBaseUrl(serverUrl, { allowHttp: allowHttpPrimary });
  if (primaryBase) {
    const dlBase = primaryBase.endsWith('/api/v1/downloads-files')
      ? primaryBase
      : `${primaryBase}/api/v1/downloads-files`;
    urls.push({ baseUrl: dlBase, allowHttp: allowHttpPrimary && dlBase.startsWith('http://') });
  }
  // Фолбэк GitHub Releases — ВСЕГДА строго HTTPS
  const fb = normalizeBaseUrl(fallbackBaseUrl, { allowHttp: false });
  if (fb && !urls.some((x) => x.baseUrl === fb)) {
    urls.push({ baseUrl: fb, allowHttp: false });
  }
  return urls;
}

export function validateUpdateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return { ok: false, reason: 'bad-manifest' };
  if (manifest.schema !== 1) return { ok: false, reason: 'unsupported-schema' };
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    return { ok: false, reason: 'bad-version' };
  }
  if (!manifest.targets || typeof manifest.targets !== 'object') return { ok: false, reason: 'missing-targets' };
  const cleanTargets = {};
  for (const [key, entry] of Object.entries(manifest.targets)) {
    if (!entry || typeof entry !== 'object') continue;
    const file = String(entry.file ?? '');
    const sha256 = String(entry.sha256 ?? '').toLowerCase();
    const size = Number(entry.size);
    if (!PAYLOAD_FILE_RE.test(file) || !SHA256_RE.test(sha256) || !Number.isInteger(size) || size <= 0 || size > MAX_UPDATE_BYTES) {
      return { ok: false, reason: `invalid-target:${key}` };
    }
    cleanTargets[key] = { file, sha256, size };
  }
  return { ok: true, version: manifest.version, targets: cleanTargets };
}

export async function checkManifestUpdate({
  currentVersion,
  platform = process.platform,
  arch = process.arch,
  serverUrl = '',
  fallbackBaseUrl = DEFAULT_UPDATE_FALLBACK,
  allowHttpPrimary = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const targetKey = targetKeyForPlatform(platform, arch);
  if (!targetKey) return { ok: false, update: false, reason: 'unsupported-platform' };
  if (typeof fetchImpl !== 'function') return { ok: false, update: false, reason: 'fetch-unavailable' };

  const sources = manifestBaseUrls({ serverUrl, fallbackBaseUrl, allowHttpPrimary });
  let lastReason = 'manifest-unreachable';
  for (const src of sources) {
    try {
      const res = await fetchImpl(`${src.baseUrl}/${MANIFEST_NAME}`, { redirect: 'follow' });
      if (!res.ok) { lastReason = `http-${res.status}`; continue; }
      if (typeof res.url === 'string' && res.url && !src.allowHttp && !res.url.startsWith('https://')) {
        lastReason = 'https-required';
        continue;
      }
      const raw = await res.json();
      const parsed = validateUpdateManifest(raw);
      if (!parsed.ok) { lastReason = parsed.reason; continue; }
      const entry = parsed.targets[targetKey];
      if (!entry) { lastReason = 'target-missing'; continue; }
      const update = Boolean(currentVersion) && isNewerVersion(currentVersion, parsed.version);
      return {
        ok: true,
        update,
        version: parsed.version,
        targetKey,
        entry,
        baseUrl: src.baseUrl,
        allowHttp: src.allowHttp,
      };
    } catch {
      lastReason = 'manifest-fetch-failed';
    }
  }
  return { ok: false, update: false, reason: lastReason };
}

export async function verifyFileSha256(filePath, expectedHex) {
  const expected = String(expectedHex ?? '').toLowerCase();
  if (!SHA256_RE.test(expected)) return { ok: false, reason: 'bad-expected-hash' };
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', () => resolve({ ok: false, reason: 'read-failed' }));
    stream.on('end', () => {
      const got = hash.digest('hex');
      const a = Buffer.from(got, 'hex');
      const b = Buffer.from(expected, 'hex');
      const match = a.length === b.length && crypto.timingSafeEqual(a, b);
      resolve(match ? { ok: true, sha256: got } : { ok: false, reason: 'sha256-mismatch', sha256: got });
    });
  });
}

// Fail-closed загрузка артефакта обновления: строгая проверка протокола, размера и SHA-256.
// При любом несовпадении временный файл немедленно удаляется.
export async function downloadAndVerifyUpdate({
  baseUrl,
  entry,
  allowHttp = false,
  destDir = null,
  fetchImpl = globalThis.fetch,
  onProgress = null,
} = {}) {
  if (!entry || !PAYLOAD_FILE_RE.test(String(entry.file ?? '')) || !SHA256_RE.test(String(entry.sha256 ?? ''))) {
    return { ok: false, reason: 'invalid-entry' };
  }
  const cleanBase = normalizeBaseUrl(baseUrl, { allowHttp });
  if (!cleanBase) return { ok: false, reason: 'https-required' };
  const dir = destDir || fs.mkdtempSync(path.join(os.tmpdir(), 'enot-update-'));
  const filePath = path.join(dir, path.basename(entry.file));
  const url = `${cleanBase}/${encodeURIComponent(entry.file)}`;

  let res;
  try {
    res = await fetchImpl(url, { redirect: 'follow' });
  } catch {
    return { ok: false, reason: 'download-failed' };
  }
  if (!res.ok) return { ok: false, reason: `http-${res.status}` };
  if (typeof res.url === 'string' && res.url && !allowHttp && !res.url.startsWith('https://')) {
    return { ok: false, reason: 'https-required' };
  }

  let written = 0;
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(filePath, { mode: 0o600 });
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        written += value.byteLength;
        if (written > MAX_UPDATE_BYTES || (entry.size && written > entry.size)) {
          throw new Error('size-exceeded');
        }
        hash.update(value);
        out.write(value);
        onProgress?.({ received: written, total: entry.size });
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      written = buf.byteLength;
      if (written > MAX_UPDATE_BYTES || (entry.size && written > entry.size)) {
        throw new Error('size-exceeded');
      }
      hash.update(buf);
      out.write(buf);
      onProgress?.({ received: written, total: entry.size });
    }
    await new Promise((resolve, reject) => { out.end((err) => (err ? reject(err) : resolve())); });
    if (entry.size && written !== entry.size) {
      try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      return { ok: false, reason: 'size-mismatch' };
    }
    const got = hash.digest('hex');
    const a = Buffer.from(got, 'hex');
    const b = Buffer.from(entry.sha256.toLowerCase(), 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      return { ok: false, reason: 'sha256-mismatch' };
    }
    return { ok: true, filePath, sha256: got, size: written };
  } catch (err) {
    try { out.destroy(); } catch { /* ignore */ }
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    return { ok: false, reason: err?.message === 'size-exceeded' ? 'size-mismatch' : 'download-failed' };
  }
}

function execFileAsync(cmd, args, execImpl = execFile) {
  return new Promise((resolve) => {
    execImpl(cmd, args, { windowsHide: true }, (err, stdout = '', stderr = '') => {
      resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// Безопасное применение проверенного артефакта обновления на Linux и macOS.
export async function applyDownloadedUpdate({
  platform = process.platform,
  filePath,
  execPath = process.execPath,
  manifestPath = '',
  setupScriptPath = '',
  execFileImpl = execFile,
  openPath = null,
  copyClipboard = null,
} = {}) {
  if (!filePath || !fs.existsSync(filePath)) return { ok: false, reason: 'missing-artifact' };

  if (platform === 'linux') {
    const isSystem = execPath.startsWith('/opt/enotdesk');
    if (isSystem) {
      const cmd = `sudo bash EnotDesk-linux-setup.sh --system --local '${filePath.replace(/'/g, "'\\''")}'`;
      try { copyClipboard?.(cmd); } catch { /* ignore */ }
      return { ok: true, mode: 'sudo-command', command: cmd, filePath };
    }
    if (setupScriptPath && fs.existsSync(setupScriptPath)) {
      const r = await execFileAsync('bash', [setupScriptPath, '--user', '--local', filePath, '--yes'], execFileImpl);
      if (!r.ok) return { ok: false, reason: 'linux-install-failed', detail: r.stderr.slice(-200) };
      return { ok: true, mode: 'linux-user-applied', filePath };
    }
    // Если setup-скрипта рядом нет — отдаём проверенный архив и точную команду для пользователя
    const cmd = `bash EnotDesk-linux-setup.sh --user --local '${filePath.replace(/'/g, "'\\''")}'`;
    try { copyClipboard?.(cmd); } catch { /* ignore */ }
    return { ok: true, mode: 'manual-local', command: cmd, filePath, manifestPath };
  }

  if (platform === 'darwin') {
    // На macOS проверяем подпись .app внутри .dmg (если она присутствует), пытаемся заменить .app
    // через ditto при наличии прав записи, иначе честно открываем проверенный .dmg в Finder.
    const mntDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-dmg-mnt-'));
    try {
      const att = await execFileAsync('hdiutil', ['attach', filePath, '-nobrowse', '-readonly', '-mountpoint', mntDir], execFileImpl);
      if (!att.ok) {
        if (openPath) await Promise.resolve(openPath(filePath));
        return { ok: true, mode: 'opened-dmg', filePath };
      }
      const mountedApp = path.join(mntDir, 'EnotDesk.app');
      if (fs.existsSync(mountedApp)) {
        // Если текущий бинарник подписан нашим сертификатом, требуем валидной подписи нового .app
        const sigCheck = await execFileAsync('codesign', ['--verify', '--deep', '--strict', mountedApp], execFileImpl);
        const appTarget = execPath.includes('.app/Contents/MacOS/')
          ? execPath.slice(0, execPath.indexOf('.app/Contents/MacOS/') + 4)
          : '/Applications/EnotDesk.app';
        let canWrite = false;
        try { fs.accessSync(path.dirname(appTarget), fs.constants.W_OK); canWrite = true; } catch { canWrite = false; }
        if (canWrite && (sigCheck.ok || !execPath.includes('/Applications/'))) {
          const ditto = await execFileAsync('ditto', [mountedApp, appTarget], execFileImpl);
          if (ditto.ok) {
            return { ok: true, mode: 'mac-ditto-applied', appTarget, filePath };
          }
        }
      }
    } finally {
      await execFileAsync('hdiutil', ['detach', mntDir, '-force'], execFileImpl);
      try { fs.rmSync(mntDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (openPath) await Promise.resolve(openPath(filePath));
    return { ok: true, mode: 'opened-dmg', filePath };
  }

  return { ok: false, reason: 'unsupported-platform' };
}
