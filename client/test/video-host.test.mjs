// video-host (ADR 0027 v0.6): протокол pipe, жизненный цикл хелпера, деградации.
// Фейковые spawner/net/killer — без Electron и без сети.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createVideoHost, createFrameReader, encodeMessage,
  FRAME_MAGIC, MSG, PIPE_NAME,
} from '../lib/video-host.mjs';

test('encodeMessage/FrameReader: фрейм проходит круг, мусор — честная EPROTO', () => {
  const payload = Buffer.from('jpeg-bytes');
  const wire = encodeMessage(MSG.FRAME, payload);
  assert.equal(wire.readUInt32LE(0), FRAME_MAGIC);
  const r = createFrameReader();
  // частичная доставка: заголовок без тела ничего не выдаёт
  assert.deepEqual(r.feed(wire.subarray(0, 4)), []);
  const msgs = r.feed(wire.subarray(4));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].type, MSG.FRAME);
  assert.deepEqual([...msgs[0].payload], [...payload]);
  // два сообщения в одном чанке
  const two = r.feed(Buffer.concat([encodeMessage(MSG.COMMAND, '{}'), encodeMessage(MSG.HELLO, 'tok')]));
  assert.deepEqual(two.map((m) => m.type), [MSG.COMMAND, MSG.HELLO]);
  // мусорный magic
  const garbage = Buffer.from('not-a-frame-not-at-all-long-enough');
  assert.throws(() => r.feed(garbage), (e) => e.code === 'EPROTO');
});

test('сцена спавн-отказа: честный статус, pipe не открывается', async () => {
  const frames = [];
  const statuses = [];
  const host = createVideoHost({
    spawner: { spawnInConsoleSession: async () => ({ ok: false, reason: 'no-active-session' }) },
    netFactory: () => { throw new Error('не должен вызываться'); },
    exePath: 'helper.exe', commandLine: 'helper.exe', token: 't',
    onFrame: (f) => frames.push(f), onStatus: (s) => statuses.push(s),
  });
  await host.start();
  assert.equal(host.state, 'error');
  assert.deepEqual(statuses, [{ state: 'spawning' }, { state: 'error', reason: 'spawn-no-active-session' }]);
  assert.equal(host.sendCommand({ cmd: 'wake' }), false, 'команда в неработающий хост — false, не фейк');
});

function fakeServer({ onSocket = null, delayMs = 0 } = {}) {
  const sockets = [];
  return {
    sockets,
    netFactory: () => {
      const s = {
        destroyed: false,
        written: [],
        handlers: {},
        onceHandlers: {},
        write(b) { this.written.push(b); },
        end(b, cb) { if (b) this.written.push(b); this.ended = true; cb?.(); },
        destroy() { this.destroyed = true; this.handlers.close?.(); },
        on(ev, fn) { this.handlers[ev] = fn; },
        once(ev, fn) { this.onceHandlers[ev] = fn; },
        emit(ev, ...a) {
          this.handlers[ev]?.(...a);
          const once = this.onceHandlers[ev];
          if (once) { delete this.onceHandlers[ev]; once(...a); }
        },
      };
      sockets.push(s);
      if (onSocket) onSocket(s);
      else setTimeout(() => s.emit('connect'), delayMs);
      return s;
    },
  };
}

test('happy path: hello с токеном, фреймы и статусы доходят, команды уходят', async () => {
  const frames = [];
  const statuses = [];
  const server = fakeServer();
  const host = createVideoHost({
    spawner: { spawnInConsoleSession: async () => ({ ok: true, pid: 777 }) },
    netFactory: server.netFactory,
    exePath: 'helper.exe', commandLine: 'helper.exe', token: 'tok123',
    onFrame: (f) => frames.push(f), onStatus: (s) => statuses.push(s),
  });
  await host.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(server.sockets.length, 1);
  const s = server.sockets[0];
  // hello ушёл первым байтом с токеном
  const hello = s.written[0];
  assert.equal(hello.readUInt8(4), MSG.HELLO);
  assert.equal(hello.subarray(9).toString('utf8'), 'tok123');
  assert.equal(host.state, 'running');

  // хелпер шлёт кадр + статус одним чанком
  const frame = encodeMessage(MSG.FRAME, Buffer.from([1, 2, 3]));
  const status = encodeMessage(MSG.STATUS, JSON.stringify({ fps: 24 }));
  s.emit('data', Buffer.concat([frame, status]));
  assert.deepEqual([...frames[0]], [1, 2, 3]);
  assert.deepEqual(statuses.at(-1), { state: 'running', helper: { fps: 24 } });

  // команда уходит в pipe
  assert.equal(host.sendCommand({ cmd: 'mouse', x: 0.5, y: 0.5 }), true);
  const cmd = s.written.at(-1);
  assert.equal(cmd.readUInt8(4), MSG.COMMAND);
  assert.deepEqual(JSON.parse(cmd.subarray(9).toString('utf8')), { cmd: 'mouse', x: 0.5, y: 0.5 });
  assert.equal(host.pid, 777);
});

