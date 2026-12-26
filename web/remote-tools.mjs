// Pure helpers for the remote PC control window toolbar & tools:
// named key combos, typing text as keystrokes (lock/UAC screens), detailed WebRTC
// telemetry extraction, display scaling modes, soft keys layout, and capture filenames.
// Zero DOM / Electron dependencies so every helper is unit-tested cleanly.

export const SCALE_MODES = ['fit', 'original', 'fill'];

export function scaleModeClasses(mode) {
  return {
    cover: mode === 'fill',
    original: mode === 'original',
  };
}

export const COMBOS = {
  'ctrl-alt-del': { kind: 'sas' },
  'ctrl-shift-esc': { kind: 'keys', keys: ['control', 'shift', 'escape'] },
  'win-l': { kind: 'keys', keys: ['meta', 'l'] },
  'win-r': { kind: 'keys', keys: ['meta', 'r'] },
  'win-e': { kind: 'keys', keys: ['meta', 'e'] },
  'alt-tab': { kind: 'keys', keys: ['alt', 'tab'] },
  'alt-f4': { kind: 'keys', keys: ['alt', 'f4'] },
  printscreen: { kind: 'keys', keys: ['printscreen'] },
};

export function comboToKeyEvents(comboId) {
  const spec = typeof comboId === 'string' && Object.hasOwn(COMBOS, comboId) ? COMBOS[comboId] : null;
  if (!spec) return null;
  if (spec.kind === 'sas') return { kind: 'sas', command: { cmd: 'sas' } };
  const events = [];
  for (const key of spec.keys) events.push({ type: 'key', key, down: true });
  for (let i = spec.keys.length - 1; i >= 0; i -= 1) events.push({ type: 'key', key: spec.keys[i], down: false });
  return { kind: 'keys', events };
}

const UNSHIFTED_PUNCT = new Set(['-', '=', '[', ']', '\\', ';', "'", ',', '.', '/', '`']);
const SHIFTED_MAP = {
  '~': '`', '!': '1', '@': '2', '#': '3', '$': '4', '%': '5',
  '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', '_': '-',
  '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'",
  '<': ',', '>': '.', '?': '/',
};

// Converts printable ASCII text into ordered key press/release events so an operator
// can type passwords or commands even when OS clipboard sync is unavailable (lock/UAC).
export function textToKeyEvents(text, maxChars = 500) {
  const input = String(text ?? '').slice(0, maxChars);
  const events = [];
  let skipped = 0;
  for (const ch of input) {
    if (ch === '\r') continue;
    if (ch === '\n') {
      events.push({ type: 'key', key: 'enter', down: true }, { type: 'key', key: 'enter', down: false });
      continue;
    }
    if (ch === '\t') {
      events.push({ type: 'key', key: 'tab', down: true }, { type: 'key', key: 'tab', down: false });
      continue;
    }
    if (ch === ' ') {
      events.push({ type: 'key', key: 'space', down: true }, { type: 'key', key: 'space', down: false });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || UNSHIFTED_PUNCT.has(ch)) {
      events.push({ type: 'key', key: ch, down: true }, { type: 'key', key: ch, down: false });
      continue;
    }
    if (ch >= 'A' && ch <= 'Z') {
      const lower = ch.toLowerCase();
      events.push(
        { type: 'key', key: 'shift', down: true },
        { type: 'key', key: lower, down: true },
        { type: 'key', key: lower, down: false },
        { type: 'key', key: 'shift', down: false },
      );
      continue;
    }
    if (Object.hasOwn(SHIFTED_MAP, ch)) {
      const base = SHIFTED_MAP[ch];
      events.push(
        { type: 'key', key: 'shift', down: true },
        { type: 'key', key: base, down: true },
        { type: 'key', key: base, down: false },
        { type: 'key', key: 'shift', down: false },
      );
      continue;
    }
    skipped += 1;
  }
  return { events, skipped };
}

