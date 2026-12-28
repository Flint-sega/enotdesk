// Deep-links приглашений:
// - enotdesk://invite#token=<токен приглашения команды>
// - enotdesk://guest?server=<origin>&invite=<9цифр.токен> (Волна 1: помощь по ссылке в приложении)
// Чистый ESM без Electron — используется в main, рендерере и /operator.
import { normalizeServerUrl } from './server-url.mjs';
import { GUEST_INVITE_RE } from './protocol.mjs';

export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function parseInviteLink(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'enotdesk:' || parsed.host !== 'invite') return null;
  const m = /[#&]token=([^&]+)/.exec(parsed.hash);
  const token = m ? m[1] : '';
  // токен сервера — base64url (43 символа); остальное в адрес страницы /invite не пускаем,
  // как у join (ревью безопасности 1.13, 24.10)
  if (!INVITE_TOKEN_RE.test(token)) return null;
  return { token };
}

export function parseGuestDeepLink(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'enotdesk:' || parsed.host !== 'guest') return null;
  if (parsed.username || parsed.password) return null;
  const serverRaw = parsed.searchParams.get('server');
  const invite = parsed.searchParams.get('invite') ?? '';
  if (typeof serverRaw !== 'string' || !serverRaw.trim()) return null;
  if (!GUEST_INVITE_RE.test(invite)) return null;
  const norm = normalizeServerUrl(serverRaw, { allowInsecureHttp: true });
  if (!norm.ok) return null;
  return { server: norm.url, invite };
}

export function buildGuestDeepLink(serverUrl, invite) {
  const norm = normalizeServerUrl(serverUrl, { allowInsecureHttp: true });
  if (!norm.ok || !GUEST_INVITE_RE.test(String(invite ?? ''))) return null;
  const params = new URLSearchParams({ server: norm.url, invite: String(invite) });
  return `enotdesk://guest?${params.toString()}`;
}
