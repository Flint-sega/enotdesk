// Репро живой приёмки C+D (Соня, 16.10): терминал machine-сеанса не открывается
// на win10/linux агентах 0.6.20-pre.1 — DC term открывается, {opened} не приходит.
// Здесь собрана ЦЕЛАЯ цепочка волны C без Electron: настоящий createAgent
// (slots/wireBridgeChannel) + настоящий createBridgeRelay (op-адресация
// BRIDGE_IPC) + настоящий createTermHost (фейковая оболочка) и ФЕЙК-МОСТ,
// повторяющий контракт страницы client/agent-bridge/bridge.mjs: OFFER(op) →
// ANSWER(op) → DC_OPEN(op,'term') → данные канала; ждём {opened} оператору
// (исходящий DC_TO(op,'term')). Никаких подмен звеньев релея — регрессия
// любого из них обязана падать здесь (relay-тесты гоняют их изолированно и
// гонку agent↔relay не видели).

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAgent } from '../lib/agent.mjs';
import { createBridgeRelay, BRIDGE_IPC } from '../agent-bridge/relay.mjs';
import { createTermHost } from '../lib/term.mjs';
import { validateOutgoingSignal } from '../lib/protocol.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function memoryStore() {
  let t = null;
  return { load: () => t, save: (v) => { t = v; }, clear: () => { t = null; } };
}

// Фейк api-цикла агента: сеанс всегда жив (pending-consent), остальное — ок.
function fakeApi() {
  return {
    async register() { return { status: 201, body: { machineId: 'm-1', token: 'tok-123' } }; },
    async session() { return { status: 200, body: { sessionId: 55, state: 'pending-consent', claimId: 'cl-1' } }; },
    async heartbeat() { return { status: 200, body: { ok: true } }; },
    async decision() { return { status: 200, body: { ok: true } }; },
  };
}

// Фейк сигнального клиента (шаблон agent.test.mjs): emit() толкает сообщения,
// исходящие сигналы — через настоящий валидатор.
function fakeSignalClient() {
  const c = {
    listeners: new Set(),
    sentSignals: [],
    closed: false,
    onMessage(cb) { c.listeners.add(cb); return () => c.listeners.delete(cb); },
    heartbeat() {},
    alive() { return true; }, terminate() {},
    close() { c.closed = true; },
    emit(msg) { for (const cb of [...c.listeners]) cb(msg); },
    sendSignal(msg) {
      const v = validateOutgoingSignal(msg);
      if (!v.ok) throw new Error(`invalid outgoing signal (${v.reason})`);
      c.sentSignals.push(msg);
    },
    open() {
      const ready = { type: 'ready', role: 'host', sessionId: 55, state: 'pending-consent' };
      c.emit(ready);
      return Promise.resolve(ready);
    },
  };
  return c;
}

// Фейк-мост: повторяет поведение страницы bridge.mjs по контракту BRIDGE_IPC.
// toMain — «ipc-посылка из окна» (идёт в relay.handleMessage), fromMain — всё,
// что main отправил мосту (записывается для ассертов).
function fakeBridge(relay) {
  const fromMain = [];
  const b = {
    fromMain,
    toMain: (channel, payload) => relay.handleMessage(channel, payload),
    // оператор открыл канал: DC_OPEN(op,label) — как ch.onopen страницы моста
    openChannel: (op, label) => b.toMain(BRIDGE_IPC.DC_OPEN, { op, label }),
    // оператор послал данные: DC_FROM(op,label,data)
    sendFrom: (op, label, data) => b.toMain(BRIDGE_IPC.DC_FROM, { op, label, data }),
    closeChannel: (op, label) => b.toMain(BRIDGE_IPC.DC_CLOSED, { op, label }),
    // то, что мост получил для оператора (DC_TO без close)
    received: (label) => fromMain
      .filter(([ch, p]) => ch === BRIDGE_IPC.DC_TO && p && !p.close && p.label === label)
      .map(([, p]) => p),
  };
  return b;
}

// Фейковая оболочка терминала (spawn инъекцией createTermHost): пишем/читаем
// без процессов, контекст — честная пометка. Волна G (баг-2): переоткрытие
// терминала спавнит НОВУЮ оболочку — фабрика считает их (shells).
function fakeTermHost() {
  const shells = [];
  const host = createTermHost({
    platform: 'test',
    spawnShellFor: () => ({ file: 'fakesh', args: [], context: 'FAKE-CTX' }),
    createTerm: () => {
      const written = [];
      const outputs = [];
      let exitCb = null;
      const term = {
        write(data) { written.push(data); return true; },
        onData(cb) { outputs.push(cb); },
        onExit(cb) { exitCb = cb; },
        resize() { return true; },
        kill() { return true; },
        buffer() { return ''; },
        size: () => ({ cols: 80, rows: 24 }),
        isAlive: () => true,
      };
      shells.push({ term, written, outputs, exit: (info) => exitCb?.(info) });
      return term;
    },
  });
  return {
    host,
    shells,
    get written() { return shells[0]?.written ?? []; },
    emitOutput: (data) => { for (const s of shells) for (const cb of s.outputs) cb(data); },
    emitExit: (info) => shells.at(-1)?.exit(info),
  };
}

