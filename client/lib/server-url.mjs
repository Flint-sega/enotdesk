// Нормализация адреса сервера: чистая функция, без побочных эффектов.
// Внешний HTTP запрещён по умолчанию — требуется явный dev override allowInsecureHttp.
// Адрес сервера — схема, хост и порт (origin): REST и сигнальный WS строятся от корня
// (new URL('/signal', …), new URL('/api/v1/relay', …)), а раньше путь, запрос и якорь
// сохранялись только для REST — вставленный адрес страницы («https://сервер/downloads»)
// ломал каждый запрос. Логин с паролем в адресе не поддерживаются (ревью 20.12, R4-02).

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function normalizeServerUrl(raw, { allowInsecureHttp = false } = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, reason: 'empty' };
  const trimmed = raw.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'invalid' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'invalid' };
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname) && !allowInsecureHttp) {
    return { ok: false, reason: 'https-required' };
  }
  return { ok: true, url: parsed.origin };
}
