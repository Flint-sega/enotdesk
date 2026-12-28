// Протокол и состояние интерактивной указки / рисования поверх экрана (ADR 0044).
// Общий чистый ESM-модуль без Node-импортов: используется в /operator, главном
// процессе хоста, рендерере и прозрачном click-through окне оверлея.

export const ANNOTATE_COLORS = Object.freeze({
  emerald: '#1AEEB2',
  amber: '#F59E0B',
  coral: '#FF5C5C',
  sky: '#38BDF8',
});

export const ANNOTATE_DEFAULT_COLOR = 'emerald';

export const ANNOTATE_LIMITS = Object.freeze({
  maxRatePerSec: 60,
  maxStrokes: 24,
  maxPointsPerStroke: 200,
  strokeTtlMs: 4000,
  laserTtlMs: 700,
  maxIdLen: 32,
  maxAuthorLen: 60,
});

const STROKE_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const DRAW_PHASES = new Set(['start', 'point', 'end']);

function clamp01(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return Math.round(v * 10000) / 10000;
}

export function normalizeAnnotateColor(color) {
  return typeof color === 'string' && Object.prototype.hasOwnProperty.call(ANNOTATE_COLORS, color)
    ? color
    : ANNOTATE_DEFAULT_COLOR;
}

export function annotateHex(color) {
  return ANNOTATE_COLORS[normalizeAnnotateColor(color)];
}

export function parseAnnotateMessage(raw) {
  let msg = raw;
  if (typeof raw === 'string') {
    if (raw.length > 512) return null;
    try { msg = JSON.parse(raw); } catch { return null; }
  }
  if (!msg || typeof msg !== 'object' || msg.type !== 'annotate') return null;

  if (msg.action === 'clear') {
    return { type: 'annotate', action: 'clear' };
  }

  if (msg.action === 'laser') {
    const x = clamp01(msg.x);
    const y = clamp01(msg.y);
    if (x === null || y === null) return null;
    return {
      type: 'annotate',
      action: 'laser',
      x,
      y,
      color: normalizeAnnotateColor(msg.color),
    };
  }

  if (msg.action === 'draw') {
    if (typeof msg.strokeId !== 'string' || !STROKE_ID_RE.test(msg.strokeId)) return null;
    if (typeof msg.phase !== 'string' || !DRAW_PHASES.has(msg.phase)) return null;
    const x = clamp01(msg.x);
    const y = clamp01(msg.y);
    if (x === null || y === null) return null;
    return {
      type: 'annotate',
      action: 'draw',
      strokeId: msg.strokeId,
      phase: msg.phase,
      x,
      y,
      color: normalizeAnnotateColor(msg.color),
    };
  }

  return null;
}

export function annotateMessage(payload) {
  const parsed = parseAnnotateMessage(payload);
  return parsed ? JSON.stringify(parsed) : null;
}

// Защита IPC и оверлея от флуда (0C-4): clear и draw/end получают отдельный
// ограниченный контрольный бакет (maxCtlPerSec/с), чтобы легитимное закрытие штриха
// проходило при исчерпанном основном окне, но флуд clear/end не обходил лимитер.
export function createAnnotateRateLimiter({
  maxPerSec = ANNOTATE_LIMITS.maxRatePerSec,
  maxCtlPerSec = 15,
  now = () => Date.now(),
} = {}) {
  const buckets = new Map();
  const take = (bucketKey, limit) => {
    const ts = now();
    let list = buckets.get(bucketKey);
    if (!list) {
      list = [];
      buckets.set(bucketKey, list);
    }
    const cutoff = ts - 1000;
    while (list.length && list[0] <= cutoff) list.shift();
    if (list.length >= limit) return false;
    list.push(ts);
    return true;
  };
  return {
    allow(senderKey, msg) {
      if (!msg || msg.type !== 'annotate') return false;
      const key = String(senderKey || 'primary');
      if (msg.action === 'clear' || (msg.action === 'draw' && msg.phase === 'end')) {
        return take(`${key}:ctl`, maxCtlPerSec);
      }
      return take(key, maxPerSec);
    },
    drop(senderKey) {
      const key = String(senderKey || 'primary');
      buckets.delete(key);
      buckets.delete(`${key}:ctl`);
    },
    reset() {
      buckets.clear();
    },
  };
}

