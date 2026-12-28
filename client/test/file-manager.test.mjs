// Юнит- и контрактные тесты Волны 3: безопасный двухпанельный Файловый менеджер (`fm`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  FM_MAX_BYTES, FM_LIST_MAX, FM_HEADER_BYTES, FM_PART_SUFFIX,
  isForbiddenWindowsName, validateSafeEntryName, validateSafePath,
  encodeFmChunk, decodeFmChunk, parseFmMessage,
} from '../lib/file-manager.mjs';
import { createFileManagerHost } from '../lib/file-manager-host.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function mkSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-fm-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

test('file-manager: validateSafeEntryName и isForbiddenWindowsName отсеивают опасные имена', () => {
  for (const bad of ['CON', 'con.txt', 'PRN', 'AUX', 'NUL', 'COM1', 'com9.log', 'LPT1', 'LPT5.bin', 'CON   ']) {
    assert.equal(isForbiddenWindowsName(bad), true, `ожидался запрет Windows device name: ${bad}`);
    assert.equal(validateSafeEntryName(bad).ok, false, `validateSafeEntryName должен отклонить: ${bad}`);
  }
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a<b', 'a>b', 'a|b', 'a\0b', 'trail.', 'trail ', `part${FM_PART_SUFFIX}`]) {
    assert.equal(validateSafeEntryName(bad).ok, false, `должно быть отклонено: ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(validateSafeEntryName('report-2026.pdf'), { ok: true, name: 'report-2026.pdf' });
  assert.deepEqual(validateSafeEntryName('Отчёт 1С.xlsx'), { ok: true, name: 'Отчёт 1С.xlsx' });
});

test('file-manager: validateSafePath блокирует .. и NUL', () => {
  assert.equal(validateSafePath('/home/user/../etc/passwd').ok, false);
  assert.equal(validateSafePath('C:\\Users\\..\\Windows\\System32').ok, false);
  assert.equal(validateSafePath('/tmp/ok\0evil').ok, false);
  assert.equal(validateSafePath('').ok, false);
  assert.equal(validateSafePath('/home/user/docs').ok, true);
  assert.equal(validateSafePath('C:\\Users\\Public\\EnotDesk Files').ok, true);
});

test('file-manager: 36-байтный бинарный заголовок ENFM и парсер команд', () => {
  const payload = new Uint8Array([1, 2, 3, 255, 0, 42]);
  const frame = encodeFmChunk('up_abc123', payload);
  assert.equal(frame.byteLength, FM_HEADER_BYTES + payload.byteLength);
  assert.equal(String.fromCharCode(...frame.subarray(0, 4)), 'ENFM');

  const decoded = decodeFmChunk(frame);
  assert.equal(decoded.transferId, 'up_abc123');
  assert.deepEqual([...decoded.payload], [...payload]);

  // Испорченный magic отклоняется
  const corrupt = new Uint8Array(frame);
  corrupt[0] = 0x58;
  assert.equal(decodeFmChunk(corrupt), null);
  assert.equal(decodeFmChunk(new Uint8Array(10)), null);

  // Лимит размера 512 MiB в parseFmMessage
  assert.equal(parseFmMessage(JSON.stringify({
    type: 'fm-upload-init', reqId: 'r1', transferId: 't1', parentPath: '/tmp', name: 'big.bin', size: FM_MAX_BYTES + 1,
  })), null);
  const okInit = parseFmMessage(JSON.stringify({
    type: 'fm-upload-init', reqId: 'r1', transferId: 't1', parentPath: '/tmp', name: 'ok.bin', size: FM_MAX_BYTES, resume: true,
  }));
  assert.equal(okInit?.size, FM_MAX_BYTES);
  assert.equal(okInit?.resume, true);
});

test('file-manager-host: zero silent access — в attended-сеансе fmAllowed === false по умолчанию', async (t) => {
  const root = mkSandbox(t);
  let consentRequested = false;
  const host = createFileManagerHost({
    mode: 'attended',
    sandboxRoots: [root],
    isGateOpen: () => true,
    onConsentRequest: () => { consentRequested = true; },
  });
  assert.equal(host.allowed, false);

  const out = [];
  const sendJson = (obj) => out.push(obj);
  const sendBin = () => {};

  await host.handleIncoming(JSON.stringify({ type: 'fm-roots', reqId: 'r1' }), sendJson, sendBin);
  assert.equal(out.at(-1).ok, false);
  assert.equal(out.at(-1).reason, 'fm-not-allowed');

  await host.handleIncoming(JSON.stringify({ type: 'fm-consent-req' }), sendJson, sendBin);
  assert.equal(consentRequested, true);
  assert.equal(out.at(-1).type, 'fm-consent-state');
  assert.equal(out.at(-1).allowed, false);

  host.setAllowed(true);
  await host.handleIncoming(JSON.stringify({ type: 'fm-roots', reqId: 'r2' }), sendJson, sendBin);
  assert.equal(out.at(-1).ok, true);
  assert.equal(out.at(-1).roots.length, 1);
  assert.equal(out.at(-1).roots[0].path, root);
});

test('file-manager-host: защита от traversal, symlink escape, mkdir/rename и удаление строго через trashItem', async (t) => {
  const root = mkSandbox(t);
  const outside = mkSandbox(t);
  const secretFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(secretFile, 'top-secret');
  const linkPath = path.join(root, 'escape-link');
  fs.symlinkSync(secretFile, linkPath);
  const dirLinkPath = path.join(root, 'escape-dir');
  fs.symlinkSync(outside, dirLinkPath);

  const trashed = [];
  const host = createFileManagerHost({
    mode: 'agent',
    sandboxRoots: [root],
    trashItem: async (p) => { trashed.push(p); },
  });

  // Листинг скрывает симлинки
  const listing = host.listDir(root);
  assert.equal(listing.ok, true);
  assert.equal(listing.entries.some((e) => e.name === 'escape-link' || e.name === 'escape-dir'), false);

  // Попытка прочитать или удалить симлинк / внешний путь — отказ
  assert.equal(host.listDir(dirLinkPath).ok, false);
  assert.equal(host.listDir(outside).reason, 'outside-root');
  assert.equal((await host.trashEntry(linkPath)).ok, false);
  assert.equal(trashed.length, 0);

  // mkdir + rename + trashItem (файл не удаляется unlinkSync — вызывается только trashItem!)
  const mk = host.makeDir(root, 'docs');
  assert.equal(mk.ok, true);
  const ren = host.renameEntry(mk.path, 'docs-renamed');
  assert.equal(ren.ok, true);
  assert.equal(fs.existsSync(ren.path), true);

  const tr = await host.trashEntry(ren.path);
  assert.equal(tr.ok, true);
  assert.deepEqual(trashed, [ren.path]);
  assert.equal(fs.existsSync(ren.path), true, 'host не должен вызывать rmSync/unlinkSync напрямую в обход trashItem');
});

test('file-manager-host: загрузка с докачкой .enotpart, скачивание и уборка брошенных .enotpart', async (t) => {
  const root = mkSandbox(t);
  const host = createFileManagerHost({
    mode: 'agent',
    sandboxRoots: [root],
  });
  const out = [];
  const bins = [];
  const sendJson = (obj) => out.push(obj);
  const sendBin = (u8) => bins.push(u8);

  const content = Buffer.from('Hello EnotDesk Wave 3 resumable file transfer!');
  const part1 = content.subarray(0, 15);
  const part2 = content.subarray(15);

  // 1. Старт загрузки + первая часть + отмена (остаётся .enotpart для докачки)
  await host.handleIncoming(JSON.stringify({
    type: 'fm-upload-init', reqId: 'u1', transferId: 'tr1',
    parentPath: root, name: 'hello.txt', size: content.length, resume: false,
  }), sendJson, sendBin);
  assert.equal(out.at(-1).ok, true);
  assert.equal(out.at(-1).offset, 0);

  await host.handleIncoming(encodeFmChunk('tr1', part1), sendJson, sendBin);
  await host.handleIncoming(JSON.stringify({ type: 'fm-cancel', transferId: 'tr1' }), sendJson, sendBin);
  const partFile = path.join(root, `hello.txt${FM_PART_SUFFIX}`);
  assert.equal(fs.existsSync(partFile), true);
  assert.equal(fs.statSync(partFile).size, part1.length);

  // 2. Докачка с resume: true получает offset === 15 и завершает атомарным rename
  await host.handleIncoming(JSON.stringify({
    type: 'fm-upload-init', reqId: 'u2', transferId: 'tr2',
    parentPath: root, name: 'hello.txt', size: content.length, resume: true,
  }), sendJson, sendBin);
  assert.equal(out.at(-1).ok, true);
  assert.equal(out.at(-1).offset, part1.length);

  await host.handleIncoming(encodeFmChunk('tr2', part2), sendJson, sendBin);
  await host.handleIncoming(JSON.stringify({ type: 'fm-upload-done', reqId: 'u3', transferId: 'tr2' }), sendJson, sendBin);
  assert.equal(out.at(-1).ok, true);
  assert.equal(fs.existsSync(partFile), false);
  assert.equal(fs.readFileSync(path.join(root, 'hello.txt'), 'utf8'), content.toString('utf8'));

  // 3. Скачивание через ENFM чанки
  await host.handleIncoming(JSON.stringify({
    type: 'fm-download', reqId: 'd1', transferId: 'dl1',
    path: path.join(root, 'hello.txt'), offset: 0,
  }), sendJson, sendBin);
  assert.equal(out.some((m) => m.type === 'fm-download-done' && m.ok === true), true);
  const received = Buffer.concat(bins.map((f) => Buffer.from(decodeFmChunk(f).payload)));
  assert.equal(received.toString('utf8'), content.toString('utf8'));

  // 4. Брошенный .enotpart удаляется при cleanup() (конец сеанса)
  await host.handleIncoming(JSON.stringify({
    type: 'fm-upload-init', reqId: 'u4', transferId: 'tr3',
    parentPath: root, name: 'abandoned.bin', size: 1024, resume: false,
  }), sendJson, sendBin);
  await host.handleIncoming(encodeFmChunk('tr3', new Uint8Array(100)), sendJson, sendBin);
  const abandonedPart = path.join(root, `abandoned.bin${FM_PART_SUFFIX}`);
  assert.equal(fs.existsSync(abandonedPart), true);
  host.cleanup();
  assert.equal(fs.existsSync(abandonedPart), false);
});

test('file-manager: контракты OPERATOR_ASSETS, моста агента, host-согласия и /operator UI', () => {
  const appJs = read('server/app.mjs');
  const relayJs = read('client/agent-bridge/relay.mjs');
  const bridgeJs = read('client/agent-bridge/bridge.mjs');
  const opHtml = read('web/operator.html');
  const mainJs = read('client/main.mjs');

  assert.match(appJs, /'file-manager\.mjs':\s*'text\/javascript'/);
  assert.match(appJs, /'file-manager-ui\.mjs':\s*'text\/javascript'/);
  assert.match(relayJs, /BRIDGE_DC_LABELS = Object\.freeze\(\['term', 'chat', 'file', 'input', 'fm'\]\)/);
  assert.match(bridgeJs, /LABELS = new Set\(\['term', 'chat', 'file', 'input', 'fm'\]\)/);
  assert.match(mainJs, /shell\.trashItem\(p\)/);
  assert.match(mainJs, /hostFm\.setAllowed\(false\)/);
  assert.ok(FM_LIST_MAX === 2000);
  for (const id of [
    'btn-drawer-fm', 'drawer-pane-fm', 'fm-consent-card', 'btn-fm-request-access',
    'fm-panes', 'fm-local-drop', 'fm-local-input', 'fm-local-dir-input', 'fm-local-list',
    'fm-roots', 'fm-breadcrumbs', 'fm-remote-list', 'fm-search', 'fm-sort', 'fm-status',
  ]) {
    assert.ok(opHtml.includes(`id="${id}"`), `нет id="${id}" в web/operator.html`);
  }
  assert.match(opHtml, /id="fm-local-dir-input"[^>]*webkitdirectory/);
});
