import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSignalClient, PONG_WAIT_MS } from '../lib/signal.mjs';

// Ревью 20.12 (R3-02): «тихо мёртвый» сигналинг. При обрыве пути без FIN/RST сокет
// не даёт close-события минутами: heartbeat уходил в буфер ОС, ворота ввода в main
// оставались открытыми после того, как сервер уже завершил сеанс по грейсу.
// Теперь heartbeat шлёт протокольный ping, pong снимает ожидание, а вызывающий
// (main хоста, агент) видит alive() === false и разрывает соединение сам.

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 0;
    this.sent = [];
    this.pings = 0;
    this.terminated = false;
  }
  serverReady() {
    this.readyState = 1;
    this.emit('open');
    this.emit('message', Buffer.from(JSON.stringify({ type: 'ready' })));
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  ping() { this.pings += 1; }
  pong() { this.emit('pong'); }
  terminate() { this.terminated = true; this.readyState = 3; this.emit('close', 1006, Buffer.alloc(0)); }
  close() { this.readyState = 3; this.emit('close', 1000, Buffer.alloc(0)); }
}

function clientWithServer() {
  const ws = new FakeWs();
  const client = createSignalClient({ url: 'ws://x', wsFactory: () => ws });
  const opened = client.open({ role: 'host', sessionId: 1, token: 't' });
  ws.serverReady();
  return { ws, client, opened };
}

// Часы теста: мокаем Date с текущим временем (не с нулевой эпохой — 0 служит
// в signal.mjs признаком «неотвеченных ping нет») и двигаем только tick'ом.
function mockClock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return t.mock.timers;
}

test('сигналинг: heartbeat шлёт ping, pong подтверждает жизнь — alive() остаётся истиной', async (t) => {
  const clock = mockClock(t);
  const { ws, client, opened } = clientWithServer();
  await opened;
  assert.equal(client.alive(), true, 'до первого ping соединение считается живым');
  client.heartbeat();
  client.heartbeat();
  assert.equal(ws.pings, 2);
  ws.pong();
  clock.tick(60_000);
  assert.equal(client.alive(), true, 'после pong ожидания нет');
  client.close();
});

test('сигналинг: без pong дольше двух тактов alive() ложен; terminate даёт обычное close-событие', async (t) => {
  const clock = mockClock(t);
  const { ws, client, opened } = clientWithServer();
  await opened;
  const seen = [];
  client.onMessage((m) => seen.push(m.type)); // ready пришёл раньше — слушатель видит только разрыв
  client.heartbeat();
  clock.tick(PONG_WAIT_MS);
  assert.equal(client.alive(), true, 'в пределах порога ещё ждём');
  clock.tick(1);
  assert.equal(client.alive(), false, 'pong не пришёл за PONG_WAIT_MS — соединение мертво');
  client.terminate();
  assert.equal(ws.terminated, true);
  assert.deepEqual(seen, ['socket-closed'], 'разрыв идёт прежним путём — грейс-переподключение и закрытие ворот');
});

test('сигналинг: каждый новый ping без pong продлевает ожидание, а не обнуляет его', async (t) => {
  const clock = mockClock(t);
  const { ws, client, opened } = clientWithServer();
  await opened;
  client.heartbeat();
  clock.tick(5_000);
  client.heartbeat(); // второй такт: pong на первый ping так и не пришёл
  clock.tick(5_000);
  assert.equal(client.alive(), true, '10 с с первого ping — ещё в пороге');
  clock.tick(2_001);
  assert.equal(client.alive(), false, '12 с с первого неотвеченного ping — мертво, а не «ещё 12 с с последнего»');
  assert.equal(ws.pings, 2);
  ws.pong(); // ответ всё-таки пришёл — соединение живо
  assert.equal(client.alive(), true);
  client.close();
});

test('сигналинг: после сна или долгой паузы неотвеченный ping старше порога — соединение мёртвое', async (t) => {
  const clock = mockClock(t);
  const { ws, client, opened } = clientWithServer();
  await opened;
  client.heartbeat();
  clock.tick(5 * 60_000); // машина спала пять минут
  assert.equal(client.alive(), false, 'сервер за это время уже завершил сеанс по грейсу — держать сокет нельзя');
  client.terminate();
  assert.equal(ws.terminated, true);
});

test('сигналинг: сокет без ping() (тестовые подделки, старые реализации) — heartbeat как раньше, alive() истинен', async () => {
  const ws = new FakeWs();
  ws.ping = undefined;
  const client = createSignalClient({ url: 'ws://x', wsFactory: () => ws });
  const opened = client.open({ role: 'host', sessionId: 1, token: 't' });
  ws.serverReady();
  await opened;
  client.heartbeat({ termActive: false });
  assert.deepEqual(ws.sent[1], { type: 'heartbeat', termActive: false });
  assert.equal(client.alive(), true);
  client.close();
});

test('хост и агент разрывают соединение, когда pong нет: оба heartbeat-цикла проверяют alive() перед отправкой', () => {
  const main = readFileSync(path.join(import.meta.dirname, '..', 'main.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const start = main.indexOf('function startHeartbeat() {');
  assert.ok(start > 0, 'main: есть общий startHeartbeat()');
  const beat = main.slice(start, main.indexOf('\n}\n', start));
  assert.match(beat, /if \(!signal\.alive\(\)\) \{[\s\S]*?signal\.terminate\(\);\s*return;\s*\}\s*signal\.heartbeat\(\);/, 'main: мёртвое соединение разрывается, heartbeat не шлётся');
  assert.equal((main.match(/startHeartbeat\(\);/g) ?? []).length, 2, 'оба места запуска heartbeat (подключение и переподключение) идут через startHeartbeat');
  assert.doesNotMatch(main, /setInterval\(\(\) => signal\?\.heartbeat\(\), 5000\)/, 'старый цикл без проверки жизни не остался');
  const agent = readFileSync(path.join(import.meta.dirname, '..', 'lib', 'agent.mjs'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(agent, /if \(!client\.alive\(heartbeatMs \* 2 \+ 2000\)\) \{[\s\S]*?client\.terminate\(\);\s*return;\s*\}\s*client\.heartbeat\(\{/);
});
