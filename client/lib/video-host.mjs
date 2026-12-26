// Хост видео-хелпера (ADR 0027, v0.6): запуск enotdesk-video в консольном
// сеансе (createSessionSpawner), подключение к named pipe, двоичный протокол
// [u32 LE magic 'ENOT'][u8 type][u32 LE len][payload] — type 0=hello(токен),
// 1=frame(jpeg), 2=status(json), 3=command(json). Хост честно деградирует:
// нет хелпера/сеанса/пайпа — статус с причиной, machine-сеанс живёт без видео.
// net/spawner/killer инъекцией — юнит-тесты без Electron и без сети.
import crypto from 'node:crypto';

export const PIPE_NAME = '\\\\.\\pipe\\enotdesk-video';
export const FRAME_MAGIC = 0x454e4f54; // 'ENOT' little-endian
export const MSG = Object.freeze({ HELLO: 0, FRAME: 1, STATUS: 2, COMMAND: 3 });
const HEADER = 9; // 4 magic + 1 type + 4 len
const CONNECT_TIMEOUT_MS = 4000;
const CONNECT_RETRIES = 3;
// После stop() хелпер выходит сам за десятки-сотни миллисекунд (reader замечает
// обрыв пайпа опросом за 30 мс, цикл захвата — на следующем кадре, отпускание
// нажатого — сразу). Запас на загруженной машине; дольше держать служебный
// процесс SYSTEM в консольном сеансе смысла нет.
const STOP_GRACE_MS = 1500;
const MAX_FRAME_BYTES = 6 * 1024 * 1024; // 720p JPEG много меньше; больше — протокол сломан

export function encodeMessage(type, payload = Buffer.alloc(0)) {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const head = Buffer.alloc(HEADER);
  head.writeUInt32LE(FRAME_MAGIC, 0);
  head.writeUInt8(type, 4);
  head.writeUInt32LE(body.length, 5);
  return Buffer.concat([head, body]);
}

// Дозреватель потока в сообщения: feed(chunk) → [{type, payload}]; мусорный
// magic или гигантский len — честная ошибка протокола (сброс буфера).
export function createFrameReader() {
  let buf = Buffer.alloc(0);
  return {
    feed(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const out = [];
      for (;;) {
        if (buf.length < HEADER) return out;
        const magic = buf.readUInt32LE(0);
        if (magic !== FRAME_MAGIC) {
          const e = new Error('bad-magic');
          e.code = 'EPROTO';
          buf = Buffer.alloc(0);
          throw e;
        }
        const type = buf.readUInt8(4);
        const len = buf.readUInt32LE(5);
        if (len > MAX_FRAME_BYTES) {
          const e = new Error('frame-too-large');
          e.code = 'EPROTO';
          buf = Buffer.alloc(0);
          throw e;
        }
        if (buf.length < HEADER + len) return out;
        out.push({ type, payload: buf.subarray(HEADER, HEADER + len) });
        buf = buf.subarray(HEADER + len);
      }
    },
  };
}

