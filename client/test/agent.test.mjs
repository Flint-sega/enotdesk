import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createAgent, createAgentApi, createIceServersFetcher, NOTICE_TIMEOUT_SEC } from '../lib/agent.mjs';
import { createNativeInput, inertAdapter } from '../lib/native-input.mjs';
import { validateOutgoingSignal } from '../lib/protocol.mjs';

// Шов §2 (interfaces.md): agent-цикл над фейк-api, фейк-сигналингом и инертным
// адаптером ввода. Никакого Electron и реальной сети: время — маленькие реальные
// интервалы, ожидания backoff — миллисекунды.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ждать условие с дедлайном, а не фиксированный сон: на Windows-раннере таймеры идут
// шагом ~15,6 мс, и двух heartbeat-ов за 30 мс могло не случиться (флейк CI 22.10).
async function until(pred, ms = 2000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) return false;
    await sleep(5);
  }
  return true;
}

function memoryStore() {
  let t = null;
  return {
    load: () => t,
    save: (v) => { t = v; },
    clear: () => { t = null; },
  };
}

function fakeApi(script = {}) {
  const calls = { register: [], session: [], heartbeat: [], heartbeatBodies: [], toastResults: [], decision: [] };
  return {
    calls,
    api: {
      async register(p) { calls.register.push(p); return script.register
        ? script.register(p)
        : { status: 201, body: { machineId: 'm-1', name: p.name, token: 'tok-123' } }; },
      async session(token) { calls.session.push(token); return script.session
        ? script.session(token)
        : { status: 404, body: { error: 'no_session', message: 'Активного сеанса у машины нет' } }; },
      async heartbeat(token, inventory, toastResult) {
        calls.heartbeat.push(token);
        calls.heartbeatBodies.push(inventory);
        calls.toastResults.push(toastResult);
        return script.heartbeat
          ? script.heartbeat(token)
          : { status: 200, body: { ok: true } };
      },
      async decision(p) { calls.decision.push(p); return script.decision
        ? script.decision(p)
        : { status: 200, body: { ok: true } }; },
    },
  };
}

// Фабрика фейк-сигнальных клиентов: open() резолвится 'ready' (или отвергается
// по сценарию), emit() толкает сообщения слушателям, close() рвёт соединение.
function fakeSignalFactory(script = {}) {
  const clients = [];
  const openAuths = [];
  const factory = () => {
    const c = {
      listeners: new Set(),
      heartbeats: 0,
      closed: false,
      sentSignals: [],
      onMessage(cb) { c.listeners.add(cb); return () => c.listeners.delete(cb); },
      heartbeat() { c.heartbeats += 1; },
      // проверка жизни соединения (ping/pong): фейк жив, пока не выставлен c.silent
      // (pong на ping нет); terminate — как обрыв
      alive() { return !c.silent; },
      terminate() { c.terminated = true; c.emit({ type: 'socket-closed', code: 1006, reason: '' }); },
      close() { c.closed = true; },
      emit(msg) { for (const cb of [...c.listeners]) cb(msg); },
      // Исходящие сигналы прогоняются через НАСТОЯЩИЙ валидатор протокола:
      // регресс на форму (agent.mjs слал без конверта {type:'signal', data:…}
      // — живой сеанс 28.09, W-U6/W-U11) теперь ловит тест.
      sendSignal(msg) {
        const v = validateOutgoingSignal(msg);
        if (!v.ok) throw new Error(`invalid outgoing signal (${v.reason})`);
        c.sentSignals.push(msg);
      },
      open(auth) {
        clients.push(c);
        openAuths.push(auth);
        if (script.open) return script.open(c, auth);
        const ready = { type: 'ready', role: 'host', sessionId: auth.sessionId, state: 'pending-consent' };
        c.emit(ready); // реальный клиент эмитит ready и резолвит им open()
        return Promise.resolve(ready);
      },
    };
    return c;
  };
  return { clients, openAuths, factory };
}

test('регистрация по коду: токен оседает в store, машина в waiting, heartbeat идёт', async () => {
  const { calls, api } = fakeApi();
  const store = memoryStore();
  const sig = fakeSignalFactory();
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-1', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  try {
    const started = agent.start({ code: 'CODE-1' });
    assert.equal(started.ok, true);
    await sleep(40);
    assert.deepEqual(calls.register, [{ code: 'CODE-1', name: 'mk-1', os: 'test', version: '9.9' }]);
    assert.equal(store.load(), 'tok-123', 'токен машины сохранён (в main — userData)');
    const st = agent.status();
    assert.equal(st.state, 'waiting');
    assert.equal(st.machineId, 'm-1');
    assert.equal(st.hasToken, true);
    assert.ok(calls.heartbeat.length >= 1, 'машинный heartbeat отправляется');
    assert.ok(calls.heartbeat.every((t) => t === 'tok-123'));
    assert.ok(calls.session.length >= 1, 'опрос /agent/session идёт');
    assert.equal(sig.clients.length, 0, 'без сеанса сигналинг не открывается');
  } finally {
    agent.stop(); // даже при упавшем assert цикл с реальными интервалами обязан остановиться
    await sleep(10);
  }
});

test('claim: коннект host-ролью с машинным токеном, авто-allow по политике сервера, WS-heartbeat', async () => {
  // 200 → sessionId: оператор уже сделал claim, причину/PIN сервер проверил сам
  const { calls, api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 77, state: 'pending-consent', claimId: 'cl-1', operator: { id: 'u1', name: 'Оператор' } } }),
  });
  const sig = fakeSignalFactory();
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk', os: 'test', version: '1', tokenStore: memoryStore(), heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  try {
    agent.start({ code: 'C1' });
    await sleep(30);
    const st = agent.status();
    assert.equal(st.state, 'online');
    assert.equal(st.session?.sessionId, 77);
    assert.deepEqual(sig.openAuths, [{ role: 'host', sessionId: 77, token: 'tok-123' }], 'host-роль аутентифицируется машинным токеном');
    assert.equal(sig.clients[0].heartbeats >= 1, true, 'WS-heartbeat продлевает lease');
    sig.clients[0].emit({ type: 'claim', claimId: 'cl-1', operator: { id: 'u1', name: 'Оператор' } });
    await sleep(20);
    assert.deepEqual(calls.decision, [{ sessionId: 77, token: 'tok-123', claimId: 'cl-1', allow: true }], 'агент подтверждает claim — политика уже проверена сервером');
    // replay approved при переподключении приходит с сервера: ворота — внутренние,
    // а честность ввода проверяет шов input-pipeline; здесь — only cycle.
  } finally {
    agent.stop();
    await sleep(10);
    assert.equal(sig.clients[0]?.closed, true, 'stop() закрывает сигнальный сокет');
  }
});

