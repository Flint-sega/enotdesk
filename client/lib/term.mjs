// PTY-шов удалённого терминала (spec R09/R09.1, interfaces.md — frozen):
// createTerm({shell, cols, rows}) → {write, onData, resize, kill} и
// spawnShellFor(platform). Различия ОС и контекст запуска спрятаны здесь.
//
// Честные границы v1 (spec «Терминал»): зависимости не добавляются, node-pty
// нет — реальный адаптер работает через пайпы child_process (без isatty),
// resize сохраняется и дойдёт до PTY-адаптера, когда тот появится. Контекст
// запуска оболочки отдаётся наружу как честная пометка (win — «SYSTEM» от
// службы, unix — пользователь консоли или «service»). Реальные оболочки —
// MANUAL-QA; тесты гоняют фейк-PTY (spawn инъекцией).
//
// Лимиты (spec «Терминал»): 1 терминал на машину (createTermHost), кольцевой
// буфер вывода 512 КБ, таймаут простоя 5 мин. Открытие канала — только внутри
// утверждённого сеанса: createTermHost подключается к datachannel'ам pc
// сеанса, а pc живёт только после approved — решение остаётся на host-стороне.

import { spawn as nodeSpawn } from 'node:child_process';
// Отказ каналу 'term' живёт в чистом модуле без node-импортов: его импортирует
// sandbox-рендерер (client/renderer/session-services.js), где любой node:-скрипт
// в графе убивается CSP (script-src 'self') и роняет весь модульный граф.
import { rejectTermChannel } from './term-protocol.mjs';
export { rejectTermChannel };

export const TERM_BUFFER_LIMIT = 512 * 1024; // байт вывода в кольце
export const TERM_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // простой до закрытия
const TERM_MAX_MESSAGE = 8192; // символы в одном вводе оператора
const TERM_REPLAY_CHUNK = 64 * 1024; // размер куска реплея буфера

const SAFE_UNIX_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;

// Резолв оболочки по платформе: чистая функция, никаких запусков.
// context — честная пометка учётки, от которой пойдёт оболочка.
export function spawnShellFor(platform, { consoleUser, uid, selfUid = process.getuid?.() } = {}) {
  const validUser = typeof consoleUser === 'string' && SAFE_UNIX_USER_RE.test(consoleUser) ? consoleUser : null;
  if (platform === 'win32') {
    // Служба агента работает от LocalSystem — оболочка честно помечается SYSTEM.
    return { file: 'powershell.exe', args: ['-NoProfile', '-NoLogo'], context: 'SYSTEM' };
  }
  if (platform === 'linux') {
    if (validUser) return { file: 'sudo', args: ['-u', validUser, 'bash'], context: validUser };
    return { file: 'bash', args: [], context: 'service' };
  }
  if (platform === 'darwin') {
    // 0C-7: launchctl asuser меняет только Mach bootstrap namespace, но НЕ сбрасывает
    // UID/GID если агент запущен от root (legacy LaunchDaemon). При selfUid === 0
    // принудительно сбрасываем привилегии через /usr/bin/sudo -u <consoleUser> -H.
    if (validUser && Number.isInteger(uid) && uid >= 0) {
      if (selfUid === 0) {
        return {
          file: 'launchctl',
          args: ['asuser', String(uid), '/usr/bin/sudo', '-n', '-u', validUser, '-H', '--', '/bin/zsh'],
          context: validUser,
        };
      }
      return { file: 'launchctl', args: ['asuser', String(uid), '/bin/zsh'], context: validUser };
    }
    return { file: '/bin/zsh', args: [], context: 'service' };
  }
  return { file: '/bin/sh', args: [], context: 'service' };
}

// Реальный адаптер (прод): пайпы без PTY — это ограничение v1, задокументировано выше.

