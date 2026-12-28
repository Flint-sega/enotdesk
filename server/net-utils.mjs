// Общие сетевые утилиты безопасности для server и hub (CS-1, ADR 0047):
// единый RateLimiter с вытеснением и единая проверка доверенных прокси (IPv4/IPv6/CIDR),
// чтобы не допускать рассинхрона между server/app.mjs и hub/app.mjs.

export class RateLimiter {
  #hits = new Map();
  #now;
  #maxKeys;
  constructor(limit, windowMs, { now = Date.now, maxKeys = 5000 } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.#now = now;
    this.#maxKeys = maxKeys;
  }
  take(key) {
    const now = this.#now();
    // публичный интернет: чужие IP не должны расти в памяти бесконечно
    if (this.#hits.size >= this.#maxKeys) {
      for (const [k, h] of this.#hits) if (now > h.reset) this.#hits.delete(k);
    }
    // после чистки всё ещё полно живых ключей (флуд в одном окне): вытесняем
    // старейший по reset, иначе карта растёт без предела
    if (this.#hits.size >= this.#maxKeys) {
      let oldest = null;
      for (const [k, h] of this.#hits) if (!oldest || h.reset < oldest.h.reset) oldest = { k, h };
      if (oldest) this.#hits.delete(oldest.k);
    }
    let h = this.#hits.get(key);
    if (!h || now > h.reset) { h = { count: 0, reset: now + this.windowMs }; this.#hits.set(key, h); }
    h.count += 1;
    return h.count <= this.limit;
  }

  // Порог исчерпан (без инкремента): для брутфорс-защиты логина, где
  // лимит бьют только неудачные попытки, а проверять надо каждую.
  exceeded(key) {
    const h = this.#hits.get(key);
    if (!h) return false;
    const now = this.#now();
    if (now > h.reset) return false;
    return h.count >= this.limit;
  }
}

// ---- Доверенные прокси (ENOT_TRUSTED_PROXY): IP или IPv4-CIDR через запятую ----
// Пусто — никому не доверяем, ip() всегда адрес сокета (заголовок X-Forwarded-For
// подделываем любым клиентом). IPv6 поддержан точными адресами; IPv6-CIDR честно
// не поддержан — за типичным nginx/caddy на той же машине стоят ::1 и 127.0.0.1.

export function parseTrustedProxyList(value) {
  return String(value ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function v4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

// '::ffff:1.2.3.4' (двойной стек) и чистый '1.2.3.4' → '1.2.3.4' (с валидацией октетов 0..255)
export function ipv4Of(addr) {
  const s = String(addr ?? '').trim().toLowerCase();
  const m = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (!m) return null;
  return v4ToInt(m[1]) != null ? m[1] : null;
}

export function addrTrusted(addr, entry) {
  const slash = entry.indexOf('/');
  if (slash === -1) return (ipv4Of(addr) ?? String(addr ?? '').trim()).toLowerCase() === (ipv4Of(entry) ?? entry).toLowerCase();
  const base = ipv4Of(entry.slice(0, slash));
  if (!base) return false; // IPv6-CIDR не поддержан
  const lenStr = entry.slice(slash + 1);
  if (!/^\d{1,2}$/.test(lenStr)) return false;
  const addrV4 = ipv4Of(addr);
  const len = Number(lenStr);
  const ai = addrV4 ? v4ToInt(addrV4) : null;
  const bi = v4ToInt(base);
  if (ai == null || bi == null || !Number.isInteger(len) || len < 0 || len > 32) return false;
  if (len === 0) return true;
  const mask = (0xFFFFFFFF << (32 - len)) >>> 0;
  return (ai & mask) === (bi & mask);
}

// ---- Общие HTTP-утилиты для server и hub (CS-6, ADR 0047) ----

export function createIpResolver(trustedProxy, fallback = 'unknown') {
  const list = parseTrustedProxyList(trustedProxy);
  const isTrusted = (addr) => list.some((entry) => addrTrusted(String(addr), entry));
  return function ip(req) {
    const remote = req.socket.remoteAddress || fallback;
    if (!list.length || !isTrusted(remote)) return remote;
    // Правоход по X-Forwarded-For с пропуском доверенных прокси: последний
    // незнакомый hop — единственный, за который отвечает цепочка прокси.
    const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!isTrusted(hops[i])) return hops[i];
    }
    return remote;
  };
}

export function err(res, status, code, message) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { code, message } }));
}

export function ok(res, status, body) {
  // no-store: API-ответы (токены, сессии) не должны оседать в кешах
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// readRaw: строка | null (тело > maxBytes — 413 с discard-режимом и FIN после
// ответа, без RST на Windows и со страховкой destroy через 10 с от slow-body).
export function readRaw(req, res, maxBytes) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.removeAllListeners('data');
        req.resume();
        res.setHeader('Connection', 'close');
        const kill = setTimeout(() => req.destroy(), 10000);
        kill.unref();
        let closed = false;
        const closeAfterResponse = () => {
          if (closed) return;
          closed = true;
          clearTimeout(kill);
          const s = req.socket;
          if (s && !s.destroyed) s.end();
        };
        res.on('finish', closeAfterResponse);
        res.on('close', closeAfterResponse);
        finish(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => finish(null));
  });
}

// JSON-тело: parsed | undefined (не-JSON → 400 у вызывателя) | null (413)
export async function readJson(req, res, maxBytes) {
  const raw = await readRaw(req, res, maxBytes);
  if (raw === null) return null;
  try { return JSON.parse(raw); } catch { return undefined; }
}
