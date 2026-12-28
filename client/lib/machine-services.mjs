// Сервисы machine-сеанса (W-U6, v0.5): агент принимает от оператора каналы
// 'chat' и 'file' наряду с 'term'. Честные границы v0.5: чат — только
// оператор→машина (тост консольному пользователю, ответного UI на машине нет);
// файлы — только оператор→машина, сохранение в общую папку с уведомлением.
// Обратные направления (tray-UI на машине) — не v0.5, см. docs/MANUAL-QA.md.
import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { parseChatMessage } from './chat.mjs';
import { isPlainFile } from './programdata-acl.mjs';
import {
  parseFileControl, createFileReceiver, fileAccept, fileReject,
  sanitizeFileName, FILE_MAX,
} from './file-transfer.mjs';

const require = createRequire(import.meta.url);
let cachedWinHandleApi;

// P1-7: хендл-ориентированная запись на Windows через CreateFileW +
// GetFinalPathNameByHandleW + SetFileInformationByHandle (FileDispositionInfo).
// Никаких path-based realpathSync/unlinkSync после открытия файла: подмена
// %PUBLIC%\EnotDesk Files на NTFS-junction не даёт LocalSystem писать или
// удалять чужие файлы.
function loadWinHandleApi(koffiMod) {
  if (!koffiMod && cachedWinHandleApi !== undefined) return cachedWinHandleApi;
  try {
    const koffi = koffiMod ?? require('koffi');
    const k32 = koffi.load('kernel32.dll');
    const api = {
      CreateFileW: k32.func('void * __stdcall CreateFileW(const str16 lpFileName, uint32 dwDesiredAccess, uint32 dwShareMode, void *lpSecurityAttributes, uint32 dwCreationDisposition, uint32 dwFlagsAndAttributes, void *hTemplateFile)'),
      GetFinalPathNameByHandleW: k32.func('uint32 __stdcall GetFinalPathNameByHandleW(void *hFile, uint16 *lpszFilePath, uint32 cchFilePath, uint32 dwFlags)'),
      WriteFile: k32.func('int __stdcall WriteFile(void *hFile, const uint8 *lpBuffer, uint32 nNumberOfBytesToWrite, uint32 *lpNumberOfBytesWritten, void *lpOverlapped)'),
      SetFileInformationByHandle: k32.func('int __stdcall SetFileInformationByHandle(void *hFile, int FileInformationClass, const uint8 *lpFileInformation, uint32 dwBufferSize)'),
      CloseHandle: k32.func('int __stdcall CloseHandle(void *hObject)'),
      GetLastError: k32.func('uint32 __stdcall GetLastError()'),
    };
    if (!koffiMod) cachedWinHandleApi = api;
    return api;
  } catch {
    if (!koffiMod) cachedWinHandleApi = null;
    return null;
  }
}

export function stripWinDevicePrefix(p) {
  const s = String(p ?? '');
  if (s.startsWith('\\\\?\\UNC\\')) return `\\\\${s.slice(8)}`;
  if (s.startsWith('\\\\?\\')) return s.slice(4);
  return s;
}

export function isInvalidWinHandle(h) {
  if (h === null || h === undefined || h === 0 || h === -1 || h === -1n) return true;
  if (typeof h === 'bigint' && (h === 0n || h === 0xffffffffn || h === 0xffffffffffffffffn)) return true;
  if (typeof h === 'number' && (h === 0 || h === -1 || h === 0xffffffff)) return true;
  return false;
}

