import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { encryptSecret, decryptSecret, secretKeyBytes } from './totp.mjs';

// Webhooks (D1): доставка событий сеансов на внешний URL self-hostера.
// Тело POST — {event, payload, ts}; подпись X-Enot-Signature: hex(HMAC-SHA256(secret, body)).
// Доставка асинхронная: emit возвращает промис, который вызывающий код сеансов
// не ждёт, — сбой доставки никогда не блокирует сеанс. Ретраи 3× (1с/10с/60с),
// потом событие бросается.
// Секрет шифруется AES-256-GCM от ENOT_SECRET_KEY (хелперы totp.mjs, формат
// 'v1:base64(iv|tag|ct)'); старые plaintext-значения читаются как есть. Секрет
// не покидает модуль: наружное состояние маскирует его, в логи он не пишется.
// Без ключа настройка честно отказывает (bad_key) — подписывать нечем хранить.

// события, на которые можно подписаться (единый allowlist)
export const WEBHOOK_EVENTS = ['session.started', 'session.ended', 'machine.claim.denied'];

const RETRY_DELAYS_MS = [1000, 10_000, 60_000];
const URL_MAX = 2048;
const SECRET_MAX = 256;
const DELIVERY_TIMEOUT_MS = 10_000;
const MASK = '********';
const KEY_HINT = 'Задайте ENOT_SECRET_KEY (например, в .env сервера) — им шифруется секрет webhooks';

function normalizeHost(raw) {
  let h = String(raw ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h.replace(/\.+$/, '');
}

function parseAllowHosts(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return new Set(list.map(normalizeHost).filter(Boolean));
}

function isBlockedIpv4Bytes(a, b, c) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function parseIpv6Groups(ip) {
  const raw = ip.toLowerCase();
  if (raw.includes('%')) return null; // scoped link-local zone id
  let work = raw;
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4 = work.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const all = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (all.length !== 8) return null;
  const groups = all.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.some((n) => Number.isNaN(n)) ? null : groups;
}

// Запрещаем адреса внутренней сети, loopback, link-local/IMDS, ULA и multicast
// (Волна 0B-12: защита от SSRF на внутренние сервисы и метаданные облака).
export function isBlockedIp(addr) {
  const host = normalizeHost(addr);
  if (!host) return true;
  if (host.includes('%')) return true;
  const kind = net.isIP(host);
  if (kind === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return isBlockedIpv4Bytes(parts[0], parts[1], parts[2]);
  }
  if (kind === 6) {
    const g = parseIpv6Groups(host);
    if (!g) return true;
    const allZero5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: и ::1
    if (allZero5 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped ::ffff:a.b.c.d, SIIT ::ffff:0:a.b.c.d и устаревший IPv4-compatible ::a.b.c.d
    if (allZero5 && (g[5] === 0xffff || g[5] === 0)) {
      return isBlockedIpv4Bytes(g[6] >> 8, g[6] & 0xff, g[7] >> 8);
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isBlockedIpv4Bytes(g[6] >> 8, g[6] & 0xff, g[7] >> 8);
    }
    // NAT64 well-known 64:ff9b::/96 и local-use RFC 8215 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1) return true;
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedIpv4Bytes(g[6] >> 8, g[6] & 0xff, g[7] >> 8);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true; // P2-1: fail closed на не-IP строках
}

function isBlockedHostnameLiteral(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (net.isIP(host)) return isBlockedIp(host);
  return false;
}

// P1-3: закрепляем проверенный IP прямо в сокет (custom lookup), чтобы исключить
// DNS rebinding TOCTOU между hostAllowedAsync и вторым резолвом внутри fetch().
function postPinned(parsed, pinned, headers, body, timeoutMs) {
  return new Promise((resolve) => {
    const mod = parsed.protocol === 'https:' ? https : http;
    const isHttps = parsed.protocol === 'https:';
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': Buffer.byteLength(body, 'utf8'),
      },
      ...(isHttps ? { servername: parsed.hostname } : {}),
      signal: AbortSignal.timeout(timeoutMs),
      lookup: (_hostname, options, cb) => {
        if (options && options.all) {
          cb(null, [{ address: pinned.address, family: pinned.family }]);
        } else {
          cb(null, pinned.address, pinned.family);
        }
      },
    }, (res) => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      res.resume();
      res.once('end', () => done(ok));
      res.once('close', () => done(ok));
      res.once('error', () => done(false));
    });
    req.on('error', () => done(false));
    req.end(body, 'utf8');
  });
}

