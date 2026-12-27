import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANNOTATE_COLORS,
  ANNOTATE_DEFAULT_COLOR,
  parseAnnotateMessage,
  annotateMessage,
  createAnnotateRateLimiter,
  createAnnotateStore,
} from '../lib/annotate.mjs';

test('annotate: парсинг laser / draw / clear и нормализация координат и цвета', () => {
  assert.deepEqual(
    parseAnnotateMessage({ type: 'annotate', action: 'laser', x: 1.5, y: -0.2, color: 'amber' }),
    { type: 'annotate', action: 'laser', x: 1, y: 0, color: 'amber' },
  );
  assert.deepEqual(
    parseAnnotateMessage(JSON.stringify({ type: 'annotate', action: 'laser', x: 0.25, y: 0.75, color: 'unknown' })),
    { type: 'annotate', action: 'laser', x: 0.25, y: 0.75, color: ANNOTATE_DEFAULT_COLOR },
  );
  assert.deepEqual(
    parseAnnotateMessage({ type: 'annotate', action: 'draw', strokeId: 's_1', phase: 'start', x: 0.1, y: 0.2, color: 'coral' }),
    { type: 'annotate', action: 'draw', strokeId: 's_1', phase: 'start', x: 0.1, y: 0.2, color: 'coral' },
  );
  assert.deepEqual(
    parseAnnotateMessage({ type: 'annotate', action: 'clear' }),
    { type: 'annotate', action: 'clear' },
  );
  assert.ok(annotateMessage({ type: 'annotate', action: 'clear' }));
});

test('annotate: мусор, невалидные strokeId/phase/координаты и переполненные строки отклоняются', () => {
  assert.equal(parseAnnotateMessage(null), null);
  assert.equal(parseAnnotateMessage('not-json'), null);
  assert.equal(parseAnnotateMessage('x'.repeat(600)), null);
  assert.equal(parseAnnotateMessage({ type: 'move', x: 0.5, y: 0.5 }), null);
  assert.equal(parseAnnotateMessage({ type: 'annotate', action: 'laser', x: Number.NaN, y: 0.5 }), null);
  assert.equal(parseAnnotateMessage({ type: 'annotate', action: 'draw', strokeId: '../bad', phase: 'start', x: 0.1, y: 0.1 }), null);
  assert.equal(parseAnnotateMessage({ type: 'annotate', action: 'draw', strokeId: 'ok', phase: 'jump', x: 0.1, y: 0.1 }), null);
  assert.equal(parseAnnotateMessage({ type: 'annotate', action: 'unknown' }), null);
});

test('annotate: rate-limiter ограничивает флуд, но всегда пропускает clear и draw/end', () => {
  let clock = 1000;
  const lim = createAnnotateRateLimiter({ maxPerSec: 2, now: () => clock });
  const laser = { type: 'annotate', action: 'laser', x: 0.5, y: 0.5, color: 'emerald' };
  assert.equal(lim.allow('op1', laser), true);
  assert.equal(lim.allow('op1', laser), true);
  assert.equal(lim.allow('op1', laser), false);
  // clear и draw/end не блокируются даже при исчерпанном бюджете
  assert.equal(lim.allow('op1', { type: 'annotate', action: 'clear' }), true);
  assert.equal(lim.allow('op1', { type: 'annotate', action: 'draw', strokeId: 's1', phase: 'end', x: 0.5, y: 0.5, color: 'emerald' }), true);
  // другой оператор имеет свой бюджет
  assert.equal(lim.allow('op2', laser), true);
  // через 1 секунду окно сбрасывается
  clock += 1001;
  assert.equal(lim.allow('op1', laser), true);
});

test('annotate: хранилище штрихов и лазера затухает по TTL и ограничивает число штрихов', () => {
  const store = createAnnotateStore({ strokeTtlMs: 1000, laserTtlMs: 400, maxStrokes: 2, maxPointsPerStroke: 3 });
  assert.equal(store.apply({ type: 'annotate', action: 'draw', strokeId: 'a', phase: 'start', x: 0.1, y: 0.1, color: 'sky' }, { sender: 'op1', author: 'Иван\n\tТест', now: 100 }), true);
  assert.equal(store.apply({ type: 'annotate', action: 'draw', strokeId: 'a', phase: 'point', x: 0.2, y: 0.2, color: 'sky' }, { sender: 'op1', now: 150 }), true);
  assert.equal(store.apply({ type: 'annotate', action: 'laser', x: 0.5, y: 0.5, color: 'emerald' }, { sender: 'op1', author: 'Иван', now: 200 }), true);

  let snap = store.snapshot(250);
  assert.equal(snap.strokes.length, 1);
  assert.equal(snap.strokes[0].hex, ANNOTATE_COLORS.sky);
  assert.equal(snap.strokes[0].author, 'Иван Тест');
  assert.equal(snap.lasers.length, 1);
  assert.equal(snap.lasers[0].alpha, 1);

  // Лазер исчезает через 400 мс (200 + 400 = 600), штрих ещё жив и затухает
  snap = store.snapshot(950);
  assert.equal(snap.lasers.length, 0);
  assert.equal(snap.strokes.length, 1);
  assert.ok(snap.strokes[0].alpha > 0 && snap.strokes[0].alpha < 1);

  // Полное затухание штриха (150 + 1000 = 1150)
  snap = store.snapshot(1200);
  assert.equal(snap.strokes.length, 0);
  assert.equal(store.prune(1200), false);

  // Лимит maxStrokes=2 вытесняет самый старый штрих
  store.apply({ type: 'annotate', action: 'draw', strokeId: '1', phase: 'start', x: 0.1, y: 0.1, color: 'emerald' }, { now: 2000 });
  store.apply({ type: 'annotate', action: 'draw', strokeId: '2', phase: 'start', x: 0.2, y: 0.2, color: 'amber' }, { now: 2010 });
  store.apply({ type: 'annotate', action: 'draw', strokeId: '3', phase: 'start', x: 0.3, y: 0.3, color: 'coral' }, { now: 2020 });
  assert.equal(store.snapshot(2030).strokes.length, 2);

  store.apply({ type: 'annotate', action: 'clear' }, { now: 2040 });
  assert.equal(store.prune(2040), false);
});