test('обрыв: зажатый ввод отпускается (end), backoff и переподключение тем же токеном', async () => {
  const nativeCalls = [];
  const nativeSpy = {
    load() { nativeCalls.push('load'); },
    end() { nativeCalls.push('end'); },
    status: () => ({ available: false, platform: 'spy', reason: 'spy', checked: true }),
  };
  const backoffs = [];
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 77, state: 'approved', claimId: 'cl-1' } }),
  });
  const sig = fakeSignalFactory();
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: nativeSpy,
    policy: { tokenStore: memoryStore(), heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40, onBackoff: (ms) => backoffs.push(ms) },
  });
  try {
    agent.start({ code: 'C1' });
    await sleep(30);
    assert.equal(agent.status().state, 'online');
    sig.clients[0].emit({ type: 'approved', claimId: 'cl-1' }); // ворота ввода открыты
    await sleep(10);
    sig.clients[0].emit({ type: 'socket-closed', code: 1006, reason: 'net-drop' }); // обрыв в грейс
    await sleep(80); // backoff 10 мс + переподключение
    const st = agent.status();
    assert.equal(st.state, 'online', 'переподключились после обрыва');
    assert.deepEqual(backoffs, [10], 'одна экспоненциальная задержка 10 мс (10*2^0)');
    assert.equal(sig.openAuths.length, 2, 'повторная аутентификация');
    assert.deepEqual(sig.openAuths[1], { role: 'host', sessionId: 77, token: 'tok-123' }, 'тем же токеном машины (грейс ADR 0013)');
    assert.ok(nativeCalls.includes('end'), 'разрыв отпускает зажатый ввод');
    assert.equal(st.attempt, 0, 'успешный ready сбрасывает счётчик попыток');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('тихо мёртвый сигналинг (ревью 20.12): pong на ping нет — агент сам рвёт соединение и переподключается тем же токеном', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 77, state: 'approved', claimId: 'cl-1' } }),
  });
  const sig = fakeSignalFactory();
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: { load() {}, end() {}, status: () => ({}) },
    policy: { tokenStore: memoryStore(), heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  try {
    agent.start({ code: 'C1' });
    await sleep(30);
    assert.equal(agent.status().state, 'online');
    const first = sig.clients[0];
    const beats = first.heartbeats;
    first.silent = true; // сокет не отвечает на ping дольше порога — close-события нет
    await sleep(80); // такт wsBeat → terminate → обрыв → backoff → переподключение
    assert.equal(first.terminated, true, 'мёртвый сокет разорван агентом, а не ждёт таймаута TCP');
    assert.equal(first.heartbeats, beats, 'heartbeat в мёртвый сокет не шлётся');
    assert.equal(agent.status().state, 'online', 'переподключились');
    assert.equal(sig.openAuths.length, 2, 'повторная аутентификация');
    assert.deepEqual(sig.openAuths[1], { role: 'host', sessionId: 77, token: 'tok-123' }, 'тем же токеном машины');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('не подключаемся вовсе: экспоненциальный backoff растёт и упирается в потолок, повторы бесконечны', async () => {
  const backoffs = [];
  const { calls, api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 77, state: 'pending-consent', claimId: 'cl-1' } }),
  });
  const sig = fakeSignalFactory({ open: () => Promise.reject(new Error('closed 4003 invalid-session')) });
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { tokenStore: memoryStore(), heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40, onBackoff: (ms) => backoffs.push(ms) },
  });
  try {
    agent.start({ code: 'C1' });
    await sleep(150);
    const st = agent.status();
    assert.equal(st.state, 'backoff');
    assert.deepEqual(backoffs.slice(0, 3), [10, 20, 40], '10 → 20 → 40 мс');
    assert.ok(backoffs.every((v) => v <= 40), 'потолок 40 мс не превышен');
    assert.ok(sig.openAuths.length >= 3, 'попытки не прекращаются');
    assert.ok(calls.session.length >= 4, 'poll сеанса продолжается');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('отзыв токена: честный статус revoked, токен стёрт, повторы прекращены', async () => {
  const store = memoryStore();
  const { calls, api } = fakeApi({
    session: () => ({ status: 401, body: { error: 'unauthorized', message: 'Требуется токен машины' } }),
  });
  const agent = createAgent({
    api,
    signal: fakeSignalFactory().factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { tokenStore: store, heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  try {
    agent.start({ code: 'C1' });
    await sleep(40);
    const st = agent.status();
    assert.equal(st.state, 'revoked');
    assert.equal(st.running, false);
    assert.equal(st.hasToken, false, 'токен не хранится после отзыва');
    assert.equal(store.load(), null, 'store очищен');
    assert.ok(typeof st.error === 'string' && st.error.includes('401'), 'в статусе честная причина');
    const seen = calls.session.length;
    await sleep(60);
    assert.equal(calls.session.length, seen, 'после отзыва сервер не долбится');
  } finally {
    agent.stop();
  }
});

test('одноразовый код отклонён: честная ошибка без долбёжки регистрации', async () => {
  // форма тела — НАСТОЯЩИЙ конверт сервера {error:{code,message}}: фейк со строкой
  // `error: 'bad_code'` маскировал печать «[object Object]» вместо кода (ревью v0.4.7)
  const { calls, api } = fakeApi({
    register: () => ({ status: 400, body: { error: { code: 'bad_code', message: 'Код недействителен или уже использован' } } }),
  });
  const store = memoryStore();
  const agent = createAgent({
    api,
    signal: fakeSignalFactory().factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { tokenStore: store, heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  try {
    agent.start({ code: 'USED' });
    await sleep(40);
    const st = agent.status();
    assert.equal(st.state, 'error');
    assert.equal(store.load(), null);
    assert.equal(st.hasToken, false);
    assert.equal(calls.register.length, 1, 'одноразовый код не ретраится — только честная ошибка');
    // из конверта извлекается КОД, а не «[object Object]»
    assert.match(st.error ?? '', /bad_code/);
    assert.ok(!String(st.error).includes('object Object'), 'код ошибки не должен печататься как [object Object]');
  } finally {
    agent.stop();
  }
});

test('старт без кода и без сохранённого токена: честная ошибка, цикл не крутится', async () => {
  const { calls, api } = fakeApi();
  const agent = createAgent({
    api,
    signal: fakeSignalFactory().factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { tokenStore: memoryStore(), heartbeatMs: 10 },
  });
  const started = agent.start({});
  assert.equal(started.ok, true);
  await sleep(30);
  const st = agent.status();
  assert.equal(st.state, 'error');
  assert.equal(st.running, false);
  assert.equal(calls.register.length, 0);
  assert.equal(calls.session.length, 0);
});

test('stop(): останавливает цикл, повторный stop честно отказывает, рестарт возможен', async () => {
  const { calls, api } = fakeApi();
  const store = memoryStore();
  const agent = createAgent({
    api,
    signal: fakeSignalFactory().factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { tokenStore: store, heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  agent.start({ code: 'C1' });
  await sleep(25);
  assert.equal(agent.stop().ok, true);
  assert.equal(agent.status().state, 'stopped');
  assert.equal(agent.stop().ok, false, 'повторный stop — честный отказ');
  const seen = calls.session.length;
  await sleep(30);
  assert.ok(calls.session.length <= seen + 1, 'после stop опрос не продолжается');
  // рестарт: токен уже в store, код не нужен
  assert.equal(agent.start({}).ok, true);
  await sleep(25);
  assert.equal(agent.status().state, 'waiting');
  agent.stop();
  await sleep(10);
});

test('createAgentApi: пути, bearer-токен и тела запросов /agent/* и decision', async () => {
  const reqs = [];
  const fetchImpl = async (url, init) => {
    reqs.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    return { status: 200, json: async () => ({ ok: true }) };
  };
  const api = createAgentApi({ baseUrl: 'http://srv:8080/', fetchImpl });
  await api.register({ code: 'K', name: 'mk', os: 'win', version: '1.2' });
  await api.session('tok-9');
  await api.heartbeat('tok-9');
  await api.rtcConfig('tok-9');
  await api.decision({ sessionId: 77, token: 'tok-9', claimId: 'cl', allow: true });
  assert.deepEqual(reqs.map((r) => [r.method, r.url.replace('http://srv:8080', '')]), [
    ['POST', '/api/v1/agent/register'],
    ['GET', '/api/v1/agent/session'],
    ['POST', '/api/v1/agent/heartbeat'],
    ['GET', '/api/v1/rtc-config'],
    ['POST', '/api/v1/sessions/77/decision'],
  ]);
  assert.deepEqual(reqs[0].body, { code: 'K', name: 'mk', os: 'win', version: '1.2' });
  assert.equal(reqs[0].headers.Authorization, undefined, 'регистрация анонимна по коду');
  assert.equal(reqs[1].headers.Authorization, 'Bearer tok-9');
  assert.equal(reqs[3].headers.Authorization, 'Bearer tok-9', 'rtc-config — с машинным (host-)токеном');
  assert.equal(reqs[3].body, undefined, 'rtc-config — GET без тела');
  assert.deepEqual(reqs[4].body, { claimId: 'cl', allow: true });
});

test('TURN для терминала (R09): createIceServersFetcher — токен из store → iceServers; сбой — честный throw', async () => {
  const servers = [{ urls: ['turn:turn.example:3478'], username: 'u', credential: 'p' }];
  const okApi = { rtcConfig: async () => ({ status: 200, body: { iceServers: servers } }) };

  // happy path: iceServers уходят в хук релея как есть
  assert.deepEqual(await createIceServersFetcher({ api: okApi, tokenLoad: () => 'tok-1' })(), { iceServers: servers });

  // нет токена (не зарегистрирован/отозван) — честный отказ, релей деградирует в []
  await assert.rejects(
    createIceServersFetcher({ api: okApi, tokenLoad: () => null })(),
    /токена машины ещё нет/,
  );
  // не-200 (например, сеанса нет / токен чужой) — честный отказ с кодом
  await assert.rejects(
    createIceServersFetcher({ api: { rtcConfig: async () => ({ status: 401, body: null }) }, tokenLoad: () => 't' })(),
    /HTTP 401/,
  );
  // пустой список — не ошибка: нет TURN на сервере, мост честно [] с причиной
  assert.deepEqual(
    await createIceServersFetcher({ api: { rtcConfig: async () => ({ status: 200, body: { iceServers: [] } }) }, tokenLoad: () => 't' })(),
    { iceServers: [] },
  );
  // неверное тело — честный отказ, а не тихий []
  await assert.rejects(
    createIceServersFetcher({ api: { rtcConfig: async () => ({ status: 200, body: null }) }, tokenLoad: () => 't' })(),
    /неверный ответ/,
  );
  // фабрика проверяет зависимости при сборке
  assert.throws(() => createIceServersFetcher({ api: {}, tokenLoad: () => 't' }), /rtcConfig/);
  assert.throws(() => createIceServersFetcher({ api: okApi }), /tokenLoad/);
});

test('TURN для терминала (R09): зависший rtc-config не держит открытие — дедлайн даёт честный пустой список', async () => {
  // fetch навсегда завис: без дедлайна setRemoteDescription моста не отвисает —
  // offer не уходит и FAIL не приходит
  const hung = { rtcConfig: () => new Promise(() => {}) };
  const started = Date.now();
  assert.deepEqual(
    await createIceServersFetcher({ api: hung, tokenLoad: () => 'tok-1', timeoutMs: 20 })(),
    { iceServers: [], reason: 'ice-config-timeout' },
  );
  assert.ok(Date.now() - started < 5000, 'дедлайн сработал, а не ждал вечно');

  // быстрый ответ успевает раньше дедлайна — дедлайн не перебивает успех
  const fast = { rtcConfig: async () => ({ status: 200, body: { iceServers: [{ urls: ['stun:x'] }] } }) };
  assert.deepEqual(
    await createIceServersFetcher({ api: fast, tokenLoad: () => 'tok-1', timeoutMs: 5000 })(),
    { iceServers: [{ urls: ['stun:x'] }] },
  );
});

test('инвентарь (R06): getInventory уходит с машинным heartbeat; упавший сборщик цикл не рвёт', async () => {
  const { calls, api } = fakeApi();
  const store = memoryStore();
  store.save('tok-inv');
  const sig = fakeSignalFactory();
  const inventory = { os: 'linux', appVersion: '1.0', uptimeSec: 5 };
  let fail = false;
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: {
      tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40,
      getInventory: () => { if (fail) throw new Error('statfs умер'); return inventory; },
    },
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(40);
    assert.ok(calls.heartbeat.length >= 1, 'машинный heartbeat отправляется');
    assert.ok(calls.heartbeatBodies.every((b) => b === inventory), 'инвентарь уходит в каждом heartbeat');

    // сборщик упал — heartbeat продолжается, но без инвентаря (честное отсутствие)
    fail = true;
    const before = calls.heartbeat.length;
    await sleep(40);
    assert.ok(calls.heartbeat.length > before, 'цикл жив после сбоя сборщика');
    assert.equal(agent.status().state, 'waiting', 'состояние не испорчено сбоем сборщика');
    assert.ok(calls.heartbeatBodies.slice(before).every((b) => b === undefined), 'упавший сборщик не подменяет инвентарь');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('проводка TURN (R09): вся цепь — createAgentApi → createIceServersFetcher → хук релея', async () => {
  const reqs = [];
  const servers = [{ urls: ['turn:t:3478'], username: 'u', credential: 'p' }];
  const fetchImpl = async (url, init) => {
    reqs.push({ url: String(url), auth: init.headers.Authorization });
    return { status: 200, json: async () => ({ iceServers: servers }) };
  };
  const api = createAgentApi({ baseUrl: 'http://srv:8080', fetchImpl });
  const tokenStore = memoryStore();
  tokenStore.save('tok-machine');
  // токен берётся из store на момент открытия терминала, не при старте агента
  const fetchIceServers = createIceServersFetcher({ api, tokenLoad: () => tokenStore.load() });
  assert.deepEqual(await fetchIceServers(), { iceServers: servers }, 'iceServers дошли до хука createBridgeRelay');
  assert.deepEqual(reqs, [{ url: 'http://srv:8080/api/v1/rtc-config', auth: 'Bearer tok-machine' }],
    'rtc-config запрошен с машинным (host-)токеном');
  // токен отозван из store — хук честно падает, релей деградирует в []
  tokenStore.clear();
  await assert.rejects(fetchIceServers(), /токена машины ещё нет/);
});

test('проводка TURN (R09): main подключает fetchIceServers к createBridgeRelay и собирает его из tokenStore', () => {
  // createAgentRtc живёт в Electron-main (импорт невозможен) — контракт проводки
  // проверяем по тексту, как контракт-тесты рендерера и web-оператора.
  const main = readFileSync(path.join(import.meta.dirname, '..', 'main.mjs'), 'utf8');
  assert.match(main, /createBridgeRelay\(\{[\s\S]{0,400}?\bfetchIceServers\b,/,
    'createBridgeRelay вызывается с fetchIceServers — иначе ICE_CONFIG не уходит мосту');
  assert.match(main, /createAgentRtc\(\{[\s\S]{0,400}?fetchIceServers\b/);
  assert.match(main, /createIceServersFetcher\(\{[\s\S]{0,200}?tokenStore\.load\(\)/,
    'fetcher собирается с машинным токеном из tokenStore');
});

// ---- сообщение на экран машины (R08): heartbeat-обмен toast ----
// Выбранный путь (без расширения WS-реле): агент забирает запрос полем toast
// в ответе /agent/heartbeat и отвечает toastResult'ом в следующем heartbeat.

test('toast (R08): запрос из heartbeat показывается через notify, результат уезжает один раз', async () => {
  const notifyCalls = [];
  const beats = [
    { status: 200, body: { ok: true, toast: { id: 't-1', text: 'покажите это' } } },
    { status: 200, body: { ok: true } },
    { status: 200, body: { ok: true } },
  ];
  const { calls, api } = fakeApi({
    heartbeat: () => beats.shift() ?? { status: 200, body: { ok: true } },
  });
  const agent = createAgent({
    api,
    signal: fakeSignalFactory().factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    notify: async (text) => { notifyCalls.push(text); return { ok: true }; },
    policy: { tokenStore: memoryStore(), heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  try {
    assert.equal(agent.start({ code: 'C1' }).ok, true);
    assert.ok(await until(() => calls.toastResults.length > 2), 'три heartbeat-а не прошли');
    assert.deepEqual(notifyCalls, ['покажите это'], 'текст дошёл до показчика без изменений');
    assert.equal(calls.toastResults[0], undefined, 'первый heartbeat без результата');
    assert.deepEqual(calls.toastResults[1], { id: 't-1', ok: true }, 'результат уехал следующим heartbeat-ом');
    assert.equal(calls.toastResults[2], undefined, 'результат не повторяется');
    assert.equal(agent.status().state, 'waiting', 'обмен toast не портит состояние агента');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('toast (R08): notify нет/упал — честный отказ вместо молчания', async () => {
  const beats = [
    { status: 200, body: { ok: true, toast: { id: 't-2', text: 'текст' } } },
    { status: 200, body: { ok: true } },
  ];
  const { calls, api } = fakeApi({
    heartbeat: () => beats.shift() ?? { status: 200, body: { ok: true } },
  });
  const agent = createAgent({
    api,
    signal: fakeSignalFactory().factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    // показчика нет — агент всё равно отвечает, чтобы оператор не ждал впустую
    policy: { tokenStore: memoryStore(), heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
  });
  try {
    assert.equal(agent.start({ code: 'C1' }).ok, true);
    assert.ok(await until(() => calls.toastResults.length > 1), 'второй heartbeat не прошёл');
    assert.deepEqual(calls.toastResults[1], { id: 't-2', ok: false, reason: 'notify-unavailable' },
      'без показчика — честный отказ');

    // второй запрос: отказ снова доезжает, цикл жив
    beats.push({ status: 200, body: { ok: true, toast: { id: 't-3', text: 'текст' } } });
    const seen = () => calls.toastResults.filter((r) => r?.id === 't-3');
    assert.ok(await until(() => seen().length > 0), 'отказ по t-3 не дошёл');
    const after = calls.toastResults.length;
    assert.ok(await until(() => calls.toastResults.length >= after + 3), 'heartbeat-ы после отказа не идут');
    assert.equal(seen().length, 1, 'отказ по t-3 уехал один раз');
    assert.deepEqual(seen()[0], { id: 't-3', ok: false, reason: 'notify-unavailable' });
    assert.equal(agent.status().state, 'waiting', 'упавший показчик не рвёт цикл');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('toast (R08): createAgentApi передаёт toastResult третьим аргументом heartbeat-а', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(init.body ? JSON.parse(init.body) : undefined);
    return { status: 200, json: async () => ({ ok: true }) };
  };
  const api = createAgentApi({ baseUrl: 'http://srv:8080', fetchImpl });
  await api.heartbeat('tok-9'); // без всего — тела нет (совместимость со старыми серверами)
  await api.heartbeat('tok-9', { os: 'linux' });
  await api.heartbeat('tok-9', undefined, { id: 't-1', ok: false, reason: 'native-unavailable' });
  assert.deepEqual(bodies, [
    undefined,
    { inventory: { os: 'linux' } },
    { toastResult: { id: 't-1', ok: false, reason: 'native-unavailable' } },
  ]);
});

test('терминальный сигналинг: answer и ICE-candidate уходят в конверте {type:\'signal\', data:…}', async () => {
  // Регресс живого сеанса 28.09: agent.mjs слал sendSignal({description}/{candidate})
  // без конверта — validateOutgoingSignal отбрасывал всё, answer не доходил до
  // оператора, и в unattended-сеансе были мертвы чат/файлы/терминал (W-U6/W-U11).
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 88, state: 'pending-consent', claimId: 'cl-9', operator: { id: 'u1', name: 'Оператор' } } }),
  });
  const store = memoryStore();
  store.save('tok-term');
  const sig = fakeSignalFactory();
  let lastPc = null;
  const fakeRtcFactory = () => {
    lastPc = {
      onicecandidate: null,
      ondatachannel: null,
      async setRemoteDescription(d) { lastPc.remote = d; },
      async createAnswer() { return { type: 'answer', sdp: 'v=0-fake-answer' }; },
      async setLocalDescription(d) { lastPc.localDescription = d; },
      async addIceCandidate(c) { lastPc.iceApplied = [...(lastPc.iceApplied ?? []), c]; },
      close() {},
    };
    return lastPc;
  };
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-term', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: { handleChannel() {}, isActive() { return false; } },
    rtc: fakeRtcFactory,
  });
  try {
    assert.equal(agent.start({}).ok, true, 'старт с токеном из store');
    await sleep(30); // опрос сессии → 200 → сигналинг открывается
    assert.equal(sig.clients.length, 1, 'host-WS открыт');
    const client = sig.clients[0];

    client.emit({ type: 'approved' }); // агент поднимает termPc
    await sleep(10);
    assert.ok(lastPc, 'pc терминала создан по approved');

    // кандидаты оператора ДО оффера буферизуются и применяются при answer-фазе
    client.emit({ type: 'signal', data: { candidate: { candidate: 'candidate:early', sdpMid: '0' } } });
    await sleep(10);
    assert.equal(lastPc.iceApplied?.length ?? 0, 0, 'до remote description прямой addIceCandidate не зовётся');
    assert.ok(!client.sentSignals.some((m) => m.type === 'signal' && m.data?.candidate),
      'буферизованный кандидат не эхом уходит обратно');

    client.emit({ type: 'signal', data: { description: { type: 'offer', sdp: 'v=0-fake-offer' } } });
    await sleep(20);
    assert.equal(lastPc.remote?.sdp, 'v=0-fake-offer', 'оффер принят в setRemoteDescription');
    assert.deepEqual(lastPc.iceApplied?.map((c) => c.candidate), ['candidate:early'],
      'ранний кандидат применён из буфера в answer-фазе');
    const answer = client.sentSignals.find((m) => m.type === 'signal' && m.data?.description?.type === 'answer');
    assert.ok(answer, 'answer ушёл В КОНВЕРТЕ {type:\'signal\', data:…}');
    assert.equal(answer.data.description.sdp, 'v=0-fake-answer');

    // кандидат ПОСЛЕ handshake (тригкл): применяется сразу, а не вечно буферизуется
    // (ревью 28.09: pcLike моста не экспонирует remoteDescription — старая проверка
    // termPc.remoteDescription всегда была falsy и поздние кандидаты терялись)
    client.emit({ type: 'signal', data: { candidate: { candidate: 'candidate:late', sdpMid: '1' } } });
    await sleep(20);
    assert.deepEqual(lastPc.iceApplied?.map((c) => c.candidate), ['candidate:early', 'candidate:late'],
      'поздний кандидат применён сразу по флагу answered');

    lastPc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 2130706431 192.168.0.2 5000 typ host', sdpMid: '0' } });
    const cand = client.sentSignals.find((m) => m.type === 'signal' && m.data?.candidate);
    assert.ok(cand, 'ICE-candidate ушёл В КОНВЕРТЕ');
    assert.equal(cand.data.candidate.sdpMid, '0');

    // и контрольный выстрел: «голый» сигнал обязан падать в валидаторе шима
    assert.throws(() => client.sendSignal({ description: { type: 'answer', sdp: 'x' } }),
      /invalid outgoing signal/, 'без конверта шим теста больше не пропускает');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('machine-сеанс W-U6: каналы chat/file уходят в services, неизвестные закрываются', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 91, state: 'pending-consent', claimId: 'cl-10', operator: { id: 'u1', name: 'Оператор' } } }),
  });
  const store = memoryStore();
  store.save('tok-svc');
  const sig = fakeSignalFactory();
  let lastPc = null;
  const handled = [];
  const closedLabels = [];
  const fakeRtcFactory = () => {
    lastPc = {
      onicecandidate: null,
      ondatachannel: null,
      async setRemoteDescription() {},
      async createAnswer() { return { type: 'answer', sdp: 'v=0-a' }; },
      async setLocalDescription() {},
      async addIceCandidate() {},
      close() {},
    };
    return lastPc;
  };
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-svc', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: { handleChannel() {}, isActive() { return false; } },
    rtc: fakeRtcFactory,
    services: { handleChannel: (label) => { handled.push(label); return label !== 'clip'; } },
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' });
    // W-C2: обработчики pc вешаются при создании слота — по offer оператора
    client.emit({ type: 'signal', data: { description: { type: 'offer', sdp: 'v=0-o' } } });
    await sleep(10);

    const mk = (label) => ({ label, close() { closedLabels.push(label); } });
    lastPc.ondatachannel({ channel: mk('term') });
    lastPc.ondatachannel({ channel: mk('chat') });
    lastPc.ondatachannel({ channel: mk('file') });
    lastPc.ondatachannel({ channel: mk('clip') });
    lastPc.ondatachannel({ channel: mk('garbage') });
    assert.deepEqual(handled, ['chat', 'file', 'clip', 'garbage'], 'services опрошен по каждому не-term каналу');
    assert.deepEqual(closedLabels, ['clip'], 'закрыт только тот, от кого services отказался');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

// ---- W-C4 (волна C): арбитраж ввода machine-сеанса ----

test('W-C4: ввод не-активного оператора не доходит до inputSink; claim/release переключают; grants уходят адресно', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 97, state: 'pending-consent', claimId: 'cl-40' } }),
  });
  const store = memoryStore();
  store.save('tok-wc4');
  const sig = fakeSignalFactory();
  const pcs = new Map();
  const makePc = (op) => ({
    op,
    onicecandidate: null,
    ondatachannel: null,
    async setRemoteDescription(d) { this.remote = d; },
    async createAnswer() { return { type: 'answer', sdp: `v=0-a-${op}` }; },
    async setLocalDescription(d) { this.localDescription = d; },
    async addIceCandidate() {},
    close() { pcs.delete(op); },
  });
  const rtcFactory = () => ({
    getPcLike: (op) => pcs.get(op) ?? (pcs.set(op, makePc(op)), pcs.get(op)),
    closeOp: (op) => pcs.get(op)?.close(),
    ops: () => [...pcs.keys()],
  });
  // фейк-sink ставит onmessage как настоящий (client/lib/agent-input.mjs)
  const sinkGot = [];
  const inputSink = { handleChannel: (gated) => { gated.onmessage = (m) => sinkGot.push(String(m.data)); } };
  const mkInputChannel = () => {
    const ch = {
      label: 'input',
      readyState: 'open',
      onmessage: null,
      sent: [],
      close() { this.readyState = 'closed'; },
    };
    ch.send = (obj) => { ch.sent.push(String(obj)); };
    return ch;
  };
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-wc4', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: fakeTermHost(),
    rtc: rtcFactory,
    inputSink,
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' });
    // оба оператора присоединились и офферили
    client.emit({ type: 'operator-joined', claimId: 'op-a', operator: { name: 'A' } });
    client.emit({ type: 'operator-joined', claimId: 'op-b', operator: { name: 'B' } });
    client.emit({ type: 'signal', from: 'op-a', data: { description: { type: 'offer', sdp: 'v=0-a' } } });
    client.emit({ type: 'signal', from: 'op-b', data: { description: { type: 'offer', sdp: 'v=0-b' } } });
    await sleep(20);
    const chA = mkInputChannel('op-a');
    const chB = mkInputChannel('op-b');
    pcs.get('op-a').ondatachannel({ channel: chA });
    pcs.get('op-b').ondatachannel({ channel: chB });
    const move = JSON.stringify({ type: 'move', x: 0.5, y: 0.5 });

    // первый оператор — авто-активный: его ввод доходит
    chA.onmessage({ data: move });
    assert.deepEqual(sinkGot, [move], 'ввод первого (авто-активного) дошёл до sink');

    // ввод второго отбрасывается ДО sink
    chB.onmessage({ data: move });
    assert.deepEqual(sinkGot, [move], 'ввод не-активного оператора дошёл до sink');

    // claim второго: его ввод пошёл, первого — нет; grants разосланы обоим
    // (берем ПОСЛЕДНИЙ грант: при проводке канала оператору уже сливается
    // начальный input-grant — P3-1 приёмки C+D, итоговое состояние важнее)
    chB.onmessage({ data: JSON.stringify({ type: 'claim-input' }) });
    await sleep(5);
    chB.onmessage({ data: move });
    chA.onmessage({ data: move });
    assert.deepEqual(sinkGot, [move, move], 'после claim op-b только его ввод доходит');
    const grantB = chB.sent.map((x) => JSON.parse(x)).filter((m) => m.type === 'input-grant').at(-1);
    const grantA = chA.sent.map((x) => JSON.parse(x)).filter((m) => m.type === 'input-grant').at(-1);
    assert.deepEqual(grantB, { type: 'input-grant', granted: true }, 'захвативший получил granted:true');
    assert.deepEqual(grantA, { type: 'input-grant', granted: false }, 'бывший активный получил granted:false');

    // release: оба без ввода, следующий берёт сам
    chB.onmessage({ data: JSON.stringify({ type: 'release-input' }) });
    await sleep(5);
    chB.onmessage({ data: move });
    assert.deepEqual(sinkGot, [move, move], 'после release ввод не идёт (без автопередачи)');
    chA.onmessage({ data: JSON.stringify({ type: 'claim-input' }) });
    await sleep(5);
    chA.onmessage({ data: move });
    assert.deepEqual(sinkGot, [move, move, move], 'после явного claim op-a ввод снова идёт');

    // уход активного освобождает ввод (operator-left)
    client.emit({ type: 'operator-left', claimId: 'op-a' });
    await sleep(10);
    chA.onmessage({ data: move }); // канал уже не приедет (pc закрыт), но фильтр обязан молчать
    chB.onmessage({ data: move });
    assert.deepEqual(sinkGot, [move, move, move], 'после operator-left(op-a) ввод op-b не включился сам');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

// ---- R5-01 (ревью 20.12): залипание клавиш в machine-сеансе Windows ----

test('R5-01: путь хелпера — нажатое отпускается, когда управление уходит от оператора или его канал ввода закрылся', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 95, state: 'pending-consent', claimId: 'cl-r5' } }),
  });
  const store = memoryStore();
  store.save('tok-r5');
  const sig = fakeSignalFactory();
  const pcs = new Map();
  const makePc = (op) => ({
    op,
    onicecandidate: null,
    ondatachannel: null,
    async setRemoteDescription(d) { this.remote = d; },
    async createAnswer() { return { type: 'answer', sdp: `v=0-a-${op}` }; },
    async setLocalDescription(d) { this.localDescription = d; },
    async addIceCandidate() {},
    close() { pcs.delete(op); },
  });
  const rtcFactory = () => ({
    getPcLike: (op) => pcs.get(op) ?? (pcs.set(op, makePc(op)), pcs.get(op)),
    closeOp: (op) => pcs.get(op)?.close(),
    ops: () => [...pcs.keys()],
  });
  // как в главном процессе (client/main.mjs) на Windows: без inputSink, ввод
  // машины уходит хелперу; список нажатого ведёт хелпер — агент только просит
  const videoGot = [];
  const releases = [];
  let videoStopped = false;
  const video = {
    start() {},
    stop() { videoStopped = true; },
    handleInputChannel: (ch) => { ch.onmessage = (m) => videoGot.push(String(m.data)); },
    releaseInput: () => { releases.push('release'); },
  };
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-r5', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: fakeTermHost(),
    rtc: rtcFactory,
    video,
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' });
    client.emit({ type: 'operator-joined', claimId: 'op-a', operator: { name: 'A' } });
    client.emit({ type: 'operator-joined', claimId: 'op-b', operator: { name: 'B' } });
    client.emit({ type: 'signal', from: 'op-a', data: { description: { type: 'offer', sdp: 'v=0-a' } } });
    client.emit({ type: 'signal', from: 'op-b', data: { description: { type: 'offer', sdp: 'v=0-b' } } });
    await sleep(20);
    // адаптер канала моста: onclose зовёт релей (markClosed), как настоящий
    const mkInputChannel = () => ({
      label: 'input', readyState: 'open', onmessage: null, onclose: null, sent: [],
      send(obj) { this.sent.push(String(obj)); },
    });
    const chA = mkInputChannel();
    const chB = mkInputChannel();
    pcs.get('op-a').ondatachannel({ channel: chA });
    pcs.get('op-b').ondatachannel({ channel: chB });
    const key = JSON.stringify({ type: 'key', key: 'shift', down: true });

    // первый оператор — авто-активный: его ввод доходит до хелпера, отпускать нечего
    chA.onmessage({ data: key });
    assert.deepEqual(videoGot, [key]);
    assert.deepEqual(releases, [], 'пока управление ни от кого не уходило, отпусканий нет');

    // op-b забрал управление: «up» от op-a уже отфильтруется — хост просит хелпер отпустить
    chB.onmessage({ data: JSON.stringify({ type: 'claim-input' }) });
    assert.deepEqual(releases, ['release'], 'уход управления от активного отпускает нажатое');
    chB.onmessage({ data: key });
    assert.deepEqual(videoGot, [key, key], 'ввод нового активного доходит до хелпера');

    // канал ввода активного оператора закрылся (сеть, вкладка): его «up» не придёт
    chB.onclose();
    assert.deepEqual(releases, ['release', 'release'], 'обрыв канала активного отпускает нажатое');

    // канал неактивного оператора закрывается — нажатого за ним нет, команда не шлётся
    chA.onclose();
    assert.equal(releases.length, 2, 'закрытие канала неактивного оператора отпускание не вызывает');

    // op-a снова взял управление — отпускается нажатое op-b
    chA.onmessage({ data: JSON.stringify({ type: 'claim-input' }) });
    assert.equal(releases.length, 3);
    // «только смотреть» снимает управление
    chA.onmessage({ data: JSON.stringify({ type: 'view-only', on: true }) });
    assert.equal(releases.length, 4);
    // явный отказ от управления
    chB.onmessage({ data: JSON.stringify({ type: 'claim-input' }) });
    chB.onmessage({ data: JSON.stringify({ type: 'release-input' }) });
    assert.equal(releases.length, 5);
    // уход активного оператора
    chB.onmessage({ data: JSON.stringify({ type: 'claim-input' }) });
    client.emit({ type: 'operator-left', claimId: 'op-b' });
    assert.equal(releases.length, 6);

    // конец сеанса: хелпер получает release+wake и возможность выйти (video-host)
    client.emit({ type: 'ended' });
    await sleep(10);
    assert.equal(videoStopped, true, 'хелпер остановлен с сеансом');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

// ---- G2 (волна G, 16.10): автор чата в machine-сеансе ----

test('G2: чат оператора machine-сеанса релеется коллеге с меткой автора (from+name); тост сервиса жив; подделка from перезаписывается', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 98, state: 'pending-consent', claimId: 'cl-50' } }),
  });
  const store = memoryStore();
  store.save('tok-g2');
  const sig = fakeSignalFactory();
  const pcs = new Map();
  const makePc = (op) => ({
    op,
    onicecandidate: null,
    ondatachannel: null,
    async setRemoteDescription(d) { this.remote = d; },
    async createAnswer() { return { type: 'answer', sdp: `v=0-a-${op}` }; },
    async setLocalDescription(d) { this.localDescription = d; },
    async addIceCandidate() {},
    close() { pcs.delete(op); },
  });
  const rtcFactory = () => ({
    getPcLike: (op) => pcs.get(op) ?? (pcs.set(op, makePc(op)), pcs.get(op)),
    closeOp: (op) => pcs.get(op)?.close(),
    ops: () => [...pcs.keys()],
  });
  // сервис как настоящий machine-services.wireChat: onmessage ставится синхронно
  const toasts = [];
  const services = {
    handleChannel(label, ch) {
      if (label !== 'chat') return false;
      ch.onmessage = (m) => { toasts.push(String(m?.data)); };
      return true;
    },
  };
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-g2', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: fakeTermHost(),
    rtc: rtcFactory,
    services,
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' });
    client.emit({ type: 'operator-joined', claimId: 'op-a', operator: { name: 'Анна' } });
    client.emit({ type: 'operator-joined', claimId: 'op-b', operator: { name: 'Борис' } });
    client.emit({ type: 'signal', from: 'op-a', data: { description: { type: 'offer', sdp: 'v=0-a' } } });
    client.emit({ type: 'signal', from: 'op-b', data: { description: { type: 'offer', sdp: 'v=0-b' } } });
    await sleep(20);
    const mkChat = () => ({
      label: 'chat', readyState: 'open', onmessage: null, sent: [],
      send(obj) { this.sent.push(String(obj)); },
      close() { this.readyState = 'closed'; },
    });
    const chA = mkChat();
    const chB = mkChat();
    pcs.get('op-a').ondatachannel({ channel: chA });
    pcs.get('op-b').ondatachannel({ channel: chB });

    const wire1 = JSON.stringify({ type: 'chat', text: 'привет от Анны' });
    chA.onmessage({ data: wire1 });
    assert.deepEqual(chB.sent, [JSON.stringify({ type: 'chat', text: 'привет от Анны', from: 'operator', name: 'Анна' })],
      'сообщение оператора дошло коллеге с меткой автора (G2: from+name)');
    assert.deepEqual(chA.sent, [], 'отправителю не эхаем его же сообщение');
    assert.deepEqual(toasts, [wire1], 'сервисный тост (machine-services) по-прежнему получает сообщение');

    // G2: метку ставит ТОЛЬКО хост — подделка from:'host'/чужого имени в релее
    // перезаписывается реальным автором
    chB.onmessage({ data: JSON.stringify({ type: 'chat', text: 'ответ', from: 'host', name: 'Клиент' }) });
    assert.deepEqual(chA.sent, [JSON.stringify({ type: 'chat', text: 'ответ', from: 'operator', name: 'Борис' })],
      'подделка from/name оператором перезаписывается: автор определяет хост');

    // уход коллеги исключает его чат-канал из релея
    client.emit({ type: 'operator-left', claimId: 'op-b' });
    await sleep(10);
    chA.onmessage({ data: JSON.stringify({ type: 'chat', text: 'ещё' }) });
    assert.equal(chB.sent.length, 1, 'ушедшему коллеге релей не идёт (opChats вычищен)');
    assert.equal(chB.readyState, 'open', 'готовность канала релей не трогает');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

// ---- W-C2 (волна C): N pc в одном мосту машины ----

test('W-C2: два оператора — оба получают адресный answer; operator-left(op1) закрывает только его pc; re-offer op2 жив', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 96, state: 'pending-consent', claimId: 'cl-30' } }),
  });
  const store = memoryStore();
  store.save('tok-wc2');
  const sig = fakeSignalFactory();
  const pcs = new Map(); // op → фейковый pcLike
  const closedOps = [];
  const makePc = (op) => ({
    op,
    onicecandidate: null,
    ondatachannel: null,
    srdCalls: 0,
    async setRemoteDescription(d) { this.srdCalls += 1; this.remote = d; },
    async createAnswer() { return { type: 'answer', sdp: `v=0-answer-${op}` }; },
    async setLocalDescription(d) { this.localDescription = d; },
    async addIceCandidate(c) { this.iceApplied = [...(this.iceApplied ?? []), c]; },
    close() { closedOps.push(op); pcs.delete(op); },
  });
  const rtcFactory = () => ({
    getPcLike: (op) => pcs.get(op) ?? (pcs.set(op, makePc(op)), pcs.get(op)),
    closeOp: (op) => pcs.get(op)?.close(),
    ops: () => [...pcs.keys()],
  });
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-wc2', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: fakeTermHost(),
    rtc: rtcFactory,
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' });
    await sleep(10);

    // ранний ICE op-2 до его offer — буфер per-op, не трогает op-1
    client.emit({ type: 'signal', from: 'op-2', data: { candidate: { candidate: 'candidate:early-2' } } });
    // первый оператор офферит — персональный pc + адресный answer
    client.emit({ type: 'signal', from: 'op-1', data: { description: { type: 'offer', sdp: 'v=0-offer-1' } } });
    await sleep(20);
    const pc1 = pcs.get('op-1');
    assert.ok(pc1, 'pc оператора op-1 создан');
    assert.equal(pc1.remote?.sdp, 'v=0-offer-1');
    let answers = client.sentSignals.filter((m) => m.type === 'signal' && m.data?.description?.type === 'answer');
    assert.equal(answers.length, 1);
    assert.equal(answers[0].to, 'op-1', 'answer адресован op-1');

    // второй оператор офферит — свой pc, свой answer; ранний кандидат применён
    client.emit({ type: 'signal', from: 'op-2', data: { description: { type: 'offer', sdp: 'v=0-offer-2' } } });
    await sleep(20);
    const pc2 = pcs.get('op-2');
    assert.ok(pc2, 'pc оператора op-2 создан');
    answers = client.sentSignals.filter((m) => m.type === 'signal' && m.data?.description?.type === 'answer');
    assert.equal(answers.length, 2);
    assert.equal(answers[1].to, 'op-2', 'answer адресован op-2');
    assert.deepEqual((pc1.iceApplied ?? []).map((c) => c.candidate), [], 'ранний кандидат op-2 не доехал в pc1');
    assert.deepEqual((pc2.iceApplied ?? []).map((c) => c.candidate), ['candidate:early-2'],
      'ранний кандидат op-2 применён из буфера в answer-фазе');

    // op-1 ушёл — его pc закрыт, op-2 продолжает
    client.emit({ type: 'operator-left', claimId: 'op-1' });
    await sleep(10);
    assert.deepEqual(closedOps, ['op-1'], 'закрыт только pc op-1');
    assert.ok(pcs.has('op-2'), 'pc op-2 жив после ухода op-1');

    // терминальный re-offer op-2 работает после ухода op-1
    client.emit({ type: 'signal', from: 'op-2', data: { description: { type: 'offer', sdp: 'v=0-offer-2-re' } } });
    await sleep(20);
    assert.equal(pcs.get('op-2').remote?.sdp, 'v=0-offer-2-re', 're-offer op-2 принят');
    const last = client.sentSignals.filter((m) => m.type === 'signal' && m.data?.description?.type === 'answer').at(-1);
    assert.equal(last.to, 'op-2');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

// ---- ввод machine-сеанса (v0.6.4): Windows — хелпер, Linux — inputSink ----

function fakeTermHost() {
  return { handleChannel() {}, isActive: () => false, close() {} };
}

function fakePcFactory() {
  let lastPc = null;
  const factory = () => {
    lastPc = {
      onicecandidate: null,
      ondatachannel: null,
      async setRemoteDescription() {},
      async createAnswer() { return { type: 'answer', sdp: 'v=0-a' }; },
      async setLocalDescription() {},
      async addIceCandidate() {},
      close() {},
    };
    return lastPc;
  };
  factory.current = () => lastPc;
  return factory;
}

test('machine-сеанс v0.6.4: канал input уходит в inputSink (нативный пайплайн Linux)', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 92, state: 'pending-consent', claimId: 'cl-11', operator: { id: 'u1', name: 'Оператор' } } }),
  });
  const store = memoryStore();
  store.save('tok-input');
  const sig = fakeSignalFactory();
  const sinkChannels = [];
  const rtcFactory = fakePcFactory();
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-input', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: fakeTermHost(),
    rtc: rtcFactory,
    inputSink: { handleChannel: (ch) => { sinkChannels.push(ch); } },
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' }); // openRtc по approved (W-C2)
    // слот pc создаётся по offer оператора — туда вешается ondatachannel
    client.emit({ type: 'signal', data: { description: { type: 'offer', sdp: 'v=0-o' } } });
    await sleep(10);
    rtcFactory.current().ondatachannel({ channel: { label: 'input', close() {} } });
    assert.equal(sinkChannels.length, 1, 'канал input отдан inputSink, а не видео-хелперу');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

