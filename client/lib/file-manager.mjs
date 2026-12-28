// Протокол безопасного двухпанельного Файлового менеджера поверх DataChannel `fm` (Волна 3).
// Чистый ESM без Node/Electron-зависимостей: используется на хосте, в агенте и в /operator.

export const FM_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB на один файл
export const FM_LIST_MAX = 2000;               // максимум записей в одном ответе листинга
export const FM_CHUNK_BYTES = 64 * 1024;       // 64 КБ бинарный чанк
export const FM_HEADER_BYTES = 36;             // [4 'ENFM'][1 idLen][31 idBytes]
export const FM_PART_SUFFIX = '.enotpart';
export const FM_ID_RE = /^[a-zA-Z0-9_-]{1,31}$/;

const MAGIC_0 = 0x45; // 'E'
const MAGIC_1 = 0x4E; // 'N'
const MAGIC_2 = 0x46; // 'F'
const MAGIC_3 = 0x4D; // 'M'

const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
// eslint-disable-next-line no-control-regex -- управляющие символы запрещаем намеренно
const BAD_NAME_CHARS_RE = /[\u0000-\u001f\\/:*?"<>|]/;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function makeFmId(prefix = 'fm') {
  const clean = String(prefix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 6) || 'fm';
  return `${clean}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`.slice(0, 31);
}

// Проверка зарезервированных имён устройств Windows (CON, PRN, AUX, NUL, COM1..9, LPT1..9, включая CON.txt).
export function isForbiddenWindowsName(raw) {
  if (typeof raw !== 'string') return true;
  const trimmed = raw.trim().replace(/[. ]+$/, '');
  if (!trimmed) return true;
  return WIN_RESERVED_RE.test(trimmed);
}

// Безопасное имя файла/папки (один сегмент без разделителей, traversal, NUL и зарезервированных имён).
export function validateSafeEntryName(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'bad-name' };
  if (/[. ]$/.test(raw)) return { ok: false, reason: 'bad-name' };
  const name = raw.trim();
  if (!name || name.length > 200) return { ok: false, reason: 'bad-name' };
  if (name === '.' || name === '..') return { ok: false, reason: 'bad-name' };
  if (BAD_NAME_CHARS_RE.test(name)) return { ok: false, reason: 'bad-name' };
  if (isForbiddenWindowsName(name)) return { ok: false, reason: 'forbidden-windows-name' };
  if (name.toLowerCase().endsWith(FM_PART_SUFFIX)) return { ok: false, reason: 'reserved-part-suffix' };
  return { ok: true, name };
}

// Предварительная проверка пути до передачи в FS-песочницу: без NUL, без сегментов '..' и в пределах лимита длины.
export function validateSafePath(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'bad-path' };
  if (!raw || raw.length > 2048 || raw.includes('\0')) return { ok: false, reason: 'bad-path' };
  const segments = raw.split(/[\\/]/);
  for (const seg of segments) {
    if (seg === '..') return { ok: false, reason: 'path-traversal' };
  }
  return { ok: true, path: raw };
}

// Упаковка бинарного чанка: [magic 'ENFM' (4)][idLen (1)][id (<=31, zero-padded)][payload]
export function encodeFmChunk(transferId, payload) {
  if (typeof transferId !== 'string' || !FM_ID_RE.test(transferId)) {
    throw new Error('encodeFmChunk: invalid transferId');
  }
  const idBytes = enc.encode(transferId);
  if (idBytes.length < 1 || idBytes.length > 31) {
    throw new Error('encodeFmChunk: transferId byte length out of bounds');
  }
  const body = payload instanceof Uint8Array
    ? payload
    : payload instanceof ArrayBuffer
      ? new Uint8Array(payload)
      : new Uint8Array(0);
  const out = new Uint8Array(FM_HEADER_BYTES + body.byteLength);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = MAGIC_2;
  out[3] = MAGIC_3;
  out[4] = idBytes.length;
  out.set(idBytes, 5);
  if (body.byteLength > 0) out.set(body, FM_HEADER_BYTES);
  return out;
}

