// Сервисы machine-сеанса (W-U6, v0.5): агент принимает от оператора каналы
// 'chat' и 'file' наряду с 'term'. Честные границы v0.5: чат — только
// оператор→машина (тост консольному пользователю, ответного UI на машине нет);
// файлы — только оператор→машина, сохранение в общую папку с уведомлением.
// Обратные направления (tray-UI на машине) — не v0.5, см. docs/MANUAL-QA.md.
import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs';
import { parseChatMessage } from './chat.mjs';
import { isPlainFile } from './programdata-acl.mjs';
import {
  parseFileControl, createFileReceiver, fileAccept, fileReject,
  sanitizeFileName, FILE_MAX,
} from './file-transfer.mjs';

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
      const target = writeUniqueSafe(fsImpl, dir, realDir, name, buf);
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

  function handleChannel(label, ch) {
    if (!ch) return false;
    if (label === 'chat') return wireChat(ch);
    if (label === 'file') return wireFile(ch);
    return false;
  }

  return { handleChannel, filesDir: dir };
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
