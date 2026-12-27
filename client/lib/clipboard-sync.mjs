// Протокол синхронизации текстового буфера обмена поверх DataChannel (ADR 0014).
// Обе стороны явно включают синхронизацию в UI; модуль только валидирует полезную нагрузку.

export const CLIP_MAX = 100 * 1024; // символов

export function parseClipMessage(raw) {
  let msg;
  try { msg = JSON.parse(String(raw)); } catch { return null; }
  if (!msg || msg.type !== 'clip' || typeof msg.text !== 'string') return null;
  if (msg.text.length === 0 || msg.text.length > CLIP_MAX) return null;
  return { text: msg.text };
}

export function clipMessage(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > CLIP_MAX) return null;
  return JSON.stringify({ type: 'clip', text });
}

// Защита от эхо-петли при OS-наблюдении за буфером обмена (ADR 0044):
// текст, записанный нами из входящего clip-канала, не должен уходить обратно
// на следующем тике опроса — включая нормализацию CRLF ↔ LF на Windows.
function normalizeEol(s) {
  return String(s).replace(/\r\n/g, '\n');
}

export function createClipEchoGuard({ maxChars = CLIP_MAX } = {}) {
  let lastSeen = '';
  let lastIncoming = '';
  return {
    seed(text) {
      if (typeof text === 'string' && text.length <= maxChars) {
        lastSeen = normalizeEol(text);
      }
    },
    markIncoming(text) {
      if (typeof text === 'string' && text.length > 0 && text.length <= maxChars) {
        const norm = normalizeEol(text);
        lastIncoming = norm;
        lastSeen = norm;
      }
    },
    shouldEmit(text) {
      if (typeof text !== 'string' || text.length === 0 || text.length > maxChars) return false;
      const norm = normalizeEol(text);
      if (norm === lastSeen || norm === lastIncoming) return false;
      lastSeen = norm;
      lastIncoming = '';
      return true;
    },
    reset() {
      lastSeen = '';
      lastIncoming = '';
    },
  };
}
