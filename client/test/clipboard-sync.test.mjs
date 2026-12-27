import test from 'node:test';
import assert from 'node:assert/strict';
import { parseClipMessage, clipMessage, createClipEchoGuard, CLIP_MAX } from '../lib/clipboard-sync.mjs';

test('буфер: корректный текст проходит туда и обратно', () => {
  const wire = clipMessage('скопированный текст');
  assert.ok(wire);
  assert.deepEqual(parseClipMessage(wire), { text: 'скопированный текст' });
});

test('буфер: пустое и сверхлимитное отклоняются, мусор отбрасывается', () => {
  assert.equal(clipMessage(''), null);
  assert.equal(clipMessage('б'.repeat(CLIP_MAX + 1)), null);
  assert.ok(parseClipMessage(clipMessage('б'.repeat(CLIP_MAX))));

  assert.equal(parseClipMessage('garbage'), null);
  assert.equal(parseClipMessage(JSON.stringify({ type: 'clip', text: null })), null);
  assert.equal(parseClipMessage(JSON.stringify({ type: 'clip', text: 'б'.repeat(CLIP_MAX + 1) })), null);
  assert.equal(parseClipMessage(JSON.stringify({ type: 'chat', text: 'не буфер' })), null);
});

test('буфер: echoGuard подавляет эхо входящего текста и повторы (включая CRLF ↔ LF)', () => {
  const g = createClipEchoGuard();
  g.seed('старый буфер до сеанса');
  assert.equal(g.shouldEmit('старый буфер до сеанса'), false);
  assert.equal(g.shouldEmit('новый текст хоста'), true);
  assert.equal(g.shouldEmit('новый текст хоста'), false);

  // Входящее от оператора не улетает обратно даже после Windows-нормализации CRLF
  g.markIncoming('строка1\nстрока2');
  assert.equal(g.shouldEmit('строка1\r\nстрока2'), false);
  assert.equal(g.shouldEmit('следующее копирование'), true);
  assert.equal(g.shouldEmit(''), false);
  assert.equal(g.shouldEmit('x'.repeat(CLIP_MAX + 1)), false);

  g.reset();
  assert.equal(g.shouldEmit('старый буфер до сеанса'), true);
});
