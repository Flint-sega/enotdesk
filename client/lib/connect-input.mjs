// Умный разбор строки подключения (ADR 0041): один ввод принимает 9-значный ID
// (с пробелами или дефисами), ссылку-приглашение (#guest=…), сырой invite-токен
// или скопированный из чата блок «ID: …\nПароль: …» (ru/en). Чистый ESM без DOM.

import { GUEST_INVITE_RE } from './protocol.mjs';
import { guestInviteTarget } from './operator-window.mjs';
import { parseGuestDeepLink } from './invite-link.mjs';

export function normalizeHostId(raw) {
  if (typeof raw !== 'string') return '';
  const digits = raw.replace(/[\s-]+/g, '').trim();
  return /^\d{9}$/.test(digits) ? digits : '';
}

export function formatHostId(id) {
  const digits = normalizeHostId(String(id ?? ''));
  if (!digits) return String(id ?? '');
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
}

// Санитизация отображаемого имени звонящего в ID-only режиме (до 60 символов, без контролов).
export function sanitizeCallerName(raw) {
  if (typeof raw !== 'string') return '';
  let clean = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 32 && code !== 127) clean += raw[i];
  }
  return clean.trim().slice(0, 60);
}

// Распознаёт:
// - { kind: 'guest-link', invite, target } — ссылка /operator#guest=… или токен <9цифр>.<token>
// - { kind: 'id-password', hostId, password } — блок «ID: … / Пароль: …» (из чата/кнопки копирования)
// - { kind: 'id', hostId } — 9-значный идентификатор (с пробелами/дефисами или без)
// - { kind: 'empty' } / { kind: 'invalid', reason? }
export function parseConnectInput(raw, serverUrl = '') {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { kind: 'empty' };

  // 1. Ссылка-приглашение (https://.../operator#guest=…, enotdesk://guest?… или сырой токен <9цифр>.<43-симв.>)
  if (/^enotdesk:\/\//i.test(text)) {
    const deep = parseGuestDeepLink(text);
    if (deep) {
      const target = guestInviteTarget(`${deep.server}/operator#guest=${deep.invite}`, serverUrl);
      if (target.ok) return { kind: 'guest-link', invite: deep.invite, server: deep.server, target };
      return { kind: 'invalid', reason: target.reason ?? 'invalid' };
    }
    return { kind: 'invalid', reason: 'invalid' };
  }
  if (GUEST_INVITE_RE.test(text) || /^https?:\/\//i.test(text)) {
    const target = guestInviteTarget(text, serverUrl);
    if (target.ok) return { kind: 'guest-link', invite: target.invite, target };
    // Если serverUrl не задан (например, в веб-операторе — сравниваем с origin ниже),
    // попробуем извлечь #guest= из URL напрямую (только https: или loopback, SEC-006)
    if (!serverUrl && /^https?:\/\//i.test(text)) {
      try {
        const u = new URL(text);
        const invite = new URLSearchParams(u.hash.slice(1)).get('guest') ?? '';
        const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
        const secure = u.protocol === 'https:' || (u.protocol === 'http:' && loopback);
        if (secure && GUEST_INVITE_RE.test(invite) && u.pathname === '/operator' && !u.search && !u.username && !u.password) {
          return { kind: 'guest-link', invite, target: { ok: true, kind: 'same', invite, url: text, origin: u.origin } };
        }
      } catch { /* не URL */ }
    }
    return { kind: 'invalid', reason: target.reason ?? 'invalid' };
  }

  // 2. Многострочный или склеенный однострочным <input> блок «ID: 123 456 789\nПароль: AbCd1234» (ru/en)
  const idMatch = /(?:^|[\r\n\s])\s*(?:id|идентификатор)\s*[:=]\s*([\d\s-]{9,15})/i.exec(text);
  const passMatch = /(?:^|[\r\n\s;,|]|(?<=\d))(?:password|pass|пароль)\s*[:=]\s*(\S{4,128})/i.exec(text);
  if (idMatch) {
    const hostId = normalizeHostId(idMatch[1]);
    if (hostId) {
      if (passMatch) return { kind: 'id-password', hostId, password: passMatch[1] };
      return { kind: 'id', hostId };
    }
  }
  // Также 2 строки без меток: «123 456 789\nAbCd1234»
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 2) {
    const hostId = normalizeHostId(lines[0]);
    if (hostId && /^\S{6,128}$/.test(lines[1])) {
      return { kind: 'id-password', hostId, password: lines[1] };
    }
  }

  // 3. Просто 9-значный ID (123456789 / 123 456 789 / 123-456-789)
  const hostId = normalizeHostId(text);
  if (hostId) return { kind: 'id', hostId };

  return { kind: 'invalid', reason: 'invalid' };
}