// Чистое хранилище активных штрихов и лазерных указателей с плавным затуханием:
// используется одинаково на стороне оператора (предпросмотр) и хоста (оверлей).
export function createAnnotateStore({
  strokeTtlMs = ANNOTATE_LIMITS.strokeTtlMs,
  laserTtlMs = ANNOTATE_LIMITS.laserTtlMs,
  maxStrokes = ANNOTATE_LIMITS.maxStrokes,
  maxPointsPerStroke = ANNOTATE_LIMITS.maxPointsPerStroke,
} = {}) {
  const strokes = new Map();
  const lasers = new Map();

  function cleanAuthor(author) {
    return typeof author === 'string'
      ? author.replace(/[\r\n\t]+/g, ' ').trim().slice(0, ANNOTATE_LIMITS.maxAuthorLen)
      : '';
  }

  function apply(msg, { sender = 'primary', author = '', now = Date.now() } = {}) {
    const parsed = parseAnnotateMessage(msg);
    if (!parsed) return false;
    const who = String(sender || 'primary');
    const label = cleanAuthor(author);

    if (parsed.action === 'clear') {
      strokes.clear();
      lasers.clear();
      return true;
    }

    if (parsed.action === 'laser') {
      lasers.set(who, {
        x: parsed.x,
        y: parsed.y,
        color: parsed.color,
        hex: annotateHex(parsed.color),
        author: label,
        updatedAt: now,
      });
      return true;
    }

    if (parsed.action === 'draw') {
      const fullId = `${who}:${parsed.strokeId}`;
      let s = strokes.get(fullId);
      // 0C-4: осиротевший draw/end не создаёт новый штрих
      if (!s && parsed.phase === 'end') return false;
      if (!s || parsed.phase === 'start') {
        s = {
          id: fullId,
          color: parsed.color,
          hex: annotateHex(parsed.color),
          author: label,
          points: [{ x: parsed.x, y: parsed.y }],
          ended: parsed.phase === 'end',
          updatedAt: now,
        };
        strokes.delete(fullId);
        strokes.set(fullId, s);
        while (strokes.size > maxStrokes) {
          const oldest = strokes.keys().next().value;
          strokes.delete(oldest);
        }
      } else {
        if (s.points.length < maxPointsPerStroke) {
          const prev = s.points[s.points.length - 1];
          if (!prev || Math.abs(prev.x - parsed.x) > 0.0005 || Math.abs(prev.y - parsed.y) > 0.0005) {
            s.points.push({ x: parsed.x, y: parsed.y });
          }
        }
        if (parsed.phase === 'end') s.ended = true;
        s.updatedAt = now;
        if (label) s.author = label;
      }
      return true;
    }
    return false;
  }

  function alphaFor(ageMs, ttlMs) {
    if (ageMs >= ttlMs) return 0;
    const fadeStart = ttlMs * 0.65;
    if (ageMs <= fadeStart) return 1;
    return Math.max(0, Math.min(1, 1 - (ageMs - fadeStart) / (ttlMs - fadeStart)));
  }

  function prune(now = Date.now()) {
    for (const [id, s] of strokes) {
      if (now - s.updatedAt >= strokeTtlMs) strokes.delete(id);
    }
    for (const [who, l] of lasers) {
      if (now - l.updatedAt >= laserTtlMs) lasers.delete(who);
    }
    return strokes.size > 0 || lasers.size > 0;
  }

  function snapshot(now = Date.now()) {
    prune(now);
    const outStrokes = [];
    for (const s of strokes.values()) {
      const alpha = alphaFor(now - s.updatedAt, strokeTtlMs);
      if (alpha > 0) outStrokes.push({ ...s, alpha });
    }
    const outLasers = [];
    for (const l of lasers.values()) {
      const alpha = alphaFor(now - l.updatedAt, laserTtlMs);
      if (alpha > 0) outLasers.push({ ...l, alpha });
    }
    return { strokes: outStrokes, lasers: outLasers };
  }

  function clear() {
    strokes.clear();
    lasers.clear();
  }

  return { apply, prune, snapshot, clear };
}