const inertNative = {
  load() {},
  end() {},
  status: () => ({ available: false, platform: 'test', reason: 'inert', checked: true }),
};

// Полный сценарий: offer(op) → answer → DC_OPEN term → {opened} оператору.
// Возвращает окружение для доп-проверок (term-busy, ввод, выход).
async function makeMachineSession() {
  const store = memoryStore();
  store.save('tok-term');
  const sig = fakeSignalClient();
  const th = fakeTermHost();

  let relay = null;
  const bridgeOf = () => fakeBridge(relay);
  let bridge = null;
  const rtcFactory = () => {
    relay = createBridgeRelay({
      send: (channel, payload) => bridge?.fromMainPush(channel, payload),
      log: { warn() {} },
    });
    relay.markReady(); // страница «загрузилась» сразу
    bridge = bridgeOf();
    bridge.fromMainPush = (channel, payload) => {
      bridge.fromMain.push([channel, payload]);
      // фейк-мост отвечает на offer моста — как answerChain страницы
      if (channel === BRIDGE_IPC.OFFER) {
        const op = typeof payload === 'string' ? 'primary' : payload?.op;
        queueMicrotask(() => bridge.toMain(BRIDGE_IPC.ANSWER, { op, sdp: `v=0-answer-${op}` }));
      }
    };
    return relay; // main.mjs волны C отдаёт агенту сам relay (getPcLike/closeOp)
  };

  const agent = createAgent({
    api: fakeApi(),
    signal: () => sig,
    native: inertNative,
    policy: { name: 'mk-term', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost: th.host,
    rtc: rtcFactory,
  });
  await agent.start({});
  await sleep(30); // опрос сеанса → сигналинг открыт
  assert.equal(sig.closed, false, 'сигналинг жив');
  sig.emit({ type: 'approved' }); // агент поднимает rtcObj (мост волны C)
  await sleep(5);
  return {
    agent, sig, bridge,
    openOperator: async (op) => {
      sig.emit({ type: 'signal', from: op, data: { description: { type: 'offer', sdp: `v=0-offer-${op}` } } });
      await sleep(15); // offer → relay → фейк-мост → answer → сигнал оператору
    },
    teardown: async () => { agent.stop(); await sleep(10); },
    // written — живой геттер: оболочки спавнятся после открытия term-канала
    get written() { return th.shells[0]?.written ?? []; },
    emitOutput: th.emitOutput,
  };
}

test('РЕПРО C+D: machine-сеанс — OFFER(op) → DC_OPEN(op,term) → оператор получает {opened}', async () => {
  const env = await makeMachineSession();
  try {
    await env.openOperator('cl-op1');
    // answer адресован оператору (to=op) и ушёл в конверте
    const answer = env.sig.sentSignals.find((m) => m.type === 'signal' && m.data?.description?.type === 'answer');
    assert.ok(answer, 'answer ушёл оператору');
    assert.equal(answer.to, 'cl-op1', 'answer адресован to=claimId (W-C1)');

    // операторский канал term открыт (страница моста шлёт DC_OPEN в onopen)
    env.bridge.openChannel('cl-op1', 'term');
    await sleep(10);

    const toTerm = env.bridge.received('term');
    const opened = toTerm.find((p) => { try { return JSON.parse(p.data).type === 'opened'; } catch { return false; } });
    assert.ok(opened, `{opened} дошёл до оператора: ${JSON.stringify(toTerm)}`);
    assert.equal(JSON.parse(opened.data).context, 'FAKE-CTX', 'контекст оболочки честный');
    assert.equal(opened.op, 'cl-op1', 'DC_TO адресован op оператора');
  } finally {
    await env.teardown();
  }
});

test('РЕПРО C+D: ввод оператора по каналу term доходит до оболочки, вывод — оператору', async () => {
  const env = await makeMachineSession();
  try {
    await env.openOperator('cl-op1');
    env.bridge.openChannel('cl-op1', 'term');
    await sleep(10);
    env.bridge.sendFrom('cl-op1', 'term', JSON.stringify({ type: 'in', data: 'echo hi\n' }));
    await sleep(10);
    assert.deepEqual(env.written, ['echo hi\n'], 'ввод оператора дошел до оболочки');
    env.emitOutput('hi\r\n');
    await sleep(10);
    const outs = env.bridge.received('term').filter((p) => { try { return JSON.parse(p.data).type === 'out'; } catch { return false; } });
    assert.deepEqual(outs.map((p) => JSON.parse(p.data).data), ['hi\r\n'], 'вывод оболочки релеится оператору');
  } finally {
    await env.teardown();
  }
});

test('РЕПРО C+D: второй term-канал (другой оператор) получает честный term-busy', async () => {
  const env = await makeMachineSession();
  try {
    await env.openOperator('cl-op1');
    await env.openOperator('cl-op2');
    env.bridge.openChannel('cl-op1', 'term');
    await sleep(10);
    assert.ok(env.bridge.received('term').some((p) => { try { return JSON.parse(p.data).type === 'opened'; } catch { return false; } }),
      'первый терминал открылся');
    // второй оператор (или повторное открытие) — лимит 1 терминал на машину
    env.bridge.openChannel('cl-op2', 'term');
    await sleep(10);
    const busy = env.bridge.received('term').find((p) => { try { return JSON.parse(p.data).code === 'term-busy'; } catch { return false; } });
    assert.ok(busy, 'второй канал получил {error,term-busy}');
    assert.equal(busy.op, 'cl-op2', 'отказ адресован второму оператору');
  } finally {
    await env.teardown();
  }
});

test('РЕПРО C+D (P3-1): оператору при открытии input-канала сливается начальный грант', async () => {
  const env = await makeMachineSession();
  try {
    await env.openOperator('cl-op1');
    // честная гонка live-сеанса: operator-joined приходит по WS раньше, чем
    // ICE откроет каналы — arbiter.attach уже учёл оператора и молчит при
    // проводке канала; без явного слива гранта оператор не знал бы статус
    env.sig.emit({ type: 'operator-joined', claimId: 'cl-op1', operator: { id: 'u1', name: 'Оператор 1' } });
    env.bridge.openChannel('cl-op1', 'input');
    await sleep(10);
    const grants1 = env.bridge.received('input').map((p) => JSON.parse(p.data)).filter((m) => m.type === 'input-grant');
    assert.ok(grants1.length >= 1, 'начальный input-grant ушёл при открытии канала');
    assert.equal(grants1.at(-1).granted, true, 'одинокий оператор — ввод его');

    await env.openOperator('cl-op2');
    env.sig.emit({ type: 'operator-joined', claimId: 'cl-op2', operator: { id: 'u2', name: 'Оператор 2' } });
    env.bridge.openChannel('cl-op2', 'input');
    await sleep(10);
    const grants2 = env.bridge.received('input')
      .filter((p) => p.op === 'cl-op2')
      .map((p) => JSON.parse(p.data))
      .filter((m) => m.type === 'input-grant');
    assert.ok(grants2.length >= 1, 'второму оператору тоже сливается состояние');
    assert.equal(grants2.at(-1).granted, false, 'второй оператор честно видит «только просмотр»');
  } finally {
    await env.teardown();
  }
});

// ---- РЕАЛЬНАЯ страница моста: bridge.mjs с фейковыми window/RTCPeerConnection ----
// Фейк-мост выше повторял контракт страницы руками; здесь исполняется НАСТОЯЩИЙ
// bridge.mjs (единственное звено цепочки, которое юнитами не покрывалось).
// Фейковый RTCPeerConnection объявляет каналы из «sdp» оффера (метки в строке),
// открывает их после setLocalDescription(answer) — порядок событий живого
// WebRTC: ondatachannel при применении оффера, onopen после соединения.

function makeFakeDc(sentLog) {
  const ch = {
    label: '',
    binaryType: 'blob',
    readyState: 'connecting',
    onopen: null,
    onmessage: null,
    onclose: null,
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null,
    send(data) { sentLog.push({ label: ch.label, data }); ch.bufferedAmount += data.length ?? 0; },
    close() {
      if (ch.readyState === 'closed') return;
      ch.readyState = 'closed';
      ch.onclose?.();
    },
  };
  return ch;
}

// opts: { video } — оффер несёт recvonly-видеотрансивер (machine-сеанс с видео,
// ADR 0027); { deferNegotiation } — createAnswer/setLocalDescription в макротаске
// (окно гонки «кадр до setLocalDescription», волна G баг-1). Возвращает pcs —
// все созданные фейк-pc (onicecandidate тест дёргает руками) и delivered —
// лог payload'ов main→мост. { gdm } — фейк getDisplayMedia (захват Linux/mac,
// ADR 0031): page.videoMode({gdm:true}) запускает его, page.gdmTrack — трек.
async function loadRealBridgePage(relay, opts = {}) {
  // операторская сторона: каналы, «пришедшие» из оффера, и всё, что мост в них отправил
  const operatorChannels = [];
  const sentToOperator = [];
  const replaceTrackCalls = []; // {op, signalingState} — инвариант волны G (баг-1)
  const bitrateCalls = []; // {pcIndex, maxBitrate} — адаптивный битрейт моста (19.10)
  const statsByPc = new Map(); // pcIndex → массив RTCStats-подобных записей
  const pcs = [];
  const delivered = [];
  const gdmStatusCalls = []; // {state, reason} — мост → main (enot:bridge-gdm)
  let canvasCount = 0;
  const gdmTrack = {
    kind: 'video', contentHint: '', stopped: false, _ended: [],
    stop() { this.stopped = true; },
    addEventListener(type, cb) { if (type === 'ended') this._ended.push(cb); },
    end() { for (const cb of this._ended) cb(); }, // источник умер сам (не stop())
  };
  class FakePc {
    constructor() {
      this.onicecandidate = null;
      this.ondatachannel = null;
      this.onconnectionstatechange = null;
      this.connectionState = 'new';
      this.signalingState = 'stable';
      this.localDescription = null;
      this.remoteDescription = null;
      this._pending = [];
      this._video = null;
      pcs.push(this);
    }
    getTransceivers() {
      // трансиверы появляются применением оффера (как в живом WebRTC)
      if (!this.remoteDescription) return [];
      if (!this._video) return [];
      if (!this._video.vt) {
        this._video.vt = {
          direction: 'recvonly',
          receiver: { track: { kind: 'video' } },
          sender: {
            track: null,
            replaceTrack: async (track) => {
              replaceTrackCalls.push({ pcIndex: pcs.indexOf(this), signalingState: this.signalingState, track });
              this._video.vt.sender.track = track;
            },
            // адаптивный битрейт моста (19.10): параметры энкодера и их история
            _params: { encodings: [] },
            getParameters() { return structuredClone(this._params); },
            setParameters: async (prm) => {
              this._video.vt.sender._params = structuredClone(prm);
              bitrateCalls.push({ pcIndex: pcs.indexOf(this), maxBitrate: prm.encodings?.[0]?.maxBitrate });
            },
          },
        };
      }
      return [this._video.vt];
    }
    async setRemoteDescription(d) {
      this.remoteDescription = d;
      this.signalingState = 'have-remote-offer';
      if (d.type === 'offer') {
        // «sdp» фейка несёт метки каналов оператора: v=0 labels=term,chat,file,input
        const labels = (d.sdp.match(/labels=([a-z,]+)/)?.[1] ?? '').split(',').filter(Boolean);
        if (opts.video) this._video = { vt: null };
        for (const label of labels) {
          const ch = makeFakeDc(sentToOperator);
          ch.label = label;
          operatorChannels.push(ch);
          this._pending.push({ ch });
          queueMicrotask(() => this.ondatachannel?.({ channel: ch }));
        }
      }
    }
    async createAnswer() {
      if (opts.deferNegotiation) await new Promise((r) => setTimeout(r, 0));
      return { type: 'answer', sdp: `v=0-fake-answer-${pcs.indexOf(this)}` };
    }
    async setLocalDescription(a) {
      if (opts.deferNegotiation) await new Promise((r) => setTimeout(r, 0));
      this.localDescription = a;
      this.signalingState = 'stable';
      // ICE «соединился»: каналы открываются (обе стороны получают onopen)
      queueMicrotask(() => {
        this.connectionState = 'connected';
        this.onconnectionstatechange?.();
        for (const { ch } of this._pending) {
          if (ch.readyState === 'closed') continue;
          ch.readyState = 'open';
          ch.onopen?.();
        }
      });
    }
    async addIceCandidate() {}
    // статистика pc для адаптивного битрейта: тест задаёт её через setStats(pcIndex, …)
    async getStats() { return statsByPc.get(pcs.indexOf(this)) ?? []; }
    close() {
      this.connectionState = 'closed';
      this.signalingState = 'closed';
      for (const { ch } of this._pending) ch.close();
    }
  }
  globalThis.RTCPeerConnection = FakePc;

  // preload-контракт: подписки main→мост и посылки мост→main (литералы preload.cjs)
  const subs = {};
  const api = {
    onOffer: (cb) => { subs[BRIDGE_IPC.OFFER] = cb; },
    onIce: (cb) => { subs[BRIDGE_IPC.ICE] = cb; },
    onIceConfig: (cb) => { subs[BRIDGE_IPC.ICE_CONFIG] = cb; },
    onToDc: (cb) => { subs[BRIDGE_IPC.DC_TO] = cb; },
    onVideoFrame: (cb) => { subs[BRIDGE_IPC.VIDEO_FRAME] = cb; },
    onVideoMode: (cb) => { subs.videoMode = cb; },
    ...(opts.abrIntervalMs ? { abrIntervalMs: opts.abrIntervalMs } : {}),
    sendAnswer: (sdp, op) => relay.handleMessage(BRIDGE_IPC.ANSWER, op ? { op, sdp } : sdp),
    gdmStatus: (state, reason) => gdmStatusCalls.push({ state, reason }),
    sendIce: (candidate, op) => relay.handleMessage(BRIDGE_IPC.ICE, op ? { op, candidate } : candidate),
    dcOpened: (label, op) => relay.handleMessage(BRIDGE_IPC.DC_OPEN, op ? { op, label } : label),
    dcFrom: (label, data, op) => relay.handleMessage(BRIDGE_IPC.DC_FROM, { op: op || 'primary', label, data }),
    dcClosed: (label, op) => relay.handleMessage(BRIDGE_IPC.DC_CLOSED, op ? { op, label } : label),
    pause: (op) => relay.handleMessage(BRIDGE_IPC.PAUSE, op || 'primary'),
    resume: (op) => relay.handleMessage(BRIDGE_IPC.RESUME, op || 'primary'),
    fail: (message) => relay.handleMessage(BRIDGE_IPC.FAIL, message),
  };
  globalThis.window = { agentRtc: api };

  // DOM/bitmap-фейки для кадров видео (ADR 0027): canvas.captureStream-трек
  let prevDocument = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      if (tag !== 'canvas') throw new Error(`fake document: unexpected <${tag}>`);
      canvasCount += 1;
      const canvas = {
        width: 0, height: 0,
        getContext: () => ({ drawImage() {} }),
        captureStream: () => ({ getVideoTracks: () => [{ kind: 'video' }] }),
      };
      return canvas;
    },
  };
  let prevBitmap = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async (_blob) => ({ width: 64, height: 48, close() {} });
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  if (opts.gdm) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { mediaDevices: { getDisplayMedia: async () => ({ getVideoTracks: () => [gdmTrack], getTracks: () => [gdmTrack] }) } },
    });
  }

  const bridgeUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent-bridge', 'bridge.mjs'));
  bridgeUrl.search = `?repro=${Date.now()}-${Math.random().toString(36).slice(2)}`; // свежий экземпляр на тест
  await import(bridgeUrl.href);

  return {
    operatorChannels,
    sentToOperator,
    pcs,
    replaceTrackCalls,
    bitrateCalls,
    gdmTrack,
    gdmStatusCalls,
    canvasCount: () => canvasCount,
    videoMode: (cfg) => subs.videoMode?.(cfg),
    setStats: (pcIndex, stats) => statsByPc.set(pcIndex, stats),
    delivered,
    // main → мост (webContents.send): раздаём подписчикам preload
    deliver: (channel, payload) => {
      delivered.push([channel, payload]);
      const cb = subs[channel];
      if (cb) cb(payload);
    },
    restoreGlobals() {
      globalThis.document = prevDocument;
      globalThis.createImageBitmap = prevBitmap;
      if (opts.gdm && prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    },
  };
}

