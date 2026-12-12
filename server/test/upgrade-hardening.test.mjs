import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startServer, api, adminLogin, wsConnect, wsAuth } from './util.mjs';

// Ревью 11.12 SRV-01/SRV-02: сервер не должен умирать от сырого мусора —
// кривой Upgrade-запрос и кадр null после аутентификации.

function rawUpgrade(port, request) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    const done = () => { sock.destroy(); resolve(); };
    sock.on('connect', () => sock.write(request));
    sock.on('close', done);
    sock.on('error', done);
    // подстраховка: даже если сервер не порвал соединение, тест не висит
    const timer = setTimeout(done, 2000);
    sock.on('close', () => clearTimeout(timer));
  });
}

test('SRV-01: сырой Upgrade с кривым Host (Host: [) не роняет сервер', async (t) => {
  const { base, port } = await startServer(t);
  await rawUpgrade(port, 'GET /signal HTTP/1.1\r\nHost: [\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  const health = await api(base, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
});

test('SRV-01: сырой Upgrade с кривым путём (GET //[]) не роняет сервер', async (t) => {
  const { base, port } = await startServer(t);
  await rawUpgrade(port, 'GET //[] HTTP/1.1\r\nHost: example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  const health = await api(base, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
});

test('SRV-01: нормальный WS после сырого мусора работает', async (t) => {
  const { base, port } = await startServer(t);
  await rawUpgrade(port, 'GET //[] HTTP/1.1\r\nHost: example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  const reg = await api(base, 'POST', '/sessions');
  assert.equal(reg.status, 201);
  const host = wsConnect(port);
  const ready = await wsAuth(host, { type: 'auth', role: 'host', sessionId: reg.json.sessionId, token: reg.json.hostToken });
  assert.equal(ready.role, 'host');
  assert.equal(ready.state, 'waiting');
  host.close();
});

test('SRV-02: кадр null после аутентификации — error bad_message, сервер жив', async (t) => {
  const { base, port } = await startServer(t);
  const reg = await api(base, 'POST', '/sessions');
  assert.equal(reg.status, 201);
  const host = wsConnect(port);
  const ready = await wsAuth(host, { type: 'auth', role: 'host', sessionId: reg.json.sessionId, token: reg.json.hostToken });
  assert.equal(ready.state, 'waiting');

  host.send('null'); // JSON.parse → null: раньше падал TypeError в handleMessage
  const err = await host.wait((m) => m.type === 'error' && m.code === 'bad_message');
  assert.equal(err.code, 'bad_message');
  // сокет открыт и продолжает работать
  const hbP = host.wait((m) => m.type === 'heartbeat');
  host.send(JSON.stringify({ type: 'heartbeat' }));
  assert.equal((await hbP).type, 'heartbeat');
  const health = await api(base, 'GET', '/health');
  assert.equal(health.json.ok, true);
});

test('SRV-02: кадр-число после аутентификации — error bad_message, не крэш', async (t) => {
  const { base, port } = await startServer(t);
  const reg = await api(base, 'POST', '/sessions');
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId: reg.json.sessionId, token: reg.json.hostToken });
  host.send('42');
  const err = await host.wait((m) => m.type === 'error' && m.code === 'bad_message');
  assert.equal(err.code, 'bad_message');
  host.close();
});

test('SRV-04: флуд heartbeat чередующимся termActive закрывается и не пишет пачки аудита', async (t) => {
  const { base, port, dbPath } = await startServer(t);
  const admin = await adminLogin(dbPath, base);
  const reg = await api(base, 'POST', '/sessions');
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId: reg.json.sessionId, token: reg.json.hostToken });
  // бюджет при heartbeatMs=200 (тестовый старт): max(30, ceil(10000/200)*4) = 200.
  // Флуд из 400 кадров: бюджет закрывает сокет на 201-м, дальше писать нельзя.
  for (let i = 0; i < 400; i++) {
    host.send(JSON.stringify({ type: 'heartbeat', termActive: i % 2 === 0 }));
  }
  const code = await host.closeCode();
  assert.equal(code, 1008);
  // аудит ограничен бюджетом: запись максимум на каждый обработанный кадр (≤200),
  // а не на каждый из 400 посланных
  const audit = await api(base, 'GET', '/audit?limit=500', { token: admin.token });
  const termRows = audit.json.items.filter((a) => a.action === 'term.open' || a.action === 'term.close');
  assert.ok(termRows.length <= 250, `аудита терминала не больше бюджета сокета, а не ${termRows.length}`);
  const health = await api(base, 'GET', '/health');
  assert.equal(health.json.ok, true);
});