// Компенсация отсутствия TTY line discipline: операторские клиенты легитимно
// шлют CR как терминатор строки (как в настоящем терминале — веб-панель шлёт
// `line\r`), но оболочка на голых пайпах (bash) считает командой только строку
// до \n — команды с одиночным \r копились и никогда не исполнялись (тикет
// 08.10, ВМ103: «service-контекст не проводит I/O»). `\r\n` схлопываем в `\n`.
// Будущий PTY-адаптер нормализацию НЕ получает — там \r нужен сырым.
export function normalizeTermInput(data) {
  if (typeof data !== 'string') return data;
  return data.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// Килл дерева оболочки. На POSIX спавн detached (ребёнок — лидер своей группы,
// pgid=pid), поэтому kill(-pid) снимает ВСЁ дерево: обёртки sudo/launchctl и
// потомков оболочки. kill(-pid) может отказать, если группа уже разошлась —
// добиваем прямого ребёнка. На Windows оболочка — прямой процесс, хватит pid.
export function killProcessTree({ pid, platform = process.platform, killImpl }) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof killImpl !== 'function') return false;
  try {
    if (platform !== 'win32') {
      try { killImpl(-pid, 'SIGKILL'); } catch { /* группа уже не существует */ }
    }
    killImpl(pid, 'SIGKILL');
    return true;
  } catch {
    return false; // процесс уже мёртв — best-effort, наружу не бросаем
  }
}

function defaultSpawn({ shell }) {
  const detached = process.platform !== 'win32';
  // Убираем одноразовый код регистрации из окружения дочерней оболочки
  const baseEnv = { ...(shell.env ?? process.env) };
  delete baseEnv.EDESK_AGENT_CODE;
  const child = nodeSpawn(shell.file, shell.args ?? [], {
    env: baseEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    // POSIX: своя группа процессов — чтобы килл снимал дерево (см. killProcessTree).
    // Граница: при КРАХЕ агента detached-оболочка доживёт до рестарта службы —
    // systemd KillMode=control-group (дефолт юнита) прибирает cgroup при stop.
    ...(detached ? { detached: true } : {}),
  });
  // Ошибка запуска (ENOENT — нет в системе bash/sudo/launchctl) приходит событием
  // 'error' на child, сбой записи (EPIPE) — на stdin: без слушателя каждое из них —
  // uncaughtException и падение процесса агента (ревью 20.12, R4-01). Запуск не
  // удался — терминал честно закрывается без кода; ошибка записи не выдаёт смерть
  // ввода за смерть оболочки — её видно только через close.
  const exitCbs = [];
  let signalled = false;
  let exitCode;
  const signalExit = (code) => {
    if (signalled) return;
    signalled = true;
    exitCode = code;
    for (const cb of exitCbs) cb({ code });
  };
  child.on('error', () => signalExit(null));
  child.on('close', (code) => signalExit(code));
  child.stdin?.on('error', () => { /* stdin мёртв — ждём close оболочки */ });
  return {
    write: (data) => { child.stdin?.write(normalizeTermInput(data)); },
    kill: () => {
      killProcessTree({ pid: child.pid, platform: process.platform, killImpl: (p, sig) => process.kill(p, sig) });
    },
    resize: () => {}, // пайпы не имеют размера; см. честную пометку в шапке
    onData: (cb) => {
      child.stdout?.on('data', (chunk) => cb(String(chunk)));
      child.stderr?.on('data', (chunk) => cb(String(chunk)));
    },
    onExit: (cb) => {
      if (signalled) cb({ code: exitCode });
      else exitCbs.push(cb);
    },
  };
}

function clampSize(v, lo, hi) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) return null;
  return n;
}