test('РЕПРО C+D: НАСТОЯЩИЙ bridge.mjs — offer(op) → каналы оператора → {opened} доезжает оператору', async () => {
  const store = memoryStore();
  store.save('tok-real-bridge');
  const sig = fakeSignalClient();
  const { host: termHost } = fakeTermHost();
  let page = null;
  const relay = createBridgeRelay({
    send: (channel, payload) => page?.deliver(channel, payload),
    log: { warn() {} },
  });
  relay.markReady();
  page = await loadRealBridgePage(relay);
  const agent = createAgent({
    api: fakeApi(),
    signal: () => sig,
    native: inertNative,
    policy: { name: 'mk-rb', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost,
    rtc: () => relay,
  });
  try {
    await agent.start({});
    await sleep(30);
    sig.emit({ type: 'approved' });
    // оффер оператора с каналом term (метки зашиты в фейковый sdp)
    sig.emit({ type: 'signal', from: 'cl-op9', data: { description: { type: 'offer', sdp: 'v=0 labels=term' } } });
    await sleep(40);

    const answer = sig.sentSignals.find((m) => m.type === 'signal' && m.data?.description?.type === 'answer');
    assert.ok(answer, 'агент ответил на offer (через настоящий bridge.mjs)');

    const termSent = page.sentToOperator.filter((s) => s.label === 'term');
    const opened = termSent.find((s) => { try { return JSON.parse(s.data).type === 'opened'; } catch { return false; } });
    assert.ok(opened, `{opened} дошёл до оператора через настоящий bridge.mjs: ${JSON.stringify(termSent)}`);
    assert.equal(JSON.parse(opened.data).context, 'FAKE-CTX');
  } finally {
    agent.stop();
    await sleep(10);
    page.restoreGlobals?.();
    delete globalThis.window;
    delete globalThis.RTCPeerConnection;
  }
});

// ---- Волна G: живая приёмка (Соня, 16.10) — баг-2 и гипотезы баг-1 ----

// Общее окружение: настоящий bridge.mjs + настоящий relay + настоящий createAgent,
// оффер оператора эмулируется сигналом с from=claimId (как тегирует сервер).
async function makeRealBridgeEnv(opts = {}) {
  const store = memoryStore();
  store.save('tok-wave-g');
  const sig = fakeSignalClient();
  const { host: termHost, shells, emitExit } = fakeTermHost();
  let page = null;
  const relay = createBridgeRelay({
    send: (channel, payload) => page?.deliver(channel, payload),
    log: { warn() {} },
  });
  relay.markReady();
  page = await loadRealBridgePage(relay, opts);
  const agent = createAgent({
    api: fakeApi(),
    signal: () => sig,
    native: inertNative,
    policy: { name: 'mk-g', os: 'test', version: '9.9', tokenStore: store, heartbeatMs: 5, backoffBaseMs: 10, backoffMaxMs: 40 },
    termHost,
    rtc: () => relay,
  });
  await agent.start({});
  await sleep(30);
  sig.emit({ type: 'approved' });
  return {
    agent, sig, relay, page, shells, emitExit,
    offerOf: async (op, labels) => {
      sig.emit({ type: 'signal', from: op, data: { description: { type: 'offer', sdp: `v=0 labels=${labels}` } } });
      await sleep(30); // offer → мост → answer → сигнал оператору → каналы открыты
    },
    teardown: async () => {
      agent.stop();
      await sleep(10);
      page.restoreGlobals?.();
      delete globalThis.window;
      delete globalThis.RTCPeerConnection;
    },
  };
}

const openedCount = (page, label = 'term') => page.sentToOperator
  .filter((s) => s.label === label)
  .filter((s) => { try { return JSON.parse(s.data).type === 'opened'; } catch { return false; } })
  .length;

test('ВОЛНА G (баг-2): терминал переоткрывается после idle-timeout — новый {opened}, вторая оболочка', async () => {
  const env = await makeRealBridgeEnv();
  try {
    await env.offerOf('cl-op1', 'term');
    assert.equal(openedCount(env.page), 1, 'первый терминал открылся');
    assert.equal(env.shells.length, 1, 'первая оболочка заспавнена');

    // idle-timeout: оболочка умирает — termHost шлёт {exit} и закрывает канал
    env.emitExit({ reason: 'idle-timeout' });
    await sleep(15);
    const exits = env.page.sentToOperator.filter((s) => s.label === 'term')
      .filter((s) => { try { return JSON.parse(s.data).type === 'exit'; } catch { return false; } });
    assert.equal(exits.length, 1, '{exit} дошёл оператору');
    // фикс: мост ПРИКАЗАНО закрыть свой реальный DC (host закрыл адаптер)
    const chClose = env.page.delivered.filter(([ch, p]) => ch === BRIDGE_IPC.DC_TO && p?.close === true && p.label === 'term');
    assert.equal(chClose.length, 1, 'DC_TO {op,label,close:true} ушёл мосту — реальный DC закрывается');
    assert.equal(env.page.operatorChannels[0].readyState, 'closed', 'страница закрыла свой DataChannel');

    // повторное открытие (ренеготиация того же оператора — как retryTerm веб-оператора)
    await env.offerOf('cl-op1', 'term');
    assert.equal(openedCount(env.page), 2, `второй {opened} дошёл оператору (сейчас ${openedCount(env.page)})`);
    assert.equal(env.shells.length, 2, 'вторая оболочка заспавнена — слот освободился');
  } finally {
    await env.teardown();
  }
});

test('ВОЛНА G (баг-2): терминал переоткрывается после ручного «Закрыть» ({type:close})', async () => {
  const env = await makeRealBridgeEnv();
  try {
    await env.offerOf('cl-op1', 'term');
    assert.equal(openedCount(env.page), 1, 'терминал открылся');

    // оператор жмёт «Закрыть»: {type:'close'} по каналу, свой DC НЕ закрывает
    const opTerm = env.page.operatorChannels.find((ch) => ch.label === 'term');
    opTerm.onmessage({ data: JSON.stringify({ type: 'close' }) });
    await sleep(15);
    assert.equal(env.page.operatorChannels[0].readyState, 'closed', 'мост закрыл свой DC по приказу host-стороны');

    // «Повторить»: старый dc оператора закрыт, новый канал — ренеготиация
    await env.offerOf('cl-op1', 'term');
    assert.equal(openedCount(env.page), 2, `повторное открытие живо (сейчас ${openedCount(env.page)})`);
    assert.equal(env.shells.length, 2, 'оболочка №2 поднята');
  } finally {
    await env.teardown();
  }
});

test('ВОЛНА G (баг-1): replaceTrack НЕ трогает pc до setLocalDescription — кадровый насос в окне неготиации', async () => {
  const env = await makeRealBridgeEnv({ video: true, deferNegotiation: true });
  try {
    // первый кадр ДО всякого оффера: canvas+track создаются (win-хелпер шлёт сразу)
    env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([1, 2, 3]));
    await sleep(5);

    await env.offerOf('cl-op1', 'term');
    await env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([4, 5, 6])); // op1 уже stable
    await sleep(25);

    // op2 joins: кадры продолжают литься СРАЗУ за его offer (окно have-remote-offer)
    env.sig.emit({ type: 'signal', from: 'cl-op2', data: { description: { type: 'offer', sdp: 'v=0 labels=term' } } });
    await env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([7, 8, 9]));
    await sleep(5); // SRD применился, createAnswer/setLocalDescription отложены — кадр в окне гонки
    await env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([10, 11, 12]));
    // Насос кадров до стабилизации op2 (живой хелпер шлёт кадры непрерывно).
    // Раньше тут был sleep(30): под нагрузкой op2 становился stable позже
    // последнего кадра, гейт верно его пропускал, и тест видел [0] вместо [0,1]
    // (флейк 18.10). Дедлайн — верхняя граница, инвариант ниже не ослаблен.
    const answered = () => env.sig.sentSignals.some((m) => m.type === 'signal' && m.to === 'cl-op2' && m.data?.description?.type === 'answer');
    const attached = () => env.page.replaceTrackCalls.some((c) => c.pcIndex === 1);
    for (const deadline = Date.now() + 5000; !(answered() && attached()) && Date.now() < deadline;) {
      await env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([13, 14, 15]));
      await sleep(10);
    }

    // ИНВАРИАНТ: replaceTrack выполняется только на стабильном (уже согласованном) pc
    const bad = env.page.replaceTrackCalls.filter((c) => c.signalingState !== 'stable');
    assert.deepEqual(bad.map((c) => c.signalingState), [], 'replaceTrack дёрнули до setLocalDescription — гонка баг-1');
    // видео при этом доезжает ОБЕИМ операторам (гейт не убил видео — кадры повторяют)
    assert.deepEqual([...new Set(env.page.replaceTrackCalls.map((c) => c.pcIndex))].sort(), [0, 1],
      'трек цепляется к pc обоих операторов');
    // экранный контент: кодер держит разрешение, а не стартует с 320×200 (19.10)
    assert.ok(env.page.replaceTrackCalls.every((c) => c.track?.contentHint === 'detail'), 'contentHint трека = detail');
    // ответ второго оператора ушёл адресно
    const answer2 = env.sig.sentSignals.find((m) => m.type === 'signal' && m.to === 'cl-op2' && m.data?.description?.type === 'answer');
    assert.ok(answer2, 'answer op2 ушёл (setLocalDescription завершён до отправки)');
  } finally {
    await env.teardown();
  }
});