test('пайп не поднялся за ретраи — честный error pipe-error; stop() убивает хелпера', async () => {
  const kills = [];
  const statuses = [];
  const sockets = [];
  const host = createVideoHost({
    spawner: { spawnInConsoleSession: async () => ({ ok: true, pid: 55 }) },
    netFactory: () => {
      const s = { destroyed: false, written: [], handlers: {}, write(b) { this.written.push(b); }, destroy() { this.destroyed = true; this.handlers.close?.(); }, on(ev, fn) { this.handlers[ev] = fn; }, emit(ev, ...a) { this.handlers[ev]?.(...a); } };
      sockets.push(s);
      return s;
    },
    killer: (pid) => kills.push(pid),
    exePath: 'helper.exe', commandLine: 'helper.exe', token: 't',
    onStatus: (st) => statuses.push(st),
    connectRetries: 2, connectTimeoutMs: 200,
  });
  await host.start();
  assert.equal(sockets.length, 1, 'первая попытка сразу');
  sockets[0].emit('error', new Error('refused')); // → ретрай через 400 мс
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(sockets.length, 2, 'вторая попытка после ретрая');
  sockets[1].emit('error', new Error('refused')); // ретраи исчерпаны
  await new Promise((r) => setImmediate(r));
  assert.equal(host.state, 'error');
  assert.equal(statuses.at(-1).reason, 'pipe-error');

  await host.start(); // повторный start на ошибочном хосте — no-op (не второй спавн)
  assert.equal(sockets.length, 2, 'новых попыток нет');
  host.stop();
  assert.deepEqual(kills, [55], 'хелпер убит по pid');
  assert.equal(host.state, 'off');
  assert.equal(host.stop(), null, 'повторный stop — останавливать нечего');
});