test('machine-сеанс v0.6.4: без inputSink (Windows) канал input уходит видео-хелперу', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 93, state: 'pending-consent', claimId: 'cl-12', operator: { id: 'u1', name: 'Оператор' } } }),
  });
  const store = memoryStore();
  store.save('tok-input-win');
  const sig = fakeSignalFactory();
  const videoChannels = [];
  const rtcFactory = fakePcFactory();
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { name: 'mk-input-win', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: fakeTermHost(),
    rtc: rtcFactory,
    video: {
      bind() {},
      start() {},
      stop() {},
      onStatus() {},
      handleInputChannel: (ch) => { videoChannels.push(ch); },
    },
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' });
    client.emit({ type: 'signal', data: { description: { type: 'offer', sdp: 'v=0-o' } } });
    await sleep(10);
    rtcFactory.current().ondatachannel({ channel: { label: 'input', close() {} } });
    assert.equal(videoChannels.length, 1, 'путь Windows не изменился: хелпер получает канал');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

// ---- W-C1 (волна C): второй оператор не ломает живой pc машины ----

test('W-C1: offer от второго оператора (другой from) не трогает живой pc; answer/ICE адресные (to=from)', async () => {
  const { api } = fakeApi({
    session: () => ({ status: 200, body: { sessionId: 95, state: 'pending-consent', claimId: 'cl-20' } }),
  });
  const store = memoryStore();
  store.save('tok-wc1');
  const sig = fakeSignalFactory();
  const warns = [];
  let pc = null;
  let srdCalls = 0;
  const rtcFactory = () => {
    pc = {
      onicecandidate: null,
      ondatachannel: null,
      async setRemoteDescription(d) { srdCalls += 1; pc.remote = d; },
      async createAnswer() { return { type: 'answer', sdp: `v=0-answer-${srdCalls}` }; },
      async setLocalDescription(d) { pc.localDescription = d; },
      async addIceCandidate(c) { pc.iceApplied = [...(pc.iceApplied ?? []), c]; },
      close() {},
    };
    return pc;
  };
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: {
      name: 'mk-wc1', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40,
      log: { info() {}, warn: (...a) => warns.push(a.join(' ')), error() {} },
    },
    termHost: fakeTermHost(),
    rtc: rtcFactory,
  });
  try {
    assert.equal(agent.start({}).ok, true);
    await sleep(30);
    const client = sig.clients[0];
    client.emit({ type: 'approved' });
    await sleep(10);
    assert.ok(pc, 'pc поднят по approved');

    // первый оператор (op-a) офферит — answer уходит АДРЕСНО ему
    client.emit({ type: 'signal', from: 'op-a', data: { description: { type: 'offer', sdp: 'v=0-offer-a' } } });
    await sleep(20);
    assert.equal(pc.remote?.sdp, 'v=0-offer-a');
    const answer = client.sentSignals.find((m) => m.type === 'signal' && m.data?.description?.type === 'answer');
    assert.ok(answer, 'answer ушёл');
    assert.equal(answer.to, 'op-a', 'answer адресован владельцу offer (to=from)');

    // второй оператор (op-b) офферит — живой pc НЕ получает setRemoteDescription
    client.emit({ type: 'signal', from: 'op-b', data: { description: { type: 'offer', sdp: 'v=0-offer-b' } } });
    await sleep(20);
    assert.equal(srdCalls, 1, 'чужой offer вызвал setRemoteDescription на живом pc');
    assert.equal(pc.remote?.sdp, 'v=0-offer-a', 'remote description затёрт чужим offer');
    assert.ok(warns.some((w) => w.includes('op-b')), 'честный warn о втором операторе');

    // ICE от op-b игнорируется; собственный ICE уходит адресно op-a
    client.emit({ type: 'signal', from: 'op-b', data: { candidate: { candidate: 'candidate:rogue' } } });
    await sleep(10);
    assert.deepEqual((pc.iceApplied ?? []).map((c) => c.candidate), [], 'чужой ICE применён к pc');
    pc.onicecandidate({ candidate: { candidate: 'candidate:mine', sdpMid: '0' } });
    const cand = client.sentSignals.find((m) => m.type === 'signal' && m.data?.candidate);
    assert.equal(cand.to, 'op-a', 'исходящий ICE адресован владельцу pc');

    // владелец ренеготиирует (терминальный re-offer) — pc отвечает ему же
    client.emit({ type: 'signal', from: 'op-a', data: { description: { type: 'offer', sdp: 'v=0-offer-a2' } } });
    await sleep(20);
    assert.equal(srdCalls, 2, 're-offer владельца принят');
    assert.equal(pc.remote?.sdp, 'v=0-offer-a2');
    const answers = client.sentSignals.filter((m) => m.type === 'signal' && m.data?.description?.type === 'answer');
    assert.equal(answers.at(-1).to, 'op-a');
  } finally {
    agent.stop();
    await sleep(10);
  }
});