test('ВОЛНА G (баг-1, гипотеза c): исходящие ICE второго pc адресуются его op, не primary и не op1', async () => {
  const env = await makeRealBridgeEnv();
  try {
    await env.offerOf('cl-op1', 'term');
    await env.offerOf('cl-op2', 'term');
    // страница собрала кандидаты pc ОБОИХ операторов (onicecandidate per-pc)
    env.page.pcs[0].onicecandidate?.({ candidate: { candidate: 'host pc1' } });
    env.page.pcs[1].onicecandidate?.({ candidate: { candidate: 'host pc2' } });
    await sleep(10);
    const iceTo = env.sig.sentSignals.filter((m) => m.type === 'signal' && m.data?.candidate);
    assert.ok(iceTo.some((m) => m.to === 'cl-op2' && m.data.candidate.candidate === 'host pc2'),
      'кандидат pc2 ушёл адресно op2');
    assert.ok(iceTo.some((m) => m.to === 'cl-op1' && m.data.candidate.candidate === 'host pc1'),
      'кандидат pc1 ушёл адресно op1');
    assert.ok(!iceTo.some((m) => m.data.candidate.candidate === 'host pc2' && m.to !== 'cl-op2'),
      'кандидат pc2 утёк чужому оператору');
  } finally {
    await env.teardown();
  }
});

