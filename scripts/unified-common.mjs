// Общие функции единых сборщиков установщиков Windows и Linux (CS-3, ADR 0043/0047).
export const DEFAULT_FALLBACK = 'https://github.com/Flint-sega/enotdesk/releases/latest/download';

export function toFourPartVersion(version) {
  const m = String(version ?? '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}.${m[3]}.0` : '1.0.0.0';
}

export function normalizePrimaryBaseUrl(bakedServerUrl, caller = 'unified-build') {
  const raw = String(bakedServerUrl ?? '').trim();
  if (!raw) return '';
  if (/["'`$\\\s\p{Cc}]/u.test(raw)) {
    throw new Error(`${caller}: недопустимые символы в ENOT_BAKED_SERVER_URL: ${raw}`);
  }
  let parsed;
  try { parsed = new URL(raw); } catch {
    throw new Error(`${caller}: некорректный ENOT_BAKED_SERVER_URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${caller}: неподдерживаемая схема URL: ${parsed.protocol}`);
  }
  const clean = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return clean.endsWith('/api/v1/downloads-files') ? clean : `${clean}/api/v1/downloads-files`;
}

export function normalizeSha256Arg(value, label = 'sha256', caller = 'unified-build') {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return '';
  if (!/^[0-9a-f]{64}$/.test(s)) {
    throw new Error(`${caller}: некорректный ${label} (ожидается 64 hex-символа): ${value}`);
  }
  return s;
}