export function createTerm({
  shell,
  cols: colsIn = 80,
  rows: rowsIn = 24,
  spawn = defaultSpawn,
  idleTimeoutMs = TERM_IDLE_TIMEOUT_MS,
  bufferLimit = TERM_BUFFER_LIMIT,
} = {}) {
  if (!shell || typeof shell.file !== 'string' || !shell.file) {
    throw new Error('createTerm: нужна оболочка {file, args?}');
  }
  let cols = clampSize(colsIn, 2, 500) ?? 80;
  let rows = clampSize(rowsIn, 2, 200) ?? 24;

  const proc = spawn({ shell, cols, rows });
  if (!proc || typeof proc.write !== 'function' || typeof proc.kill !== 'function'
      || typeof proc.onData !== 'function' || typeof proc.onExit !== 'function') {
    throw new Error('createTerm: spawn должен вернуть {write, kill, onData, onExit}');
  }

  // Кольцевой буфер: строки-куски + суммарный размер в байтах; при переполнении
  // выбрасываем голову. Мультибайт внутри куска может резаться по краям — для
  // журнала вывода это приемлемо (куски крупные, 64 КБ+).
  const ring = [];
  let ringBytes = 0;
  let outputCbs = [];
  let exitCbs = [];
  let exited = false;
  let exitPayload = null;
  let idleTimer = null;
  let dead = false;

  const emitExit = (payload) => {
    if (exited) return;
    exited = true;
    exitPayload = payload;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    for (const cb of exitCbs) cb(payload);
    exitCbs = [];
    outputCbs = [];
  };

  const refreshIdle = () => {
    if (dead || exited || !(idleTimeoutMs > 0)) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      dead = true;
      // сначала фиксируем причину: синхронный close фейк-PTY не перебьёт её
      emitExit({ reason: 'idle-timeout' });
      try { proc.kill(); } catch { /* уже мёртв */ }
    }, idleTimeoutMs);
    if (idleTimer.unref) idleTimer.unref();
  };

  proc.onData((chunk) => {
    if (exited || chunk == null || chunk === '') return;
    ring.push(chunk);
    ringBytes += Buffer.byteLength(chunk);
    while (ringBytes > bufferLimit && ring.length > 1) {
      ringBytes -= Buffer.byteLength(ring[0]);
      ring.shift();
    }
    if (ringBytes > bufferLimit && ring.length === 1) {
      // кусок крупнее лимита: оставляем хвост, влезающий в лимит (граница R09);
      // хвост может резать мультибайт — для журнала вывода это приемлемо
      const tail = Buffer.from(ring[0]).subarray(-bufferLimit).toString('utf8');
      ring[0] = tail;
      ringBytes = Buffer.byteLength(tail);
    }
    refreshIdle();
    for (const cb of outputCbs) cb(chunk);
  });
  proc.onExit((info) => emitExit({ reason: 'exit', ...(info && info.code != null ? { code: info.code } : {}) }));
  refreshIdle();

  return {
    write(data) {
      if (dead || exited || typeof data !== 'string' || data.length === 0 || data.length > TERM_MAX_MESSAGE) return false;
      refreshIdle();
      try { proc.write(data); } catch { return false; }
      return true;
    },
    onData(cb) {
      if (typeof cb === 'function') outputCbs.push(cb);
    },
    // Выход оболочки/таймаута — ровно одно событие; после — терминал мёртв.
    onExit(cb) {
      if (typeof cb !== 'function') return;
      if (exited) cb(exitPayload);
      else exitCbs.push(cb);
    },
    resize(nextCols, nextRows) {
      if (dead || exited) return false;
      const c = clampSize(nextCols, 2, 500);
      const r = clampSize(nextRows, 2, 200);
      if (c == null || r == null) return false;
      cols = c; rows = r;
      refreshIdle();
      try { proc.resize?.(c, r); } catch { /* адаптер без размера — честный no-op */ }
      return true;
    },
    kill(reason = 'killed') {
      if (dead) return false;
      dead = true;
      emitExit({ reason }); // причина инициатора старше синхронного close процесса
      try { proc.kill(); } catch { /* уже мёртв */ }
      return true;
    },
    // Хвост вывода (для реплея переподключившемуся/опоздавшему оператору).
    buffer() { return ring.join(''); },
    size: () => ({ cols, rows }),
    isAlive: () => !dead && !exited,
  };
}

