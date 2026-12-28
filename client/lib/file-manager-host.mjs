// Песочница ФС хоста/агента для Файлового менеджера (Волна 3):
// весь I/O живёт только в main-процессе под проверкой gate.isOpen() и явного согласия.
// Защита от path traversal, symlink/junction escape, Windows device names,
// переполнения диска, докачка через .enotpart и удаление строго через shell.trashItem.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FM_MAX_BYTES, FM_LIST_MAX, FM_CHUNK_BYTES, FM_PART_SUFFIX,
  validateSafeEntryName, validateSafePath, encodeFmChunk, decodeFmChunk, parseFmMessage,
} from './file-manager.mjs';
import { writeUniqueWin32Handle, machineFilesDir } from './machine-services.mjs';

const O_NOFOLLOW = fs.constants?.O_NOFOLLOW ?? 0;

function pathApiOf(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isWithinRoot(realTarget, realRoot, platform) {
  const norm = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  const t = norm(realTarget);
  const r = norm(realRoot);
  if (t === r) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return t.startsWith(prefix);
}

// Безопасная проверка, что путь не является symlink/reparse point и (если заданы sandboxRoots)
// лежит строго внутри разрешённых корней.
function resolveExistingSafe(rawPath, { fsImpl, platform, sandboxRoots = null, allowDir = true, allowFile = true }) {
  const pv = validateSafePath(rawPath);
  if (!pv.ok) return { ok: false, reason: pv.reason };
  const pApi = pathApiOf(platform);
  const normalized = pApi.resolve(pv.path);
  let lst;
  try { lst = fsImpl.lstatSync(normalized); } catch (e) {
    return { ok: false, reason: e?.code === 'ENOENT' ? 'not-found' : 'access-denied' };
  }
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink-rejected' };
  if (lst.isDirectory() && !allowDir) return { ok: false, reason: 'not-a-file' };
  if (lst.isFile() && !allowFile) return { ok: false, reason: 'not-a-directory' };
  if (!lst.isDirectory() && !lst.isFile()) return { ok: false, reason: 'unsupported-entry' };

  let real;
  try { real = fsImpl.realpathSync(normalized); } catch {
    return { ok: false, reason: 'access-denied' };
  }
  // Защита от подмены родительского каталога symlink/junction на Windows и POSIX:
  // сравниваем нормализованный путь с realpath (с учётом регистронезависимости на Win/macOS).
  if (Array.isArray(sandboxRoots) && sandboxRoots.length > 0) {
    const inside = sandboxRoots.some((root) => isWithinRoot(real, root, platform));
    if (!inside) return { ok: false, reason: 'outside-root' };
  } else {
    // Без явного sandboxRoots требуем, чтобы родительский каталог не убегал через symlink в другое место
    const normCheck = (s) => (platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s);
    // macOS: /var -> /private/var, /tmp -> /private/tmp — допустимо только если normalized сам начинается с /var или /tmp
    const samePath = normCheck(real) === normCheck(normalized)
      || (platform === 'darwin' && normCheck(real) === normCheck(`/private${normalized}`));
    if (!samePath) return { ok: false, reason: 'symlink-rejected' };
  }
  return { ok: true, real, stat: lst };
}

function checkFreeDiskBytes(dirPath, neededBytes, fsImpl) {
  if (typeof fsImpl.statfsSync !== 'function') return { ok: true };
  try {
    const st = fsImpl.statfsSync(dirPath);
    const avail = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(avail) && avail < neededBytes) {
      return { ok: false, reason: 'no-space' };
    }
  } catch { /* statfs может не поддерживаться ФС — не блокируем ложно */ }
  return { ok: true };
}