// ADR 0037 (Р5): человеку за компьютером — сообщение о подключении через службу
// (с причиной из claim) и о конце сеанса; повторный claim после обрыва — без дубля.
test('уведомление человеку: начало с причиной один раз, конец — при ended', async () => {
  const shown = [];
  const shownOpts = [];
  let sessionCalls = 0;
  const { api } = fakeApi({
    session: () => {
      sessionCalls += 1;
      return sessionCalls <= 2
        ? { status: 200, body: { sessionId: 88, state: 'pending-consent', claimId: 'cl-9' } }
        : { status: 204, body: null };
    },
  });
  const sig = fakeSignalFactory();
  const agent = createAgent({
    api,
    signal: sig.factory,
    native: createNativeInput({ adapter: inertAdapter() }),
    policy: { tokenStore: memoryStore(), heartbeatMs: 10, backoffBaseMs: 10, backoffMaxMs: 40 },
    notify: async (text, opts) => { shown.push(text); shownOpts.push(opts); return { ok: true }; },
    noticeText: (kind, d = {}) => (kind === 'start' ? `start:${d.operator}:${d.reason}` : 'end'),
  });
  try {
    agent.start({ code: 'C1' });
    await sleep(30);
    sig.clients[0].emit({ type: 'claim', claimId: 'cl-9', operator: { id: 'u1', name: 'Анна' }, reason: 'обновить 1С' });
    await sleep(10);
    sig.clients[0].emit({ type: 'socket-closed', code: 1006, reason: 'net-drop' }); // обрыв — тот же сеанс
    await sleep(60);
    const c = sig.clients.at(-1);
    c.emit({ type: 'claim', claimId: 'cl-9', operator: { id: 'u1', name: 'Анна' }, reason: 'обновить 1С' }); // replay
    await sleep(10);
    assert.deepEqual(shown, ['start:Анна:обновить 1С'], 'начало — один раз, с именем и причиной');
    c.emit({ type: 'ended' });
    await sleep(30);
    assert.deepEqual(shown, ['start:Анна:обновить 1С', 'end'], 'конец сеанса — отдельным сообщением');
    // X-2 (решение владельца 24.10): окно сообщения о подключении закрывается само
    assert.deepEqual(shownOpts, [{ timeoutSec: NOTICE_TIMEOUT_SEC }, { timeoutSec: NOTICE_TIMEOUT_SEC }]);
    assert.equal(NOTICE_TIMEOUT_SEC, 60);
  } finally {
    agent.stop();
    await sleep(10);
  }
});