export function writeUniqueWin32Handle(dir, realDir, name, buf, { winApi, koffi } = {}) {
  const api = winApi ?? loadWinHandleApi(koffi);
  if (!api) return { ok: false, reason: 'win32-handle-api-unavailable' };
  const ext = path.win32.extname(name);
  const base = path.win32.basename(name, ext);
  const expectedDirLower = stripWinDevicePrefix(path.win32.resolve(realDir)).replace(/\\+$/, '').toLowerCase();
  const GENERIC_WRITE = 0x40000000;
  const DELETE = 0x00010000;
  const CREATE_NEW = 1;
  const FILE_ATTRIBUTE_NORMAL = 0x80;
  const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const FILE_DISPOSITION_INFO = 4;
  const ERROR_FILE_EXISTS = 80;
  const ERROR_ALREADY_EXISTS = 183;

  for (let i = 0; i < 1000; i += 1) {
    const fileName = i === 0 ? name : `${base}-${i}${ext}`;
    const candidate = path.win32.join(dir, fileName);
    const h = api.CreateFileW(
      candidate,
      GENERIC_WRITE | DELETE,
      0,
      null,
      CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
      null,
    );
    if (isInvalidWinHandle(h)) {
      const code = api.GetLastError();
      if (code === ERROR_FILE_EXISTS || code === ERROR_ALREADY_EXISTS) continue;
      return { ok: false, reason: `CreateFileW failed (${code})` };
    }
    let keep = false;
    try {
      const pathBuf = new Uint16Array(32768);
      const len = api.GetFinalPathNameByHandleW(h, pathBuf, pathBuf.length, 0);
      if (!len || len >= pathBuf.length) {
        return { ok: false, reason: 'GetFinalPathNameByHandleW failed' };
      }
      const finalPath = stripWinDevicePrefix(Buffer.from(pathBuf.buffer, 0, len * 2).toString('utf16le'));
      const finalParentLower = path.win32.dirname(finalPath).replace(/\\+$/, '').toLowerCase();
      if (finalParentLower !== expectedDirLower) {
        return { ok: false, reason: 'файл оказался за пределами целевого каталога' };
      }
      let written = 0;
      const outWritten = new Uint32Array(1);
      while (written < buf.length) {
        const slice = buf.subarray(written);
        const okWrite = api.WriteFile(h, slice, slice.length, outWritten, null);
        if (!okWrite || outWritten[0] === 0) return { ok: false, reason: 'WriteFile failed' };
        written += outWritten[0];
      }
      keep = true;
      return { ok: true, path: candidate };
    } finally {
      if (!keep) {
        // Удаляем СТРОГО по открытому дескриптору (никакого path-based unlinkSync!)
        try { api.SetFileInformationByHandle(h, FILE_DISPOSITION_INFO, new Uint8Array([1]), 1); } catch { /* ignore */ }
      }
      try { api.CloseHandle(h); } catch { /* ignore */ }
    }
  }
  return { ok: false, reason: 'слишком много коллизий имени файла' };
}

export const CHAT_TOAST_MAX = 500;
// Троттл тостов чата (ревью v0.5: на Windows WTSSendMessageW — модальный диалог,
// серия сообщений складывает стопку модалей консольному пользователю).
export const CHAT_TOAST_MIN_MS = 3000;

export function machineFilesDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  // Служба работает от SYSTEM: %USERPROFILE% указывает в systemprofile — общая
  // %PUBLIC% видна пользователю за консолью. На mac/linux агент и так в
  // пользовательском контексте (launchd asuser / systemd user) — homedir.
  if (platform === 'win32') return path.join(env.PUBLIC || 'C:\\Users\\Public', 'EnotDesk Files');
  return path.join(home, 'EnotDesk Files');
}

