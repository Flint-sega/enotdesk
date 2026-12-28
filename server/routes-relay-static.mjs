// Файловый релей и статические страницы/загрузки сервера (CS-6, ADR 0047).
// Вынесено из server/app.mjs без изменения протокола, лимитов и кодов ответов.

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { sanitizeFileName } from '../client/lib/file-transfer.mjs';
import { err, ok } from './net-utils.mjs';
import { page, downloadsHtml, inviteHtml, operatorPage, isInsecurePage } from './pages.mjs';
import { t, pickLocale } from '../client/lib/i18n.mjs';
import { sha256 } from './crypto.mjs';

// RFC 9110: невалидный/чужой Range игнорируем (null → 200), валидный неудовлетворимый → {unsatisfiable} (416),
// единственный диапазон `bytes=start-end` / `bytes=start-` / `bytes=-suffix` → {start,end} (206).
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start; let end;
  if (m[1] === '') {
    const suffix = parseInt(m[2], 10);
    if (suffix === 0) return { unsatisfiable: true };
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? Number.POSITIVE_INFINITY : parseInt(m[2], 10);
    if (end < start) return null;
    if (end > size - 1) end = size - 1;
  }
  if (size === 0 || start >= size) return { unsatisfiable: true };
  return { start, end };
}

export function streamOut(stream, res) {
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

export function createRelayHandler({ db, cfg, machinesStore, authUser, adminTotpBlocked, ip, bearer }) {
  const relayDir = cfg.relayDir ?? path.join(path.dirname(cfg.dbPath), 'relay');
  fs.mkdirSync(relayDir, { recursive: true });
  let relayInFlightBytes = 0;

  function relayTotalBytes() {
    return db.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM relay_files').get().total;
  }

  async function handleRelayUpload(req, res) {
    const token = bearer(req);
    if (!token) return err(res, 401, 'unauthorized', 'Требуется авторизация');
    let actor = null;
    const u = authUser(req);
    if (u) {
      if (adminTotpBlocked(u)) {
        return err(res, 403, 'totp_setup_required', t('err.totp_setup_required', {}, pickLocale(req.headers['accept-language'])));
      }
      if (['admin', 'operator'].includes(u.role)) actor = u.id;
    }
    if (!actor) {
      const nowIso = new Date().toISOString();
      const hs = db.prepare(
        "SELECT id, machine_id FROM sessions WHERE host_token_hash = ? AND state = 'approved' AND lease_expires_at > ?"
      ).get(sha256(token), nowIso);
      if (!hs) return err(res, 401, 'unauthorized', 'Требуется авторизация');
      if (hs.machine_id) {
        const mach = machinesStore.get(hs.machine_id);
        if (!mach || mach.revoked_at) return err(res, 401, 'unauthorized', 'Требуется авторизация');
      }
      actor = `host:${hs.id}`;
    }
    if (!cfg.limits.relayUpload.take(`ip:${ip(req)}`)) return err(res, 429, 'rate_limited', 'Слишком много загрузок');
    const declaredRaw = req.headers['content-length'];
    if (declaredRaw === undefined) return err(res, 411, 'length_required', 'Требуется Content-Length');
    const declared = Number(declaredRaw);
    if (!Number.isFinite(declared) || declared < 0) return err(res, 400, 'bad_request', 'Некорректный Content-Length');
    if (declared > cfg.relayMax) return err(res, 413, 'too_large', `Файл больше ${Math.round(cfg.relayMax / 1048576)} МБ`);
    const quotaLimit = cfg.relayMax * 10;
    if (relayTotalBytes() + relayInFlightBytes + declared > quotaLimit) {
      return err(res, 507, 'insufficient_storage', 'Хранилище релея переполнено — повторите позже');
    }
    relayInFlightBytes += declared;
    let name;
    try { name = sanitizeFileName(decodeURIComponent(String(req.headers['x-file-name'] ?? 'file'))) || 'file'; }
    catch { name = 'file'; }
    const id = `r-${crypto.randomBytes(12).toString('base64url')}`;
    const dlToken = crypto.randomBytes(24).toString('base64url');
    const filePath = path.join(relayDir, `${id}.bin`);
    try {
      const out = fs.createWriteStream(filePath);
      let total = 0;
      let aborted = false;
      let failed = false;
      let timedOut = false;
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(uploadTimer);
          resolve();
        };
        const uploadTimer = setTimeout(() => {
          timedOut = true;
          req.removeAllListeners('data');
          try { req.destroy(); } catch { /* уже закрыт */ }
          try { out.destroy(); } catch { /* уже уничтожен */ }
          try { fs.unlinkSync(filePath); } catch { /* уже не существует */ }
          finish();
        }, cfg.relayUploadTimeoutMs);
        uploadTimer.unref?.();

        req.on('data', (chunk) => {
          total += chunk.length;
          if (total > cfg.relayMax) {
            aborted = true;
            req.removeAllListeners('data');
            try { out.destroy(); } catch { /* уже уничтожен */ }
            try { req.destroy(); } catch { /* уже закрыт */ }
            try { fs.unlinkSync(filePath); } catch { /* ещё не создан */ }
            finish();
            return;
          }
          if (!out.write(chunk)) {
            req.pause();
            out.once('drain', () => req.resume());
          }
        });
        req.on('end', () => out.end());
        req.on('aborted', () => { failed = true; try { out.destroy(); } catch { /* уже уничтожен */ } finish(); });
        req.on('error', () => { failed = true; try { out.destroy(); } catch { /* уже уничтожен */ } finish(); });
        out.on('error', () => {
          failed = true;
          try { fs.unlinkSync(filePath); } catch { /* уже не существует */ }
          try { out.destroy(); } catch { /* уже уничтожен */ }
          finish();
        });
        out.on('close', () => finish());
      });
      if (timedOut) {
        try { fs.unlinkSync(filePath); } catch { /* уже удалён */ }
        return err(res, 408, 'request_timeout', 'Превышено время загрузки файла');
      }
      if (aborted || failed || total === 0) {
        try { fs.unlinkSync(filePath); } catch { /* уже удалён */ }
        if (failed) return err(res, 507, 'write_failed', 'Не удалось записать файл на диск сервера');
        return err(res, aborted ? 413 : 400, aborted ? 'too_large' : 'bad_request', aborted ? `Файл больше ${Math.round(cfg.relayMax / 1024 / 1024)} МБ` : 'Пустой файл');
      }
      if (relayTotalBytes() + total > quotaLimit) {
        try { fs.unlinkSync(filePath); } catch { /* уже удалён */ }
        return err(res, 507, 'insufficient_storage', 'Хранилище релея переполнено — повторите позже');
      }
      const expiresAt = new Date(cfg.nowMs() + cfg.relayTtlDays * 86_400_000).toISOString();
      db.prepare(`INSERT INTO relay_files (id, name, size, path, token_hash, created_by, created_at, expires_at)
                  VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, name, total, filePath, sha256(dlToken), actor, new Date(cfg.nowMs()).toISOString(), expiresAt);
      const relayBase = String(cfg.publicUrl ?? '').replace(/\/+$/, '');
      return ok(res, 201, { id, name, size: total, token: dlToken, expiresAt, url: `${relayBase}/api/v1/relay/${id}?token=${dlToken}` });
    } finally {
      relayInFlightBytes = Math.max(0, relayInFlightBytes - declared);
    }
  }

  function handleRelayDownload(req, res, id, url) {
    if (!cfg.limits.relayDownload.take(`ip:${ip(req)}`)) return err(res, 429, 'rate_limited', 'Слишком много запросов');
    const row = db.prepare('SELECT * FROM relay_files WHERE id = ?').get(id);
    const dlToken = String(url.searchParams.get('token') ?? '');
    if (!row) return err(res, 404, 'not_found', 'Файл не найден или срок хранения истёк');
    const given = Buffer.from(sha256(dlToken));
    const expected = Buffer.from(row.token_hash);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return err(res, 403, 'bad_token', 'Неверная ссылка');
    }
    if (cfg.relayTtlDays > 0 && row.expires_at <= new Date(cfg.nowMs()).toISOString()) {
      return err(res, 410, 'gone', 'Срок хранения файла истёк');
    }
    if (!fs.existsSync(row.path)) return err(res, 410, 'gone', 'Срок хранения файла истёк');
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': row.size,
      'content-disposition': `attachment; filename="${row.name.replace(/[^\w.-]/g, '_')}"`,
    });
    return streamOut(fs.createReadStream(row.path), res);
  }

  return { handleRelayUpload, handleRelayDownload };
}

export function createStaticHandler({ cfg, brandFiles, operatorAssets, guestHelpOn }) {
  function distAllFiles() {
    const installers = [
      /^EnotDesk(?!.*-payload\.).*\.exe$/,
      /^EnotDesk(?!.*-payload\.).*\.dmg$/,
      /^EnotDesk(?!.*-payload\.).*\.sh$/,
    ];
    const payloads = [
      /^EnotDesk-win-(?:x64|ia32)-payload\.exe$/,
      /^EnotDesk-linux-(?:x64|arm64)-payload\.tar\.gz$/,
    ];
    const dir = cfg.distDir;
    let names;
    try { names = fs.readdirSync(dir); } catch { names = []; }
    const out = [];
    for (const n of names) {
      let role = null;
      if (installers.some((re) => re.test(n))) role = 'installer';
      else if (payloads.some((re) => re.test(n))) role = 'payload';
      else if (n === 'EnotDesk-install-manifest.json') role = 'manifest';
      else if (n === 'latest.yml') role = 'feed';
      if (!role) continue;
      const platform = n.endsWith('.exe')
        ? 'win32'
        : n.endsWith('.sh') || n.includes('-linux-')
          ? 'linux'
          : n.endsWith('.dmg')
            ? 'darwin'
            : 'meta';
      const arch = platform === 'meta'
        ? null
        : /universal|^EnotDesk-Setup\.exe$|^EnotDesk-linux-setup\.sh$/i.test(n)
          ? 'universal'
          : /ia32|i686|x32/i.test(n)
            ? 'ia32'
            : /arm64|aarch64/i.test(n)
              ? 'arm64'
              : 'x64';
      let size = 0;
      let mtimeMs = 0;
      try {
        const st = fs.statSync(path.join(dir, n));
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch { /* исчез файл между readdir и stat */ }
      const etag = crypto.createHash('sha256').update(`${n}:${size}:${Math.floor(mtimeMs)}`).digest('hex').slice(0, 16);
      out.push({ platform, arch, role, name: n, url: `/api/v1/downloads-files/${encodeURIComponent(n)}`, size, mtimeMs, etag });
    }
    return out;
  }

  function distFiles() {
    return distAllFiles().filter((f) => f.role === 'installer');
  }

  function tryHandleStatic(req, res, p, user) {
    if (p === '/' && req.method === 'GET' && !req.url.startsWith('/api')) {
      res.writeHead(302, { Location: '/downloads' });
      res.end();
      return true;
    }
    if (p === '/downloads' && req.method === 'GET' && !req.url.startsWith('/api')) {
      const locale = pickLocale(req.headers['accept-language']);
      const insecure = isInsecurePage(req, cfg.publicUrl);
      page(res, t('server.titleDownloads', {}, locale), downloadsHtml(distFiles(), cfg.version, locale, insecure, guestHelpOn()), locale);
      return true;
    }
    if (p === '/downloads' && req.method === 'GET') {
      ok(res, 200, { items: distFiles() });
      return true;
    }
    let m = p.match(/^\/brand\/([^/]+)$/);
    if (m && req.method === 'GET') {
      let name;
      try { name = decodeURIComponent(m[1]); } catch { name = ''; }
      if (!Object.hasOwn(brandFiles, name)) { err(res, 404, 'not_found', 'Файл не найден'); return true; }
      let data;
      try { data = fs.readFileSync(new URL(`../assets/${name}`, import.meta.url)); }
      catch { err(res, 404, 'not_found', 'Файл не найден'); return true; }
      res.writeHead(200, {
        'Content-Type': brandFiles[name],
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
      return true;
    }
    m = p.match(/^\/downloads-files\/([^/]+)$/);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) {
      let name;
      try { name = decodeURIComponent(m[1]); } catch { name = ''; }
      if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
        err(res, 400, 'bad_request', 'Некорректное имя файла');
        return true;
      }
      const file = distAllFiles().find((f) => f.name === name);
      if (!file) { err(res, 404, 'not_found', 'Файл недоступен'); return true; }
      const fullPath = path.join(cfg.distDir, name);
      const etag = `"${file.etag}"`;
      const contentType = name.endsWith('.json')
        ? 'application/json; charset=utf-8'
        : name.endsWith('.yml')
          ? 'text/yaml; charset=utf-8'
          : 'application/octet-stream';
      const base = {
        'Content-Type': contentType,
        ...(name.endsWith('.sh') ? { 'Content-Disposition': `attachment; filename="${name}"` } : {}),
        'Accept-Ranges': 'bytes',
        'Last-Modified': new Date(file.mtimeMs).toUTCString(),
        'ETag': etag,
        'X-Content-Type-Options': 'nosniff',
      };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return true;
      }
      const range = parseRange(req.headers.range, file.size);
      if (range?.unsatisfiable) {
        res.writeHead(416, { ...base, 'Content-Range': `bytes */${file.size}` });
        res.end();
        return true;
      }
      if (range) {
        res.writeHead(206, {
          ...base,
          'Content-Length': range.end - range.start + 1,
          'Content-Range': `bytes ${range.start}-${range.end}/${file.size}`,
        });
        if (req.method === 'HEAD') { res.end(); return true; }
        streamOut(fs.createReadStream(fullPath, { start: range.start, end: range.end }), res);
        return true;
      }
      res.writeHead(200, { ...base, 'Content-Length': file.size });
      if (req.method === 'HEAD') { res.end(); return true; }
      streamOut(fs.createReadStream(fullPath), res);
      return true;
    }
    if (p === '/invite' && req.method === 'GET' && !req.url.startsWith('/api')) {
      const locale = pickLocale(req.headers['accept-language']);
      const insecure = isInsecurePage(req, cfg.publicUrl);
      page(res, t('server.titleInvite', {}, locale), inviteHtml(cfg.version, locale, insecure), locale);
      return true;
    }
    m = p.match(/^\/(web|client\/lib|client\/renderer|client\/locales)\/([^/]+)$/);
    if (m && req.method === 'GET' && !req.url.startsWith('/api')) {
      const group = operatorAssets[m[1]];
      let name;
      try { name = decodeURIComponent(m[2]); } catch { name = ''; }
      const type = group && Object.hasOwn(group.files, name) ? group.files[name] : null;
      if (typeof type !== 'string') { err(res, 404, 'not_found', 'Файл не найден'); return true; }
      let data;
      try { data = fs.readFileSync(new URL(group.dir + name, import.meta.url)); }
      catch { err(res, 404, 'not_found', 'Файл не найден'); return true; }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      res.end(data);
      return true;
    }
    if (p === '/operator' && req.method === 'GET' && !req.url.startsWith('/api')) {
      const locale = pickLocale(req.headers['accept-language']);
      const cookie = /(?:^|;\s*)enot_op=([^;]+)/.exec(req.headers.cookie ?? '');
      let cookieRole = null;
      if (cookie) { try { cookieRole = decodeURIComponent(cookie[1]); } catch { cookieRole = cookie[1]; } }
      const opRole = user?.role ?? (['admin', 'operator', 'auditor'].includes(cookieRole) ? cookieRole : null);
      const status = opRole === 'admin' || opRole === 'operator' || opRole === 'auditor' ? 200 : 401;
      operatorPage(res, status, locale, t('web.title', {}, locale), cfg.version, guestHelpOn());
      return true;
    }
    return false;
  }

  return { distAllFiles, distFiles, tryHandleStatic };
}