// ---- 19.10: адаптивный битрейт машинного видео (решение владельца «умная подстройка») ----
// ADR 0031, дополнение 25.10: захват getDisplayMedia (Linux/mac) идёт в pc
// своим треком — без перерисовки в canvas и без кадрового насоса моста.
const waitUntil = async (cond, ms = 5000) => {
  for (const deadline = Date.now() + ms; !cond() && Date.now() < deadline;) await sleep(5);
};

test('ADR 0031 (25.10): трек getDisplayMedia уходит в pc операторов напрямую, без canvas', async () => {
  const env = await makeRealBridgeEnv({ video: true, gdm: true, deferNegotiation: true });
  try {
    const calls = env.page.replaceTrackCalls;
    await env.offerOf('cl-op1', 'term'); // pc первого оператора согласован до старта захвата
    env.page.videoMode({ gdm: true });
    await waitUntil(() => calls.some((c) => c.pcIndex === 0));
    // второй оператор: кадров хелпера нет, трек цепляется сразу после его answer
    env.sig.emit({ type: 'signal', from: 'cl-op2', data: { description: { type: 'offer', sdp: 'v=0 labels=term' } } });
    await waitUntil(() => calls.some((c) => c.pcIndex === 1));

    assert.deepEqual([...new Set(calls.map((c) => c.pcIndex))].sort(), [0, 1], 'трек у обоих операторов');
    assert.ok(calls.every((c) => c.track === env.page.gdmTrack), 'в pc ушёл сам трек захвата');
    assert.equal(env.page.canvasCount(), 0, 'canvas для захвата не создаётся');
    assert.equal(env.page.gdmTrack.contentHint, 'detail', 'кодер держит разрешение');
    assert.deepEqual(calls.filter((c) => c.signalingState !== 'stable').map((c) => c.signalingState), [],
      'инвариант волны G: только согласованные pc');
    assert.deepEqual(env.page.gdmStatusCalls, [{ state: 'running', reason: '' }]);
  } finally {
    await env.teardown();
  }
});

