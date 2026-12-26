import test from 'node:test';
import assert from 'node:assert/strict';
import {
  comboToKeyEvents, textToKeyEvents, extractDetailedStats,
  scaleModeClasses, makeCaptureFilename, SOFT_KEY_GROUPS,
} from '../../web/remote-tools.mjs';
import { validateInputEvent } from '../lib/protocol.mjs';

test('comboToKeyEvents: Ctrl+Alt+Del → sas-команда; остальные сочетания → симметричные down/up и проходят allowlist', () => {
  assert.deepEqual(comboToKeyEvents('ctrl-alt-del'), { kind: 'sas', command: { cmd: 'sas' } });
  for (const id of ['ctrl-shift-esc', 'win-l', 'win-r', 'win-e', 'alt-tab', 'alt-f4', 'printscreen']) {
    const res = comboToKeyEvents(id);
    assert.equal(res?.kind, 'keys', id);
    assert.ok(res.events.length >= 2 && res.events.length % 2 === 0, id);
    const half = res.events.length / 2;
    for (let i = 0; i < half; i += 1) {
      assert.equal(res.events[i].down, true);
      assert.equal(res.events[res.events.length - 1 - i].down, false);
      assert.equal(res.events[i].key, res.events[res.events.length - 1 - i].key);
      assert.equal(validateInputEvent(res.events[i]).ok, true, `${id}: ${res.events[i].key}`);
    }
  }
  assert.equal(comboToKeyEvents('unknown-combo'), null);
  assert.equal(comboToKeyEvents('__proto__'), null);
});

test('textToKeyEvents: ASCII (строчные, заглавные, пробел → space, знаки с Shift, Enter/Tab) и честный подсчёт пропущенных не-ASCII', () => {
  const { events, skipped } = textToKeyEvents('Ab 1!\n\tПривет');
  assert.equal(skipped, 6, 'кириллица честно считается пропущенной');
  // A → shift down, a down, a up, shift up
  assert.deepEqual(events.slice(0, 4), [
    { type: 'key', key: 'shift', down: true },
    { type: 'key', key: 'a', down: true },
    { type: 'key', key: 'a', down: false },
    { type: 'key', key: 'shift', down: false },
  ]);
  // b → b down/up
  assert.deepEqual(events.slice(4, 6), [
    { type: 'key', key: 'b', down: true },
    { type: 'key', key: 'b', down: false },
  ]);
  // пробел → именно 'space' (не ' ')
  assert.deepEqual(events.slice(6, 8), [
    { type: 'key', key: 'space', down: true },
    { type: 'key', key: 'space', down: false },
  ]);
  // 1 → 1 down/up
  assert.deepEqual(events.slice(8, 10), [
    { type: 'key', key: '1', down: true },
    { type: 'key', key: '1', down: false },
  ]);
  // ! → shift + 1
  assert.deepEqual(events.slice(10, 14), [
    { type: 'key', key: 'shift', down: true },
    { type: 'key', key: '1', down: true },
    { type: 'key', key: '1', down: false },
    { type: 'key', key: 'shift', down: false },
  ]);
  // \n → enter, \t → tab
  assert.deepEqual(events.slice(14, 18), [
    { type: 'key', key: 'enter', down: true },
    { type: 'key', key: 'enter', down: false },
    { type: 'key', key: 'tab', down: true },
    { type: 'key', key: 'tab', down: false },
  ]);
  for (const ev of events) {
    assert.equal(validateInputEvent(ev).ok, true, `событие должно проходить allowlist: ${ev.key}`);
  }
});

test('extractDetailedStats: разрешение, fps, дельта битрейта, rtt, потери, кодек и тип кандидата', () => {
  const mkReport = (bytesReceived, timestamp, packetsLost = 2) => new Map([
    ['v1', {
      type: 'inbound-rtp', kind: 'video', frameWidth: 1920, frameHeight: 1080,
      framesPerSecond: 29.6, bytesReceived, timestamp, packetsReceived: 98, packetsLost, codecId: 'c1',
    }],
    ['c1', { id: 'c1', type: 'codec', mimeType: 'video/VP9' }],
    ['p1', {
      type: 'candidate-pair', state: 'succeeded', nominated: true,
      currentRoundTripTime: 0.042, localCandidateId: 'lc1', remoteCandidateId: 'rc1',
    }],
    ['lc1', { id: 'lc1', type: 'local-candidate', candidateType: 'host' }],
    ['rc1', { id: 'rc1', type: 'remote-candidate', candidateType: 'relay' }],
  ]);

  const first = extractDetailedStats(mkReport(100_000, 1000), null);
  assert.equal(first.stats.width, 1920);
  assert.equal(first.stats.height, 1080);
  assert.equal(first.stats.fps, 30);
  assert.equal(first.stats.bitrateKbps, null, 'на первом замере дельты ещё нет');
  assert.equal(first.stats.rttMs, 42);
  assert.equal(first.stats.lossPct, 2);
  assert.equal(first.stats.codec, 'VP9');
  assert.equal(first.stats.candidateType, 'relay');

  const second = extractDetailedStats(mkReport(350_000, 3000), first.sample);
  assert.equal(second.stats.bitrateKbps, 1000, '250 KB за 2 с = 1000 kbps');
});

test('scaleModeClasses, makeCaptureFilename и SOFT_KEY_GROUPS', () => {
  assert.deepEqual(scaleModeClasses('fit'), { cover: false, original: false });
  assert.deepEqual(scaleModeClasses('fill'), { cover: true, original: false });
  assert.deepEqual(scaleModeClasses('original'), { cover: false, original: true });

  const name = makeCaptureFilename('Workstation 01 / Main!', 'png', new Date(2026, 11, 25, 9, 5, 3));
  assert.equal(name, 'enotdesk-Workstation-01-Main-20261225-090503.png');

  for (const group of Object.values(SOFT_KEY_GROUPS)) {
    for (const item of group) {
      assert.equal(validateInputEvent({ type: 'key', key: item.key, down: true }).ok, true, item.key);
    }
  }
});