export function createMachineServices({
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  notify = () => {},
  log = console,
  winWriteUnique = null,
  fmHost = null,
} = {}) {
  const dir = machineFilesDir({ platform, env, home });

  function wireChat(ch) {
    let lastToastAt = 0;
    ch.onmessage = (m) => {
      const msg = parseChatMessage(typeof m?.data === 'string' ? m.data : '');
      if (!msg) return;
      const now = Date.now();
      if (now - lastToastAt < CHAT_TOAST_MIN_MS) return; // флуд глушим, не стопкой модалей
      lastToastAt = now;
      notify(`💬 ${msg.text.slice(0, CHAT_TOAST_MAX)}`);
    };
    return true;
  }

  function wireFile(ch) {
    ch.binaryType = 'arraybuffer';
    // Приёмник живёт в замыкании канала (не сервиса): обрыв канала/сеанса сбрасывает
    // его через onclose — прерванная передача не отравляет следующие (ревью v0.5)
    let rx = null;
    ch.onclose = () => {
      rx = null;
    };
    ch.onmessage = (m) => {
      if (typeof m?.data === 'string') {
        const ctl = parseFileControl(m.data);
        if (!ctl) return;
        if (ctl.kind === 'meta') {
          const name = sanitizeFileName(ctl.name);
          if (rx || !name || !Number.isInteger(ctl.size) || ctl.size < 1 || ctl.size > FILE_MAX) {
            try { ch.send(fileReject(ctl.id)); } catch { /* канал закрывается */ }
            if (rx) log.warn?.('Служба: файл уже принимается — новый отклонён');
            return;
          }
          rx = createFileReceiver({ id: ctl.id, name, size: ctl.size });
          try { ch.send(fileAccept(ctl.id)); } catch { /* канал закрывается */ }
        } else if (ctl.kind === 'done') {
          // id сверяется: чужой/опоздавший done не сохраняет мусор и не сбрасывает
          // идущий приём (ревью v0.5)
          if (rx?.meta?.id === ctl.id) {
            const current = rx;
            rx = null;
            void saveReceived(current);
          }
        }
        return;
      }
      rx?.push(m.data);
    };
    return true;
  }

  async function saveReceived(receiver) {
    try {
      const blob = receiver.complete();
      const name = receiver.meta.name;
      if (!blob) {
        notify(`⚠ Файл «${name}» пришёл повреждённым`);
        return;
      }
      const buf = Buffer.from(await blob.arrayBuffer());
      // Волна F: папка общая (%PUBLIC%\EnotDesk Files — Windows; mkdtemp-папки
      // «любой пользователь мог заранее» нет, но ссылку подложить может любой).
      // mkdir и write следуют симлинкам: каталог-ссылка или кандидат-ссылка
      // уводят запись SYSTEM в чужой файл. Честный отказ, не throw.
      const dirCheck = plainDir(fsImpl, dir);
      if (!dirCheck.ok) {
        log.warn?.(`Служба: папка файлов не безопасна (${dirCheck.reason}) — запись отклонена`);
        notify('⚠ Не удалось сохранить файл');
        return;
      }
      fsImpl.mkdirSync(dir, { recursive: true });
      const dirCheckAfter = plainDir(fsImpl, dir);
      if (!dirCheckAfter.ok) {
        log.warn?.(`Служба: папка файлов изменилась (${dirCheckAfter.reason}) — запись отклонена`);
        notify('⚠ Не удалось сохранить файл');
        return;
      }
      // 0C-6: реальная проверка realpath каталога относительно его родителя
      // (перехватывает подмену самого каталога junction/symlink, не ломаясь на /var -> /private/var)
      let realDir = path.resolve(dir);
      if (typeof fsImpl.realpathSync === 'function') {
        const expectedInParent = path.join(fsImpl.realpathSync(path.dirname(dir)), path.basename(dir));
        realDir = path.resolve(fsImpl.realpathSync(dir));
        if (realDir.toLowerCase() !== path.resolve(expectedInParent).toLowerCase()) {
          log.warn?.('Служба: папка файлов указывает за пределы целевого пути — запись отклонена');
          notify('⚠ Не удалось сохранить файл');
          return;
        }
      }
      const useWinHandle = platform === 'win32' && (typeof winWriteUnique === 'function' || (process.platform === 'win32' && fsImpl === fs));
      const target = useWinHandle
        ? (typeof winWriteUnique === 'function' ? winWriteUnique(dir, realDir, name, buf) : writeUniqueWin32Handle(dir, realDir, name, buf))
        : writeUniqueSafe(fsImpl, dir, realDir, name, buf);
      if (!target.ok) {
        log.warn?.(`Служба: ${target.reason} — запись отклонена`);
        notify('⚠ Не удалось сохранить файл');
        return;
      }
      notify(`📁 Файл сохранён: ${path.basename(target.path)}`);
    } catch (e) {
      log.warn?.(`Служба: файл не сохранён (${e?.message ?? e})`);
      notify('⚠ Не удалось сохранить файл');
    }
  }

  function wireFm(ch) {
    if (!fmHost) return false;
    const sendJson = (obj) => {
      try { if (ch.readyState === 'open') ch.send(JSON.stringify(obj)); } catch { /* closing */ }
    };
    const sendBinary = (u8) => {
      try { if (ch.readyState === 'open') ch.send(u8); } catch { /* closing */ }
    };
    ch.onmessage = (m) => {
      void fmHost.handleIncoming(m?.data, sendJson, sendBinary, { opKey: 'machine' });
    };
    const sendReady = () => sendJson({ type: 'fm-consent-state', allowed: fmHost.allowed });
    if (ch.readyState === 'open') sendReady();
    else ch.onopen = sendReady;
    return true;
  }

  function handleChannel(label, ch) {
    if (!ch) return false;
    if (label === 'chat') return wireChat(ch);
    if (label === 'file') return wireFile(ch);
    if (label === 'fm') return wireFm(ch);
    return false;
  }

  return { handleChannel, cleanup: () => fmHost?.cleanup?.(), filesDir: dir };
}