export function createWebhooks(db, {
  fetchImpl = null,
  lookupImpl = (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
  allowHosts = process.env.ENOT_WEBHOOK_ALLOW_HOSTS ?? '',
  nowMs = Date.now,
  retryDelays = RETRY_DELAYS_MS,
  timeoutMs = DELIVERY_TIMEOUT_MS,
  log = (message) => console.error(message),
  secretKey = '',
} = {}) {
  const keyBytes = secretKeyBytes(secretKey); // null — ключ не задан
  const allowedSet = parseAllowHosts(allowHosts);

  const row = () => db.prepare('SELECT url, secret, events FROM webhook_settings WHERE id = 1').get() || null;

  function eventsOf(raw) {
    try {
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }

  // Секрет из БД: v1-шифтекст расшифровывается ключом, legacy-plaintext читается
  // как есть. null — расшифровать нечем (чужой/отсутствующий ключ, порча).
  const storedSecret = (stored) => decryptSecret(keyBytes, stored);

  function sign(body, secret) {
    return crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  }

  function hostAllowedSync(parsed) {
    const host = normalizeHost(parsed.hostname);
    if (!host) return false;
    if (allowedSet.has(host)) return true;
    return !isBlockedHostnameLiteral(host);
  }

  async function resolveAllowedTarget(urlStr) {
    let parsed;
    try { parsed = new URL(urlStr); } catch { return { ok: false }; }
    if (!['http:', 'https:'].includes(parsed.protocol)) return { ok: false };
    if (parsed.username || parsed.password) return { ok: false };
    const host = normalizeHost(parsed.hostname);
    if (!host) return { ok: false };
    const explicitlyAllowed = allowedSet.has(host);
    if (!explicitlyAllowed && isBlockedHostnameLiteral(host)) return { ok: false };
    const literalKind = net.isIP(host);
    if (literalKind) {
      if (!explicitlyAllowed && isBlockedIp(host)) return { ok: false };
      return { ok: true, parsed, pinned: { address: host, family: literalKind } };
    }
    try {
      const addrs = await lookupImpl(host);
      if (!Array.isArray(addrs) || addrs.length === 0) return { ok: false };
      let first = null;
      for (const item of addrs) {
        const ipAddr = typeof item === 'string' ? item : item?.address;
        const fam = net.isIP(ipAddr || '');
        if (!ipAddr || !fam) return { ok: false };
        if (!explicitlyAllowed && isBlockedIp(ipAddr)) return { ok: false };
        if (!first) first = { address: ipAddr, family: fam };
      }
      return first ? { ok: true, parsed, pinned: first } : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async function hostAllowedAsync(urlStr) {
    return (await resolveAllowedTarget(urlStr)).ok;
  }

  // unref: зависшие ретраи не держат процесс при завершении сервера
  const sleep = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });

  async function attempt(url, secret, body) {
    try {
      const target = await resolveAllowedTarget(url);
      if (!target.ok) return false;
      const headers = { 'Content-Type': 'application/json', 'X-Enot-Signature': sign(body, secret) };
      if (typeof fetchImpl === 'function') {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res?.body?.cancel?.().catch(() => {});
        return !!res?.ok; // не-2xx — тоже сбой доставки
      }
      return await postPinned(target.parsed, target.pinned, headers, body, timeoutMs);
    } catch { return false; } // сетевой сбой / редирект / таймаут — ретрай, наружу не бросается
  }

  async function deliver(url, secret, body, event) {
    for (let i = 0; i <= retryDelays.length; i++) {
      if (i > 0) await sleep(retryDelays[i - 1]);
      if (await attempt(url, secret, body)) return true;
    }
    // в журнал идут только имя события и счёт попыток — ни URL, ни секрета, ни тела
    log(`webhook: событие «${event}» не доставлено после ${retryDelays.length + 1} попыток`);
    return false;
  }

  // Доставить событие. Возвращает промис (true — доставлено), который вызывающий
  // код вправе не ждать: сеансы от результата доставки не зависят.
  function emit(event, payload) {
    const r = row();
    if (!r || !r.url || !r.secret) return Promise.resolve(false);
    const secret = storedSecret(r.secret);
    if (secret == null) {
      // чужой или отсутствующий ключ: подписать нечем — честный отказ без POST
      log(`webhook: событие «${event}» не отправлено — секрет не расшифрован, проверьте ENOT_SECRET_KEY`);
      return Promise.resolve(false);
    }
    const events = eventsOf(r.events);
    if (events.length > 0 && !events.includes(event)) return Promise.resolve(false);
    const body = JSON.stringify({ event, payload, ts: new Date(nowMs()).toISOString() });
    return deliver(r.url, secret, body, event);
  }

  // Настроить доставку: url === '' — выключить. events — список WEBHOOK_EVENTS
  // или null/[] (все события). Ошибки возвращаются кодом, не исключением.
  function configure(url, secret, events = null) {
    const u = String(url ?? '').trim();
    const s = String(secret ?? '');
    if (u === '') {
      db.prepare('DELETE FROM webhook_settings WHERE id = 1').run();
      return { ok: true, configured: false, url: '', events: [] };
    }
    if (u.length > URL_MAX) return { ok: false, error: 'url_too_long' };
    let parsed;
    try { parsed = new URL(u); } catch { return { ok: false, error: 'bad_url' }; }
    if (!['http:', 'https:'].includes(parsed.protocol)) return { ok: false, error: 'bad_url' };
    if (parsed.username || parsed.password) return { ok: false, error: 'bad_url' };
    if (!hostAllowedSync(parsed)) return { ok: false, error: 'blocked_host' };
    if (!keyBytes) {
      log(`webhook: настройка отклонена — ${KEY_HINT}`);
      return { ok: false, error: 'bad_key', hint: KEY_HINT };
    }
    if (!s) return { ok: false, error: 'secret_required' };
    if (s.length > SECRET_MAX) return { ok: false, error: 'secret_too_long' };
    const list = Array.isArray(events)
      ? [...new Set(events.filter((e) => WEBHOOK_EVENTS.includes(e)))]
      : [];
    // в БД — только шифротекст; plaintext живёт секунду в памяти вызова
    db.prepare(`
      INSERT INTO webhook_settings (id, url, secret, events) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET url = excluded.url, secret = excluded.secret, events = excluded.events
    `).run(u, encryptSecret(keyBytes, s), JSON.stringify(list));
    return { ok: true, configured: true, url: u, events: list };
  }

  // Наружное состояние: секрет маскируется, настоящие данные не покидают модуль.
  function get() {
    const r = row();
    if (!r || !r.url) return { configured: false, url: '', events: [], secret: '' };
    return { configured: true, url: r.url, events: eventsOf(r.events), secret: r.secret ? MASK : '' };
  }

  return { emit, configure, get, verifyUrl: hostAllowedAsync };
}