test('ADR 0031 (25.10): кадры хелпера вытесняют захват — трек остановлен, pc получают canvas-трек', async () => {
  const env = await makeRealBridgeEnv({ video: true, gdm: true });
  try {
    const calls = env.page.replaceTrackCalls;
    await env.offerOf('cl-op1', 'term');
    env.page.videoMode({ gdm: true });
    await waitUntil(() => calls.some((c) => c.track === env.page.gdmTrack));

    env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([1, 2, 3]));
    await waitUntil(() => calls.some((c) => c.track !== env.page.gdmTrack));

    assert.equal(env.page.gdmTrack.stopped, true, 'захват остановлен');
    assert.deepEqual(env.page.gdmStatusCalls.at(-1), { state: 'stopped', reason: 'helper' });
    assert.equal(env.page.canvasCount(), 1, 'кадры хелпера рисуются в canvas');
    const last = calls.at(-1);
    assert.equal(last.pcIndex, 0);
    assert.notEqual(last.track, env.page.gdmTrack, 'pc переключён на canvas-трек');
    assert.equal(last.track.contentHint, 'detail');
  } finally {
    await env.teardown();
  }
});

test('ADR 0031 (25.10): захват умер сам — мост честно сообщает unavailable', async () => {
  const env = await makeRealBridgeEnv({ video: true, gdm: true });
  try {
    env.page.videoMode({ gdm: true });
    await waitUntil(() => env.page.gdmStatusCalls.length > 0);
    env.page.gdmTrack.end();
    assert.deepEqual(env.page.gdmStatusCalls, [
      { state: 'running', reason: '' },
      { state: 'unavailable', reason: 'capture-ended' },
    ]);
  } finally {
    await env.teardown();
  }
});

