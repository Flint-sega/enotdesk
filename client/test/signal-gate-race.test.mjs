// Гонка ready+approved при грейс-переподключении (аудит Gemini 01.12, №3):
// сервер при reconnect отвечает ready и replay'ем approved подряд — если после
// await signal.open() подать ready в ворота ещё раз, approved сбрасывается и
// ворота утверждённого сеанса закрываются. Подача сигналов в ворота — только
// из wireSignal (onMessage), явных повторных вызовов в main.mjs быть не должно.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createSignalClient } from '../lib/signal.mjs';
import { createInputGate } from '../lib/protocol.mjs';

// Фейковый ws: сервер отвечает на auth заданной последовательностью кадров
// подряд (одно чтение — два сообщения, как replay approved при reconnect).
function fakeServerWs(sequence) {
  const handlers = {};
  return {
    readyState: 1,
    on(ev, cb) { handlers[ev] = cb; if (ev === 'open') queueMicrotask(cb); },
    send(m) {
      const msg = JSON.parse(m);
      if (msg.type === 'auth') queueMicrotask(() => {
        for (const frame of sequence) handlers.message(Buffer.from(JSON.stringify(frame)));
      });
    },
    close() {},
  };
}

const READY = { type: 'ready', role: 'host', sessionId: 5, state: 'waiting', graceMs: 30000 };
const APPROVED = { type: 'approved', claimId: 'c1' };

test('replay ready+approved одним батчем: ворота открыты сразу после open()', async () => {
  const gate = createInputGate();
  const client = createSignalClient({ url: 'ws://x', wsFactory: () => fakeServerWs([READY, APPROVED]) });
  client.onMessage((m) => { gate.onSignal(m); }); // как wireSignal в main.mjs
  const resolved = await client.open({ role: 'host', sessionId: 5, token: 't' });
  assert.equal(resolved.type, 'ready');
  assert.equal(gate.isOpen(), true, 'approved доходит до ворот через onMessage раньше продолжения await open()');
});

test('поздняя явная подача ready после approved закрывает ворота (механизм гонки)', async () => {
  const gate = createInputGate();
  const client = createSignalClient({ url: 'ws://x', wsFactory: () => fakeServerWs([READY, APPROVED]) });
  client.onMessage((m) => { gate.onSignal(m); });
  await client.open({ role: 'host', sessionId: 5, token: 't' });
  assert.equal(gate.isOpen(), true);
  gate.onSignal(READY); // как раньше делали startSignal/scheduleSignalReconnect после await open()
  assert.equal(gate.isOpen(), false, 'повторный ready сбрасывает approved — явные вызовы после open() недопустимы');
});

test('в main.mjs нет явных повторных gate.onSignal(ready) после open (гонка ready+approved)', () => {
  const mainJs = readFileSync(path.join(import.meta.dirname, '..', 'main.mjs'), 'utf8');
  assert.doesNotMatch(
    mainJs,
    /gate\.onSignal\(ready\)/,
    'повторная подача ready после await open() сбрасывает approved утверждённого сеанса — сигналы в ворота подаёт только wireSignal',
  );
});