// Распаковка бинарного чанка: проверка magic 'ENFM' и корректного transferId.
export function decodeFmChunk(raw) {
  const bytes = raw instanceof Uint8Array
    ? raw
    : raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : null;
  if (!bytes || bytes.byteLength < FM_HEADER_BYTES) return null;
  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1 || bytes[2] !== MAGIC_2 || bytes[3] !== MAGIC_3) return null;
  const idLen = bytes[4];
  if (idLen < 1 || idLen > 31) return null;
  const transferId = dec.decode(bytes.subarray(5, 5 + idLen));
  if (!FM_ID_RE.test(transferId)) return null;
  return {
    transferId,
    payload: bytes.subarray(FM_HEADER_BYTES),
  };
}

const VALID_REQ_ID = (v) => (typeof v === 'string' && FM_ID_RE.test(v) ? v : null);

// Разбор JSON-сообщения канала `fm` (строгий allowlist полей и типов).
export function parseFmMessage(raw) {
  if (typeof raw !== 'string' || raw.length > 16 * 1024) return null;
  let msg;
  try { msg = JSON.parse(raw); } catch { return null; }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return null;

  switch (msg.type) {
    case 'fm-consent-req': {
      const reqId = VALID_REQ_ID(msg.reqId);
      return { type: 'fm-consent-req', ...(reqId ? { reqId } : {}) };
    }
    case 'fm-consent-state': {
      if (typeof msg.allowed !== 'boolean') return null;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return { type: 'fm-consent-state', allowed: msg.allowed, ...(reason ? { reason } : {}) };
    }
    case 'fm-roots': {
      const reqId = VALID_REQ_ID(msg.reqId);
      if (!reqId) return null;
      return { type: 'fm-roots', reqId };
    }
    case 'fm-roots-res': {
      const reqId = VALID_REQ_ID(msg.reqId);
      if (!reqId || typeof msg.ok !== 'boolean') return null;
      const roots = Array.isArray(msg.roots)
        ? msg.roots.slice(0, 64).filter((r) => r && typeof r.path === 'string' && typeof r.label === 'string')
          .map((r) => ({ path: r.path.slice(0, 2048), label: r.label.slice(0, 120), kind: typeof r.kind === 'string' ? r.kind.slice(0, 24) : 'dir' }))
        : undefined;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return { type: 'fm-roots-res', reqId, ok: msg.ok, ...(roots ? { roots } : {}), ...(reason ? { reason } : {}) };
    }
    case 'fm-list': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const pv = validateSafePath(msg.path);
      if (!reqId || !pv.ok) return null;
      return { type: 'fm-list', reqId, path: pv.path };
    }
    case 'fm-list-res': {
      const reqId = VALID_REQ_ID(msg.reqId);
      if (!reqId || typeof msg.ok !== 'boolean') return null;
      const entries = Array.isArray(msg.entries)
        ? msg.entries.slice(0, FM_LIST_MAX).filter((e) => e && typeof e.name === 'string' && typeof e.path === 'string')
          .map((e) => ({
            name: e.name.slice(0, 255),
            path: e.path.slice(0, 2048),
            kind: e.kind === 'dir' ? 'dir' : 'file',
            size: Number.isFinite(e.size) && e.size >= 0 ? Math.floor(e.size) : 0,
            mtimeMs: Number.isFinite(e.mtimeMs) && e.mtimeMs >= 0 ? Math.floor(e.mtimeMs) : 0,
          }))
        : undefined;
      const pathStr = typeof msg.path === 'string' ? msg.path.slice(0, 2048) : undefined;
      const parent = typeof msg.parent === 'string' ? msg.parent.slice(0, 2048) : null;
      const truncated = msg.truncated === true;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return {
        type: 'fm-list-res', reqId, ok: msg.ok,
        ...(pathStr ? { path: pathStr } : {}),
        ...(parent !== null ? { parent } : {}),
        ...(entries ? { entries } : {}),
        ...(truncated ? { truncated: true } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    case 'fm-mkdir': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const pv = validateSafePath(msg.parentPath);
      const nv = validateSafeEntryName(msg.name);
      if (!reqId || !pv.ok || !nv.ok) return null;
      return { type: 'fm-mkdir', reqId, parentPath: pv.path, name: nv.name };
    }
    case 'fm-rename': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const pv = validateSafePath(msg.path);
      const nv = validateSafeEntryName(msg.newName);
      if (!reqId || !pv.ok || !nv.ok) return null;
      return { type: 'fm-rename', reqId, path: pv.path, newName: nv.name };
    }
    case 'fm-trash': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const pv = validateSafePath(msg.path);
      if (!reqId || !pv.ok) return null;
      return { type: 'fm-trash', reqId, path: pv.path };
    }
    case 'fm-op-res': {
      const reqId = VALID_REQ_ID(msg.reqId);
      if (!reqId || typeof msg.ok !== 'boolean' || typeof msg.op !== 'string') return null;
      const pathStr = typeof msg.path === 'string' ? msg.path.slice(0, 2048) : undefined;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return {
        type: 'fm-op-res', reqId, op: msg.op.slice(0, 24), ok: msg.ok,
        ...(pathStr ? { path: pathStr } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    case 'fm-download': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const transferId = VALID_REQ_ID(msg.transferId);
      const pv = validateSafePath(msg.path);
      const offset = Number.isInteger(msg.offset) && msg.offset >= 0 && msg.offset <= FM_MAX_BYTES ? msg.offset : 0;
      if (!reqId || !transferId || !pv.ok) return null;
      return { type: 'fm-download', reqId, transferId, path: pv.path, offset };
    }
    case 'fm-download-meta': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const transferId = VALID_REQ_ID(msg.transferId);
      if (!reqId || !transferId || typeof msg.ok !== 'boolean') return null;
      const name = typeof msg.name === 'string' ? msg.name.slice(0, 255) : undefined;
      const size = Number.isInteger(msg.size) && msg.size >= 0 && msg.size <= FM_MAX_BYTES ? msg.size : undefined;
      const offset = Number.isInteger(msg.offset) && msg.offset >= 0 ? msg.offset : 0;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return {
        type: 'fm-download-meta', reqId, transferId, ok: msg.ok,
        ...(name ? { name } : {}),
        ...(size !== undefined ? { size } : {}),
        offset,
        ...(reason ? { reason } : {}),
      };
    }
    case 'fm-download-done': {
      const transferId = VALID_REQ_ID(msg.transferId);
      if (!transferId || typeof msg.ok !== 'boolean') return null;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return { type: 'fm-download-done', transferId, ok: msg.ok, ...(reason ? { reason } : {}) };
    }
    case 'fm-upload-init': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const transferId = VALID_REQ_ID(msg.transferId);
      const pv = validateSafePath(msg.parentPath);
      const nv = validateSafeEntryName(msg.name);
      if (!reqId || !transferId || !pv.ok || !nv.ok) return null;
      if (!Number.isInteger(msg.size) || msg.size < 0 || msg.size > FM_MAX_BYTES) return null;
      return {
        type: 'fm-upload-init', reqId, transferId,
        parentPath: pv.path, name: nv.name, size: msg.size,
        resume: msg.resume === true,
      };
    }
    case 'fm-upload-ack': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const transferId = VALID_REQ_ID(msg.transferId);
      if (!reqId || !transferId || typeof msg.ok !== 'boolean') return null;
      const offset = Number.isInteger(msg.offset) && msg.offset >= 0 && msg.offset <= FM_MAX_BYTES ? msg.offset : 0;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return {
        type: 'fm-upload-ack', reqId, transferId, ok: msg.ok, offset,
        ...(reason ? { reason } : {}),
      };
    }
    case 'fm-upload-done': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const transferId = VALID_REQ_ID(msg.transferId);
      if (!reqId || !transferId) return null;
      return { type: 'fm-upload-done', reqId, transferId };
    }
    case 'fm-upload-final': {
      const reqId = VALID_REQ_ID(msg.reqId);
      const transferId = VALID_REQ_ID(msg.transferId);
      if (!reqId || !transferId || typeof msg.ok !== 'boolean') return null;
      const pathStr = typeof msg.path === 'string' ? msg.path.slice(0, 2048) : undefined;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : undefined;
      return {
        type: 'fm-upload-final', reqId, transferId, ok: msg.ok,
        ...(pathStr ? { path: pathStr } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    case 'fm-cancel': {
      const transferId = VALID_REQ_ID(msg.transferId);
      if (!transferId) return null;
      return { type: 'fm-cancel', transferId };
    }
    default:
      return null;
  }
}