test('мост: per-viewer адаптивный битрейт — старт 2.5 Мбит/с, плохая сеть одного оператора снижает только его', async () => {
  const env = await makeRealBridgeEnv({ video: true, abrIntervalMs: 20 });
  const poor = [
    { type: 'remote-inbound-rtp', kind: 'video', packetsLost: 10, fractionLost: 0.1 },
    { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.05 },
  ];
  const good = [
    { type: 'remote-inbound-rtp', kind: 'video', packetsLost: 10, fractionLost: 0 }, // реальная форма: потери в прошлом, интервал чистый
    { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.02 },
  ];
  const capsOf = (i) => env.page.bitrateCalls.filter((c) => c.pcIndex === i).map((c) => c.maxBitrate);
  try {
    env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([1]));
    await env.offerOf('cl-op1', 'term');
    await env.offerOf('cl-op2', 'term');
    env.page.setStats(0, poor);
    env.page.setStats(1, good);
    // кадры льются, пока оба pc не получили трек и op1 не спустился на ступень
    for (const deadline = Date.now() + 5000; !(capsOf(0).includes(1_200_000) && capsOf(1).length) && Date.now() < deadline;) {
      await env.page.deliver(BRIDGE_IPC.VIDEO_FRAME, new Uint8Array([2]));
      await sleep(10);
    }
    assert.equal(capsOf(0)[0], 2_500_000, 'op1: потолок с первой секунды — верхняя ступень');
    assert.equal(capsOf(1)[0], 2_500_000, 'op2: потолок с первой секунды — верхняя ступень');
    assert.ok(capsOf(0).includes(1_200_000), `op1 при 10% потерь спустился на 1.2 Мбит/с (было ${capsOf(0)})`);
    assert.ok(!capsOf(1).includes(1_200_000), 'op2 с хорошей сетью не тронут — ступень своя у каждого pc');
    // подъём не раньше 15 с после смены: короткий период теста не должен вернуть 2.5 сразу
    env.page.setStats(0, good);
    await sleep(80);
    assert.equal(capsOf(0).at(-1), 1_200_000, 'без выдержки 15 с ступень не поднимается');
  } finally {
    await env.teardown();
  }
});