export function createFileManagerHost({
  mode = 'attended',
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  fsImpl = fs,
  trashItem = null,
  isGateOpen = () => true,
  sandboxRoots = null,
  isSystemService = false,
  winWriteUnique = null,
  onConsentRequest = null,
  log = console,
} = {}) {
  const pApi = pathApiOf(platform);
  // В attended-сеансе доступ к ФС по умолчанию ВЫКЛЮЧЕН (zero silent access).
  let allowed = mode === 'agent';
  const activeUploads = new Map(); // transferId -> { fd, partPath, finalPath, parentReal, name, size, written }
  const activePartFiles = new Set(); // пути брошенных .enotpart для уборки при завершении сеанса
  const cancelledDownloads = new Set();
  const normalizedSandboxRoots = Array.isArray(sandboxRoots)
    ? sandboxRoots.map((r) => {
      try { return fsImpl.realpathSync(pApi.resolve(r)); } catch { return pApi.resolve(r); }
    })
    : null;

  function isPermitted() {
    return allowed === true && isGateOpen() === true;
  }

  function setAllowed(next) {
    allowed = Boolean(next);
    if (!allowed) cleanup();
    return allowed;
  }

  function discoverRoots() {
    if (normalizedSandboxRoots) {
      return normalizedSandboxRoots.map((r) => ({
        path: r,
        label: pApi.basename(r) || r,
        kind: 'dir',
      }));
    }
    const roots = [];
    const pushIfDir = (p, label, kind = 'dir') => {
      try {
        const st = fsImpl.lstatSync(p);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          const real = fsImpl.realpathSync(p);
          if (!roots.some((x) => x.path === real)) roots.push({ path: real, label, kind });
        }
      } catch { /* нет такого каталога/диска */ }
    };

    if (platform === 'win32') {
      if (isSystemService) {
        const pubFiles = machineFilesDir({ platform, env, home });
        try { fsImpl.mkdirSync(pubFiles, { recursive: true }); } catch { /* ok */ }
        pushIfDir(pubFiles, 'EnotDesk Files', 'quick');
      } else {
        pushIfDir(home, 'Home', 'quick');
        pushIfDir(pApi.join(home, 'Desktop'), 'Desktop', 'quick');
        pushIfDir(pApi.join(home, 'Documents'), 'Documents', 'quick');
        pushIfDir(pApi.join(home, 'Downloads'), 'Downloads', 'quick');
      }
      for (let c = 67; c <= 90; c += 1) { // C:\ .. Z:\
        const drive = `${String.fromCharCode(c)}:\\`;
        pushIfDir(drive, drive.slice(0, 2), 'drive');
      }
    } else {
      pushIfDir(home, 'Home', 'quick');
      pushIfDir(pApi.join(home, 'Desktop'), 'Desktop', 'quick');
      pushIfDir(pApi.join(home, 'Documents'), 'Documents', 'quick');
      pushIfDir(pApi.join(home, 'Downloads'), 'Downloads', 'quick');
      if (platform === 'darwin') pushIfDir('/Volumes', 'Volumes', 'drive');
      pushIfDir('/', '/', 'drive');
    }
    return roots;
  }

  function listDir(rawPath) {
    const res = resolveExistingSafe(rawPath, { fsImpl, platform, sandboxRoots: normalizedSandboxRoots, allowDir: true, allowFile: false });
    if (!res.ok) return { ok: false, reason: res.reason };
    let dirents;
    try { dirents = fsImpl.readdirSync(res.real, { withFileTypes: true }); } catch {
      return { ok: false, reason: 'access-denied' };
    }
    const entries = [];
    let truncated = false;
    for (const d of dirents) {
      if (d.name.endsWith(FM_PART_SUFFIX)) continue; // скрываем незавершённые .enotpart
      if (entries.length >= FM_LIST_MAX) { truncated = true; break; }
      const full = pApi.join(res.real, d.name);
      let lst;
      try { lst = fsImpl.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink()) continue; // не показываем и не обходим symlinks/junctions
      if (!lst.isDirectory() && !lst.isFile()) continue;
      entries.push({
        name: d.name,
        path: full,
        kind: lst.isDirectory() ? 'dir' : 'file',
        size: lst.isFile() ? lst.size : 0,
        mtimeMs: Math.floor(lst.mtimeMs || 0),
      });
    }
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : (a.kind === 'dir' ? -1 : 1)));
    const rawParent = pApi.dirname(res.real);
    let parent = rawParent !== res.real ? rawParent : null;
    if (parent && normalizedSandboxRoots && !normalizedSandboxRoots.some((r) => isWithinRoot(parent, r, platform))) {
      parent = null;
    }
    return { ok: true, path: res.real, parent, entries, truncated };
  }

  function makeDir(parentPath, name) {
    const nv = validateSafeEntryName(name);
    if (!nv.ok) return { ok: false, reason: nv.reason };
    const parent = resolveExistingSafe(parentPath, { fsImpl, platform, sandboxRoots: normalizedSandboxRoots, allowDir: true, allowFile: false });
    if (!parent.ok) return { ok: false, reason: parent.reason };
    const target = pApi.join(parent.real, nv.name);
    try {
      fsImpl.mkdirSync(target, { recursive: false });
      return { ok: true, path: target };
    } catch (e) {
      return { ok: false, reason: e?.code === 'EEXIST' ? 'already-exists' : 'mkdir-failed' };
    }
  }

  function renameEntry(rawPath, newName) {
    const nv = validateSafeEntryName(newName);
    if (!nv.ok) return { ok: false, reason: nv.reason };
    const src = resolveExistingSafe(rawPath, { fsImpl, platform, sandboxRoots: normalizedSandboxRoots, allowDir: true, allowFile: true });
    if (!src.ok) return { ok: false, reason: src.reason };
    if (normalizedSandboxRoots?.includes(src.real)) return { ok: false, reason: 'cannot-modify-root' };
    const parentReal = pApi.dirname(src.real);
    const dst = pApi.join(parentReal, nv.name);
    try {
      if (fsImpl.existsSync(dst)) return { ok: false, reason: 'already-exists' };
      fsImpl.renameSync(src.real, dst);
      return { ok: true, path: dst };
    } catch {
      return { ok: false, reason: 'rename-failed' };
    }
  }

  async function trashEntry(rawPath) {
    const src = resolveExistingSafe(rawPath, { fsImpl, platform, sandboxRoots: normalizedSandboxRoots, allowDir: true, allowFile: true });
    if (!src.ok) return { ok: false, reason: src.reason };
    if (normalizedSandboxRoots?.includes(src.real)) return { ok: false, reason: 'cannot-modify-root' };
    if (typeof trashItem !== 'function') return { ok: false, reason: 'trash-unavailable' };
    try {
      await trashItem(src.real);
      return { ok: true, path: src.real };
    } catch {
      return { ok: false, reason: 'trash-failed' };
    }
  }

  function initUpload({ transferId, parentPath, name, size, resume }) {
    if (size < 0 || size > FM_MAX_BYTES) return { ok: false, reason: 'file-too-large' };
    const nv = validateSafeEntryName(name);
    if (!nv.ok) return { ok: false, reason: nv.reason };
    const parent = resolveExistingSafe(parentPath, { fsImpl, platform, sandboxRoots: normalizedSandboxRoots, allowDir: true, allowFile: false });
    if (!parent.ok) return { ok: false, reason: parent.reason };
    const space = checkFreeDiskBytes(parent.real, size, fsImpl);
    if (!space.ok) return space;

    const finalPath = pApi.join(parent.real, nv.name);
    const partPath = `${finalPath}${FM_PART_SUFFIX}`;

    // Убеждаемся, что целевой путь и .enotpart не являются симлинками
    for (const p of [finalPath, partPath]) {
      try {
        const st = fsImpl.lstatSync(p);
        if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-rejected' };
      } catch { /* файла нет — это норма */ }
    }

    // Закрываем старую загрузку с тем же transferId, если была
    abortUpload(transferId, { keepPart: false });

    let offset = 0;
    if (resume) {
      try {
        const st = fsImpl.lstatSync(partPath);
        if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size < size) {
          offset = st.size;
        }
      } catch { /* начинаем с 0 */ }
    }

    let fd;
    try {
      const flags = offset > 0
        ? (fs.constants.O_RDWR | O_NOFOLLOW)
        : (fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_WRONLY | O_NOFOLLOW);
      fd = fsImpl.openSync(partPath, flags, 0o600);
      // Повторная проверка через fstatSync, что открыт обычный файл (защита от TOCTOU)
      const fst = fsImpl.fstatSync(fd);
      if (!fst.isFile()) {
        fsImpl.closeSync(fd);
        return { ok: false, reason: 'symlink-rejected' };
      }
      if (offset > 0 && fst.size !== offset) offset = Math.min(fst.size, size);
    } catch {
      return { ok: false, reason: 'open-failed' };
    }

    activePartFiles.add(partPath);
    activeUploads.set(transferId, {
      fd, partPath, finalPath, parentReal: parent.real, name: nv.name, size, written: offset,
    });
    return { ok: true, offset };
  }

  function writeUploadChunk(transferId, chunk) {
    const up = activeUploads.get(transferId);
    if (!up) return { ok: false, reason: 'unknown-transfer' };
    if (up.written + chunk.byteLength > up.size || up.written + chunk.byteLength > FM_MAX_BYTES) {
      abortUpload(transferId, { keepPart: false });
      return { ok: false, reason: 'size-overflow' };
    }
    try {
      fsImpl.writeSync(up.fd, chunk, 0, chunk.byteLength, up.written);
      up.written += chunk.byteLength;
      return { ok: true, written: up.written };
    } catch {
      abortUpload(transferId, { keepPart: true }); // оставляем .enotpart для докачки при сбое
      return { ok: false, reason: 'write-failed' };
    }
  }

  function finishUpload(transferId) {
    const up = activeUploads.get(transferId);
    if (!up) return { ok: false, reason: 'unknown-transfer' };
    activeUploads.delete(transferId);
    try { fsImpl.closeSync(up.fd); } catch { /* ignore */ }
    if (up.written !== up.size) {
      return { ok: false, reason: 'incomplete-upload' };
    }
    try {
      // Повторно проверяем, что целевой каталог и путь не подменили симлинком/junction
      const parentCheck = resolveExistingSafe(up.parentReal, { fsImpl, platform, sandboxRoots: normalizedSandboxRoots, allowDir: true, allowFile: false });
      if (!parentCheck.ok) {
        try { fsImpl.unlinkSync(up.partPath); } catch { /* ignore */ }
        activePartFiles.delete(up.partPath);
        return { ok: false, reason: parentCheck.reason };
      }
      try {
        const dstStat = fsImpl.lstatSync(up.finalPath);
        if (dstStat.isSymbolicLink() || dstStat.isDirectory()) {
          return { ok: false, reason: 'target-conflict' };
        }
      } catch { /* цели ещё нет */ }

      // На Windows от SYSTEM: хендл-ориентированная запись (C6 / P1-7) без незакреплённого writeFileSync
      if (platform === 'win32' && isSystemService) {
        const buf = fsImpl.readFileSync(up.partPath);
        const writer = winWriteUnique ?? writeUniqueWin32Handle;
        const r = writer(up.parentReal, parentCheck.real, up.name, buf);
        try { fsImpl.unlinkSync(up.partPath); } catch { /* ignore */ }
        activePartFiles.delete(up.partPath);
        if (!r.ok) return { ok: false, reason: r.reason || 'write-failed' };
        return { ok: true, path: r.path };
      }

      fsImpl.renameSync(up.partPath, up.finalPath);
      activePartFiles.delete(up.partPath);
      return { ok: true, path: up.finalPath };
    } catch {
      return { ok: false, reason: 'commit-failed' };
    }
  }

  function abortUpload(transferId, { keepPart = false } = {}) {
    const up = activeUploads.get(transferId);
    if (!up) return;
    activeUploads.delete(transferId);
    try { fsImpl.closeSync(up.fd); } catch { /* ignore */ }
    if (!keepPart) {
      try { fsImpl.unlinkSync(up.partPath); } catch { /* ignore */ }
      activePartFiles.delete(up.partPath);
    }
  }

  // Потоковая отдача файла чанками по 64 КБ через sendBinary(Uint8Array) и sendJson(obj).
  async function streamDownload({ reqId, transferId, path: rawPath, offset }, sendJson, sendBinary) {
    const src = resolveExistingSafe(rawPath, { fsImpl, platform, sandboxRoots: normalizedSandboxRoots, allowDir: false, allowFile: true });
    if (!src.ok) {
      sendJson({ type: 'fm-download-meta', reqId, transferId, ok: false, reason: src.reason });
      return;
    }
    if (src.stat.size > FM_MAX_BYTES) {
      sendJson({ type: 'fm-download-meta', reqId, transferId, ok: false, reason: 'file-too-large' });
      return;
    }
    const startOffset = Math.min(offset || 0, src.stat.size);
    let fd;
    try {
      fd = fsImpl.openSync(src.real, fs.constants.O_RDONLY | O_NOFOLLOW);
      const fst = fsImpl.fstatSync(fd);
      if (!fst.isFile() || fst.size > FM_MAX_BYTES) {
        fsImpl.closeSync(fd);
        sendJson({ type: 'fm-download-meta', reqId, transferId, ok: false, reason: 'not-a-file' });
        return;
      }
    } catch {
      sendJson({ type: 'fm-download-meta', reqId, transferId, ok: false, reason: 'access-denied' });
      return;
    }

    cancelledDownloads.delete(transferId);
    sendJson({
      type: 'fm-download-meta', reqId, transferId, ok: true,
      name: pApi.basename(src.real), size: src.stat.size, offset: startOffset,
    });

    const buf = Buffer.allocUnsafe(FM_CHUNK_BYTES);
    let pos = startOffset;
    try {
      while (pos < src.stat.size) {
        if (!isPermitted() || cancelledDownloads.has(transferId)) {
          cancelledDownloads.delete(transferId);
          sendJson({ type: 'fm-download-done', transferId, ok: false, reason: 'cancelled' });
          return;
        }
        const toRead = Math.min(FM_CHUNK_BYTES, src.stat.size - pos);
        const n = fsImpl.readSync(fd, buf, 0, toRead, pos);
        if (n <= 0) break;
        const frame = encodeFmChunk(transferId, buf.subarray(0, n));
        await Promise.resolve(sendBinary(frame));
        pos += n;
      }
      sendJson({ type: 'fm-download-done', transferId, ok: true });
    } catch (e) {
      log?.warn?.(`file-manager download failed: ${e?.message ?? e}`);
      sendJson({ type: 'fm-download-done', transferId, ok: false, reason: 'read-failed' });
    } finally {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    }
  }

  // Единая точка обработки входящего JSON или бинарного сообщения канала `fm`.
  async function handleIncoming(data, sendJson, sendBinary, meta = {}) {
    if (typeof data !== 'string') {
      if (!isPermitted()) return;
      const decoded = decodeFmChunk(data);
      if (!decoded) return;
      const r = writeUploadChunk(decoded.transferId, decoded.payload);
      if (!r.ok) {
        sendJson({ type: 'fm-upload-final', reqId: decoded.transferId, transferId: decoded.transferId, ok: false, reason: r.reason });
      }
      return;
    }

    const msg = parseFmMessage(data);
    if (!msg) return;

    if (msg.type === 'fm-consent-req') {
      if (!isGateOpen()) {
        sendJson({ type: 'fm-consent-state', allowed: false, reason: 'no-active-session' });
        return;
      }
      if (allowed) {
        sendJson({ type: 'fm-consent-state', allowed: true });
        return;
      }
      onConsentRequest?.({ opKey: meta.opKey ?? 'primary', operator: meta.operator ?? '' });
      sendJson({ type: 'fm-consent-state', allowed: false, reason: 'pending-consent' });
      return;
    }

    if (msg.type === 'fm-cancel') {
      cancelledDownloads.add(msg.transferId);
      abortUpload(msg.transferId, { keepPart: true }); // при отмене оставляем .enotpart до конца сеанса для докачки
      return;
    }

    if (!isPermitted()) {
      const reason = isGateOpen() ? 'fm-not-allowed' : 'no-active-session';
      if (msg.type === 'fm-roots') sendJson({ type: 'fm-roots-res', reqId: msg.reqId, ok: false, reason });
      else if (msg.type === 'fm-list') sendJson({ type: 'fm-list-res', reqId: msg.reqId, ok: false, reason });
      else if (msg.type === 'fm-mkdir' || msg.type === 'fm-rename' || msg.type === 'fm-trash') {
        sendJson({ type: 'fm-op-res', reqId: msg.reqId, op: msg.type.slice(3), ok: false, reason });
      } else if (msg.type === 'fm-download') {
        sendJson({ type: 'fm-download-meta', reqId: msg.reqId, transferId: msg.transferId, ok: false, reason });
      } else if (msg.type === 'fm-upload-init') {
        sendJson({ type: 'fm-upload-ack', reqId: msg.reqId, transferId: msg.transferId, ok: false, reason });
      } else if (msg.type === 'fm-upload-done') {
        sendJson({ type: 'fm-upload-final', reqId: msg.reqId, transferId: msg.transferId, ok: false, reason });
      }
      return;
    }

    switch (msg.type) {
      case 'fm-roots':
        sendJson({ type: 'fm-roots-res', reqId: msg.reqId, ok: true, roots: discoverRoots() });
        break;
      case 'fm-list': {
        const r = listDir(msg.path);
        sendJson({ type: 'fm-list-res', reqId: msg.reqId, ...r });
        break;
      }
      case 'fm-mkdir': {
        const r = makeDir(msg.parentPath, msg.name);
        sendJson({ type: 'fm-op-res', reqId: msg.reqId, op: 'mkdir', ...r });
        break;
      }
      case 'fm-rename': {
        const r = renameEntry(msg.path, msg.newName);
        sendJson({ type: 'fm-op-res', reqId: msg.reqId, op: 'rename', ...r });
        break;
      }
      case 'fm-trash': {
        const r = await trashEntry(msg.path);
        sendJson({ type: 'fm-op-res', reqId: msg.reqId, op: 'trash', ...r });
        break;
      }
      case 'fm-download':
        await streamDownload(msg, sendJson, sendBinary);
        break;
      case 'fm-upload-init': {
        const r = initUpload(msg);
        sendJson({ type: 'fm-upload-ack', reqId: msg.reqId, transferId: msg.transferId, ...r });
        break;
      }
      case 'fm-upload-done': {
        const r = finishUpload(msg.transferId);
        sendJson({ type: 'fm-upload-final', reqId: msg.reqId, transferId: msg.transferId, ...r });
        break;
      }
      default:
        break;
    }
  }

  // Полная уборка при завершении сеанса: закрываем открытые fd и удаляем брошенные .enotpart
  function cleanup() {
    for (const [, up] of activeUploads) {
      try { fsImpl.closeSync(up.fd); } catch { /* ignore */ }
    }
    activeUploads.clear();
    cancelledDownloads.clear();
    for (const partPath of [...activePartFiles]) {
      try { fsImpl.unlinkSync(partPath); } catch { /* уже удалён */ }
      activePartFiles.delete(partPath);
    }
  }

  return {
    get allowed() { return allowed; },
    setAllowed,
    discoverRoots,
    listDir,
    makeDir,
    renameEntry,
    trashEntry,
    handleIncoming,
    cleanup,
  };
}