// Host-сторона DC-канала `term` (одно имя из allowlist каналов ADR 0014 + term).
// Протокол (JSON, текстовые сообщения):
//   host → оператор: {type:'opened', context} | {type:'out', data} |
//                    {type:'exit', reason} | {type:'error', code}
//   оператор → host: {type:'in', data} | {type:'resize', cols, rows} | {type:'close'}
export function createTermHost({
  platform,
  consoleUser,
  uid,
  createTerm: makeTerm = createTerm,
  spawnShellFor: resolveShell = spawnShellFor,
  onActiveChange,
} = {}) {
  let active = null; // {term, ch}
  const notify = (v) => { if (typeof onActiveChange === 'function') onActiveChange(v); };

  function release(sendExit) {
    if (!active) return;
    const { term: liveTerm, ch } = active;
    active = null;
    notify(false);
    if (liveTerm && liveTerm.isAlive()) liveTerm.kill('closed');
    if (sendExit && ch.readyState === 'open') {
      try { ch.send(JSON.stringify({ type: 'exit', reason: 'closed' })); } catch { /* канал умирает */ }
    }
    if (ch.readyState === 'open') { try { ch.close(); } catch { /* уже закрыт */ } }
  }

  function handleChannel(ch) {
    // Лимит «1 терминал на машину»: повторное открытие честно отклоняется.
    if (active) {
      try { ch.send(JSON.stringify({ type: 'error', code: 'term-busy' })); } catch { /* не уйдёт — закрываем */ }
      try { ch.close(); } catch { /* уже закрыт */ }
      return false;
    }
    let term = null;
    let opened = false;

    const send = (obj) => { try { ch.send(JSON.stringify(obj)); } catch { /* канал умирает — exit догонит release */ } };

    function openTerm() {
      if (opened) return; // повторный onopen того же канала не переоткрывает
      opened = true;
      const shell = resolveShell(platform, { consoleUser, uid });
      try {
        term = makeTerm({ shell, cols: 80, rows: 24 });
      } catch {
        send({ type: 'error', code: 'spawn-failed' });
        try { ch.close(); } catch { /* уже закрыт */ }
        return;
      }
      active = slot;
      slot.term = term;
      notify(true);
      // Честная пометка контекста исполнения (R09.1): SYSTEM/пользователь/служба.
      send({ type: 'opened', context: shell.context });
      // Реплей кольца кусками: оператор видит хвост вывода после переподключения.
      const buf = term.buffer();
      for (let i = 0; i < buf.length; i += TERM_REPLAY_CHUNK) {
        send({ type: 'out', data: buf.slice(i, i + TERM_REPLAY_CHUNK) });
      }
      term.onData((data) => send({ type: 'out', data }));
      term.onExit((info) => {
        if (active === slot) {
          active = null;
          notify(false);
          send({ type: 'exit', reason: info?.reason ?? 'exit' });
          if (ch.readyState === 'open') { try { ch.close(); } catch { /* уже закрыт */ } }
        }
      });
    }

    const slot = { term: null, ch };
    ch.onopen = openTerm;
    ch.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; } // не-JSON игнорируется (allowlist)
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'in' && term) {
        term.write(typeof msg.data === 'string' ? msg.data.slice(0, TERM_MAX_MESSAGE) : '');
      } else if (msg.type === 'resize' && term) {
        term.resize(msg.cols, msg.rows);
      } else if (msg.type === 'close') {
        release(false);
      }
      // прочие типы не проходят allowlist
    };
    ch.onclose = () => release(false);
    return true;
  }

  return {
    handleChannel,
    isActive: () => active != null,
    // Завершение сеанса/остановка агента убивает живой терминал.
    close: () => release(true),
  };
}

// rejectTermChannel — см. ./term-protocol.mjs (реэкспортирован выше:
// интерфейс term.mjs заморожен, рендерер импортирует чистый модуль напрямую).