// Detailed WebRTC connection telemetry for the session stats popover.
export function extractDetailedStats(report, prevSample = null) {
  if (!report) return { stats: null, sample: prevSample };
  let inbound = null;
  let pair = null;
  const codecs = new Map();
  const candidates = new Map();
  for (const s of report.values ? report.values() : report) {
    if (!s || typeof s !== 'object') continue;
    if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) inbound = s;
    else if (s.type === 'candidate-pair' && (s.nominated || s.selected || (s.state === 'succeeded' && !pair))) pair = s;
    else if (s.type === 'codec' && s.id) codecs.set(s.id, s);
    else if ((s.type === 'remote-candidate' || s.type === 'local-candidate') && s.id) candidates.set(s.id, s);
  }
  if (!inbound && !pair) return { stats: null, sample: prevSample };

  let sample = prevSample;
  let bitrateKbps = null;
  if (inbound && typeof inbound.bytesReceived === 'number' && typeof inbound.timestamp === 'number') {
    if (prevSample && inbound.timestamp > prevSample.ts && inbound.bytesReceived >= prevSample.bytes) {
      const dtSec = (inbound.timestamp - prevSample.ts) / 1000;
      if (dtSec > 0) bitrateKbps = Math.round(((inbound.bytesReceived - prevSample.bytes) * 8) / dtSec / 1000);
    }
    sample = { bytes: inbound.bytesReceived, ts: inbound.timestamp };
  }

  let lossPct = null;
  if (inbound && typeof inbound.packetsReceived === 'number') {
    const lost = Math.max(0, Number(inbound.packetsLost) || 0);
    const total = inbound.packetsReceived + lost;
    if (total > 0) lossPct = Math.round((lost / total) * 1000) / 10;
  }

  const width = inbound && typeof inbound.frameWidth === 'number' && inbound.frameWidth > 0 ? inbound.frameWidth : null;
  const height = inbound && typeof inbound.frameHeight === 'number' && inbound.frameHeight > 0 ? inbound.frameHeight : null;
  const fps = inbound && typeof inbound.framesPerSecond === 'number' ? Math.round(inbound.framesPerSecond) : null;
  const rttMs = pair && typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null;

  const codecEntry = inbound?.codecId ? codecs.get(inbound.codecId) : null;
  const codec = codecEntry?.mimeType ? String(codecEntry.mimeType).replace(/^video\//i, '').toUpperCase() : null;

  const remoteCand = pair?.remoteCandidateId ? candidates.get(pair.remoteCandidateId) : null;
  const localCand = pair?.localCandidateId ? candidates.get(pair.localCandidateId) : null;
  const candidateType = localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay'
    ? 'relay'
    : (remoteCand?.candidateType ?? localCand?.candidateType ?? null);

  return {
    stats: { width, height, fps, bitrateKbps, rttMs, lossPct, candidateType, codec },
    sample,
  };
}

export function makeCaptureFilename(target, ext, now = new Date()) {
  const safeTarget = String(target ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'session';
  const safeExt = String(ext ?? 'bin').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `enotdesk-${safeTarget}-${stamp}.${safeExt}`;
}

export const SOFT_KEY_GROUPS = {
  modifiers: [
    { key: 'control', label: 'Ctrl' },
    { key: 'alt', label: 'Alt' },
    { key: 'shift', label: 'Shift' },
    { key: 'meta', label: 'Win' },
  ],
  system: [
    { key: 'escape', label: 'Esc' },
    { key: 'tab', label: 'Tab' },
    { key: 'insert', label: 'Ins' },
    { key: 'delete', label: 'Del' },
    { key: 'home', label: 'Home' },
    { key: 'end', label: 'End' },
    { key: 'pageup', label: 'PgUp' },
    { key: 'pagedown', label: 'PgDn' },
    { key: 'printscreen', label: 'PrtSc' },
  ],
  fn: Array.from({ length: 12 }, (_, idx) => ({ key: `f${idx + 1}`, label: `F${idx + 1}` })),
};