// R5-01/R5-02 (ревью 20.12). Раньше stop() в тот же тик ставил wake в очередь и
// вызывал taskkill: хелпер погибал, не прочитав последних команд, а нажатые
// оператором клавиши и кнопки оставались зажатыми у консольного пользователя.
function liveHelper({ killer, stopGraceMs } = {}) {
  const order = [];
  const server = fakeServer();
  const host = createVideoHost({
    spawner: { spawnInConsoleSession: async () => ({ ok: true, pid: 9 }) },
    netFactory: (name) => {
      const s = server.netFactory(name);
      const end = s.end.bind(s);
      s.end = (b, cb) => { order.push('end'); end(b, cb); };
      return s;
    },
    killer: (pid) => { order.push('kill'); killer?.(pid); },
    exePath: 'helper.exe', commandLine: 'helper.exe', token: 't',
    stopGraceMs,
  });
  return { order, server, host, connect: async () => {
    // ждём коннекта: команды уходят только через живой pipe (fakeServer коннектит
    // через setTimeout 0 — под полной сьютой он приходит позже setImmediate)
    await host.start();
    for (let i = 0; i < 50 && host.state !== 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(host.state, 'running');
  } };
}

test('stop на живом хелпере: release и wake уходят в пайп; закрывший свой конец хелпер не убивается', async () => {
  const kills = [];
  const { order, server, host, connect } = liveHelper({ killer: (pid) => kills.push(pid) });
  await connect();
  const gone = host.stop();
  assert.ok(gone instanceof Promise, 'stop() возвращает промис, пока хелпер уходит');
  const bye = server.sockets[0].written.at(-1);
  const cmds = createFrameReader().feed(bye).map((m) => JSON.parse(m.payload.toString('utf8')));
  assert.deepEqual(cmds, [{ cmd: 'block-input', enabled: false }, { cmd: 'release' }, { cmd: 'wake' }], 'ввод разблокируется, нажатое отпускается, дисплей возвращается — одной записью до разрыва');
  assert.deepEqual(kills, [], 'сразу после stop() убийства нет');
  assert.equal(host.state, 'off');
  assert.equal(host.stop(), null, 'повторный stop — останавливать нечего');
  // хелпер вышел сам и закрыл свой конец пайпа
  server.sockets[0].emit('close');
  await gone;
  assert.deepEqual(kills, [], 'ушедший сам хелпер не убивается: pid не занят повторно, taskkill не нужен');
  assert.deepEqual(order, ['end']);
});

test('stop: хелпер не вышел за отведённое время — taskkill по pid после записи, промис stop() сбудется', async () => {
  const kills = [];
  const { order, server, host, connect } = liveHelper({ killer: (pid) => kills.push(pid), stopGraceMs: 30 });
  await connect();
  const gone = host.stop();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(kills, [], 'до истечения отсрочки хелпера не трогают');
  await gone;
  assert.deepEqual(kills, [9], 'не вышедший сам хелпер убит по pid');
  assert.deepEqual(order, ['end', 'kill'], 'запись идёт до убийства (R5-02)');
  assert.equal(server.sockets[0].destroyed, true, 'сокет закрыт');
});

test('обрыв pipe посреди работы — статус error pipe-closed (оператору честно)', async () => {
  const statuses = [];
  const server = fakeServer();
  const host = createVideoHost({
    spawner: { spawnInConsoleSession: async () => ({ ok: true, pid: 4 }) },
    netFactory: server.netFactory,
    exePath: 'helper.exe', commandLine: 'helper.exe', token: 't',
    onStatus: (s) => statuses.push(s),
  });
  await host.start();
  // ждём фактического коннекта (fakeServer коннектит через setTimeout 0)
  for (let i = 0; i < 50 && host.state !== 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(host.state, 'running');
  server.sockets[0].emit('close');
  assert.equal(host.state, 'error');
  assert.equal(statuses.at(-1).reason, 'pipe-closed');
});

test('PIPE_NAME — формат Windows named pipe', () => {
  assert.ok(PIPE_NAME.startsWith('\\\\.\\pipe\\'));
});

// Ревью безопасности 22.10 (P1-1): фиксированное имя пайпа мог заранее занять
// локальный пользователь (pipe squatting). Теперь имя своё на каждый start(),
// хелпер получает его в --pipe, служба подключается именно к нему.
test('имя пайпа случайное на каждый запуск и уходит хелперу в --pipe', async () => {
  const spawned = [];
  const connected = [];
  const host = createVideoHost({
    spawner: { spawnInConsoleSession: async ({ commandLine }) => { spawned.push(commandLine); return { ok: true, pid: 1 }; } },
    netFactory: (name) => {
      connected.push(name);
      const ee = new EventEmitter();
      ee.destroy = () => {}; ee.write = () => true;
      return ee;
    },
    exePath: 'C:\\Program Files\\EnotDesk\\resources\\enotdesk-video.exe',
    connectTimeoutMs: 10, connectRetries: 1,
  });
  await host.start(); host.stop();
  await host.start(); host.stop();
  assert.equal(spawned.length, 2);
  const pipes = spawned.map((cl) => cl.match(/--pipe (\S+)/)?.[1]);
  for (const p of pipes) assert.match(p, /^\\\\\.\\pipe\\enotdesk-video-[0-9a-f]{32}$/);
  assert.notEqual(pipes[0], pipes[1], 'у каждого запуска своё имя');
  assert.deepEqual(connected, pipes, 'служба подключается к тому имени, что передала хелперу');
  assert.match(spawned[0], /^"C:\\Program Files\\EnotDesk\\resources\\enotdesk-video\.exe" --token [0-9a-f]{32} --pipe /);
  assert.ok(!pipes.includes(PIPE_NAME), 'фиксированное имя больше не используется');
});