export function createVideoHost({
  // pipeName: null → своё случайное имя на КАЖДЫЙ start() (ревью безопасности
  // 22.10, P1-1: фиксированное имя мог заранее занять локальный пользователь —
  // pipe squatting); явное значение — только для юнит-тестов с инъекциями.
  spawner, netFactory, killer = null, pipeName = null,
  exePath, commandLine,
  // null → свежий токен на КАЖДЫЙ start() (аудит 15.10 P2-2: токен обязан быть
  // одноразовым — переиспользуемый argv-токен живёт вечно); явное значение —
  // только для юнит-тестов с инъекциями.
  token = null,
  log = console,
  onFrame = () => {}, onStatus = () => {},
  connectTimeoutMs = CONNECT_TIMEOUT_MS, connectRetries = CONNECT_RETRIES,
  // Сколько после stop() хелперу дают выйти самому, прежде чем его убьют (см. stop).
  stopGraceMs = STOP_GRACE_MS,
} = {}) {
  let state = 'off'; // off|spawning|connecting|running|error
  let sock = null;
  let pid = null;
  let stopped = true;
  let spawnGen = 0;
  let activeToken = null;
  let activePipe = null;
  let pendingKill = null; // { socket, pid, timer, resolve }: taskkill, отложенный до выхода хелпера
  const setStatus = (s, extra) => {
    state = s;
    try { onStatus({ state, ...extra }); } catch { /* потребитель не роняет хост */ }
  };
  const killHelper = (helperPid) => {
    if (helperPid == null) return;
    try { killer?.(helperPid); } catch (e) { log.warn?.(`video-host: kill ${helperPid} (${e?.message ?? e})`); }
  };
  // Отложенный taskkill исполнить сейчас (таймер истёк или канал уже не донёс).
  const killPending = (pending) => {
    try { pending.socket.destroy(); } catch { /* уже мёртв */ }
    killHelper(pending.pid);
    pending.resolve();
  };

  function connectPipe(attempt) {
    if (stopped) return;
    const socket = netFactory(activePipe);
    const timer = setTimeout(() => {
      try { socket.destroy(); } catch { /* уже мёртв */ }
      retryOr('connect-timeout');
    }, connectTimeoutMs);
    const fail = (reason) => {
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* уже мёртв */ }
      retryOr(reason);
    };
    const retryOr = (reason) => {
      if (stopped) return;
      if (attempt + 1 < connectRetries) {
        setTimeout(() => connectPipe(attempt + 1), 400);
        return;
      }
      sock = null;
      setStatus('error', { reason: `pipe-${reason}` });
    };
    socket.on('connect', () => {
      if (stopped) { socket.destroy(); return; }
      clearTimeout(timer);
      sock = socket;
      // Первый кадр в пайп — hello с одноразовым токеном (хелпер ждёт его,
      // чужой клиент без токена отбрасывается).
      socket.write(encodeMessage(MSG.HELLO, activeToken));
      setStatus('running');
    });
    const reader = createFrameReader();
    socket.on('data', (chunk) => {
      let msgs;
      try { msgs = reader.feed(chunk); } catch (e) {
        log.warn?.(`video-host: протокол хелпера сломан (${e.message})`);
        fail('protocol');
        return;
      }
      for (const m of msgs) {
        if (m.type === MSG.FRAME) onFrame(m.payload);
        else if (m.type === MSG.STATUS) {
          let st;
          try { st = JSON.parse(m.payload.toString('utf8')); } catch { st = null; }
          if (st) onStatus({ state, helper: st });
        }
      }
    });
    socket.on('error', () => fail('error'));
    socket.on('close', () => {
      clearTimeout(timer);
      // Разрыв сообщаем только для активного сокета: попытки, упавшие на
      // connect/error, никогда не становились sock и уже отчитались сами.
      if (sock === socket) {
        sock = null;
        if (!stopped) setStatus('error', { reason: 'pipe-closed' });
      }
    });
  }

  return {
    get state() { return state; },
    get pid() { return pid; },
    async start() {
      if (!stopped) return;
      stopped = false;
      const myGen = ++spawnGen;
      setStatus('spawning');
      // Токен и argv строятся на каждый спавн (аудит 15.10 P2-2): argv хелпера
      // виден процессам того же пользователя, вечный токен = накопленный риск.
      activeToken = token ?? crypto.randomBytes(16).toString('hex');
      activePipe = pipeName ?? `${PIPE_NAME}-${crypto.randomBytes(16).toString('hex')}`;
      const cl = commandLine ?? `"${exePath}" --token ${activeToken} --pipe ${activePipe}`;
      const r = await spawner.spawnInConsoleSession({ exePath, commandLine: cl });
      if (stopped || myGen !== spawnGen) {
        if (r.ok && r.pid != null) killHelper(r.pid);
        return;
      }
      if (!r.ok) {
        stopped = true;
        pid = null;
        setStatus('error', { reason: `spawn-${r.reason}` });
        return;
      }
      pid = r.pid;
      // ADR 0036 (ревью 22.10, P2-4): фактический токен хелпера в журнал службы —
      // откат SYSTEM → пользователь иначе молча отрезал бы экран входа и UAC.
      if (r.token) log.warn?.(`video-host: helper token=${r.token}`);
      connectPipe(0);
    },
    // Команда хелперу (input/wake/sleep/quality); не-running — false, не фейк.
    // Без записи в журнал: на каждый ввод приходят десятки команд в секунду,
    // поток предупреждений глушит настоящие (волна 1.0.1).
    sendCommand(obj) {
      const ok = state === 'running' && !!sock;
      if (!ok) return false;
      try { sock.write(encodeMessage(MSG.COMMAND, JSON.stringify(obj))); return true; }
      catch { return false; }
    },
    // Возвращает промис, который сбудется, когда хелпер ушёл (сам или через
    // taskkill), либо null, если останавливать было нечего. Служба дожидается
    // его перед выходом (client/main.mjs, before-quit агента).
    stop() {
      if (stopped) return null;
      stopped = true;
      spawnGen += 1;
      const helperPid = pid;
      let gone = null;
      if (state === 'running' && sock) {
        const s = sock;
        // Конец сеанса: нажатое оператором отпускается (R5-01), дисплей
        // возвращается (privacy). Обе команды обязаны доехать ДО разрыва:
        // sock.destroy() отбрасывает незаписанные данные, поэтому пишем через
        // end() и не трогаем сокет, пока хелпер не закроет свой конец.
        const bye = Buffer.concat([
          encodeMessage(MSG.COMMAND, JSON.stringify({ cmd: 'block-input', enabled: false })),
          encodeMessage(MSG.COMMAND, JSON.stringify({ cmd: 'release' })),
          encodeMessage(MSG.COMMAND, JSON.stringify({ cmd: 'wake' })),
        ]);
        // Хелпер выходит сам, когда клиент ушёл (P2-3 ревью 22.10), и перед
        // выходом отпускает нажатое (R5-01). taskkill не гонится с ним
        // наперегонки (R5-02: wake терялся, когда taskkill успевал раньше):
        // убиваем только того, кто не ушёл за stopGraceMs. Пока пайп открыт,
        // процесс с этим pid жив — pid не подлежит повторному использованию,
        // и убийство не попадёт в чужой процесс.
        gone = new Promise((resolve) => {
          const pending = { socket: s, pid: helperPid, timer: null, resolve };
          pending.timer = setTimeout(() => { if (pendingKill === pending) killPending(pending); }, stopGraceMs);
          pending.timer.unref?.();
          pendingKill = pending;
        });
        s.once('close', () => {
          const pending = pendingKill;
          if (pending?.socket !== s) return;
          pendingKill = null; // хелпер ушёл сам — убивать некого
          clearTimeout(pending.timer);
          pending.resolve();
        });
        try {
          s.end(bye);
        } catch {
          const pending = pendingKill;
          if (pending?.socket === s) { pendingKill = null; killPending(pending); }
        }
      } else {
        try { sock?.destroy(); } catch { /* уже мёртв */ }
        killHelper(helperPid);
      }
      sock = null;
      pid = null;
      setStatus('off');
      return gone;
    },
  };
}