// Листовой каталог: либо не существует (mkdirSync создаст сам), либо настоящий
// каталог без ссылки; промежуточные компоненты (%PUBLIC%) админ-зона Windows /
// собственный home агента — проверяется последний компонент.
function plainDir(fsApi, dir) {
  try {
    const st = fsApi.lstatSync(dir);
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-dir' };
    if (!st.isDirectory()) return { ok: false, reason: 'not-a-directory' };
    return { ok: true };
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: true };
    return { ok: false, reason: e?.code ?? 'lstat-failed' };
  }
}

function writeUniqueSafe(fsImpl, dir, realDir, name, buf) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  const hasAtomicFd = typeof fsImpl.openSync === 'function'
    && typeof fsImpl.writeSync === 'function'
    && typeof fsImpl.closeSync === 'function'
    && typeof fsImpl.fstatSync === 'function';
  const expectedDirLower = path.resolve(realDir).toLowerCase();

  for (let i = 0; i < 1000; i += 1) {
    const candidate = path.join(dir, i === 0 ? name : `${base}-${i}${ext}`);
    if (!isPlainFile(candidate, fsImpl)) {
      return { ok: false, reason: `в папке файлов ссылка «${path.basename(candidate)}»` };
    }
    if (hasAtomicFd) {
      const C = fsImpl.constants ?? fs.constants;
      const flags = C.O_WRONLY | C.O_CREAT | C.O_EXCL | (C.O_NOFOLLOW ?? 0);
      let fd;
      try {
        fd = fsImpl.openSync(candidate, flags, 0o644);
      } catch (e) {
        if (e?.code === 'EEXIST') continue;
        return { ok: false, reason: `openSync failed (${e?.code ?? e?.message ?? e})` };
      }
      let keep = false;
      try {
        const st = fsImpl.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1) {
          return { ok: false, reason: `в папке файлов ссылка «${path.basename(candidate)}»` };
        }
        if (typeof fsImpl.realpathSync === 'function') {
          const realParent = path.dirname(path.resolve(fsImpl.realpathSync(candidate))).toLowerCase();
          if (realParent !== expectedDirLower) {
            return { ok: false, reason: 'файл оказался за пределами целевого каталога' };
          }
        }
        let written = 0;
        while (written < buf.length) {
          written += fsImpl.writeSync(fd, buf, written, buf.length - written);
        }
        keep = true;
        return { ok: true, path: candidate };
      } finally {
        try { fsImpl.closeSync(fd); } catch { /* уже закрыт */ }
        if (!keep) {
          try { fsImpl.unlinkSync?.(candidate); } catch { /* уже удалён */ }
        }
      }
    }
    if (fsImpl.existsSync(candidate)) continue;
    fsImpl.writeFileSync(candidate, buf, { flag: 'wx' });
    return { ok: true, path: candidate };
  }
  return { ok: false, reason: 'слишком много коллизий имени файла' };
}
