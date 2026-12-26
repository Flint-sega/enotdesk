import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveServerUrl, isFirstRun, SERVER_FILE_NAME } from '../lib/first-run.mjs';

// Исходники читаются с диска: на windows-чекауте переводы строк CRLF — нормализуем
const clientRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(clientRoot, p), 'utf8').replace(/\r\n/g, '\n');

// Временный «exe»: рядом с ним живёт enotdesk-server.txt
function makeExeDir({ withFile = null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'enot-first-run-'));
  if (withFile !== null) writeFileSync(path.join(dir, SERVER_FILE_NAME), withFile);
  const execPath = path.join(dir, 'EnotDesk');
  return { dir, execPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// Ожидания заданы порядком из спецификации (Решения §первый запуск):
// сохранённый в settings → файл enotdesk-server.txt рядом с exe →
// вшитый при сборке baked → дефолт 127.0.0.1:8080. Не пересчётом через код.

test('сохранённый адрес сильнее файла, baked и дефолта', () => {
  assert.deepEqual(
    resolveServerUrl({ saved: 'https://saved.example.com', execPath: null, baked: 'https://baked.example.com' }),
    { url: 'https://saved.example.com', source: 'saved' },
  );
});

test('адрес из файла рядом с exe берётся, обрезается и сильнее baked', () => {
  const t = makeExeDir({ withFile: '\n  https://file.example.com  \nhttp://after.example.com\n' });
  try {
    assert.deepEqual(
      resolveServerUrl({ saved: null, execPath: t.execPath, baked: 'https://baked.example.com' }),
      { url: 'https://file.example.com', source: 'file' },
    );
  } finally { t.cleanup(); }
});

test('мусор в файле пропускает источник: побеждает baked, без baked — дефолт', () => {
  for (const garbage of ['не адрес', 'ftp://example.com', '\n\n   \n']) {
    const t = makeExeDir({ withFile: garbage });
    try {
      assert.deepEqual(
        resolveServerUrl({ saved: null, execPath: t.execPath, baked: 'https://baked.example.com' }),
        { url: 'https://baked.example.com', source: 'baked' },
        garbage,
      );
      assert.deepEqual(
        resolveServerUrl({ saved: null, execPath: t.execPath, baked: null }),
        { url: 'http://127.0.0.1:8080', source: 'default' },
        garbage,
      );
    } finally { t.cleanup(); }
  }
});

test('нет файла рядом с exe — источник файла пропущен', () => {
  const t = makeExeDir();
  try {
    assert.deepEqual(
      resolveServerUrl({ saved: null, execPath: t.execPath, baked: null }),
      { url: 'http://127.0.0.1:8080', source: 'default' },
    );
  } finally { t.cleanup(); }
});

test('без execPath файловая ветка недостижима (модуль не падает)', () => {
  assert.deepEqual(
    resolveServerUrl({ saved: null, execPath: null, baked: 'https://baked.example.com' }),
    { url: 'https://baked.example.com', source: 'baked' },
  );
  assert.deepEqual(
    resolveServerUrl({ saved: null, execPath: null, baked: null }),
    { url: 'http://127.0.0.1:8080', source: 'default' },
  );
});

test('мусор в baked отклоняется — честный дефолт, а не сломанный адрес', () => {
  assert.deepEqual(
    resolveServerUrl({ saved: null, execPath: null, baked: 'почти адрес' }),
    { url: 'http://127.0.0.1:8080', source: 'default' },
  );
});

test('пустые saved и baked не отваливают дефолт', () => {
  assert.deepEqual(
    resolveServerUrl({ saved: '   ', execPath: null, baked: '' }),
    { url: 'http://127.0.0.1:8080', source: 'default' },
  );
});

// ---- SEC-006: provisioned (file/baked) не-loopback http отклоняется; ----
// allowInsecureHttp на эти источники не распространяется, loopback http допустим.

test('SEC-006: http не-loopback в файле рядом с exe — источник отклонён (подброшенный txt)', () => {
  const t = makeExeDir({ withFile: 'http://evil.example.com\n' });
  try {
    assert.deepEqual(
      resolveServerUrl({ saved: null, execPath: t.execPath, baked: null }),
      { url: 'http://127.0.0.1:8080', source: 'default' },
    );
  } finally { t.cleanup(); }
});

test('SEC-006: http не-loopback в baked отклонён; loopback http и https из файла работают', () => {
  assert.deepEqual(
    resolveServerUrl({ saved: null, execPath: null, baked: 'http://evil.example.com' }),
    { url: 'http://127.0.0.1:8080', source: 'default' },
  );
  const t = makeExeDir({ withFile: 'http://127.0.0.1:9999' });
  try {
    assert.deepEqual(
      resolveServerUrl({ saved: null, execPath: t.execPath, baked: null }),
      { url: 'http://127.0.0.1:9999', source: 'file' },
    );
  } finally { t.cleanup(); }
});

// ---- SEC-007: saved (settings.json) проходит normalizeServerUrl при старте; ----
// невалидный адрес — источник пропущен, победил дефолт.

test('SEC-007: мусор в saved игнорируется — дефолт', () => {
  assert.deepEqual(
    resolveServerUrl({ saved: 'не адрес', execPath: null, baked: null }),
    { url: 'http://127.0.0.1:8080', source: 'default' },
  );
});

test('SEC-007: не-loopback http в saved без галочки отклонён, с явной галочкой — принят', () => {
  assert.deepEqual(
    resolveServerUrl({ saved: 'http://192.168.1.10:8080', savedAllowInsecureHttp: false, execPath: null, baked: null }),
    { url: 'http://127.0.0.1:8080', source: 'default' },
  );
  assert.deepEqual(
    resolveServerUrl({ saved: 'http://192.168.1.10:8080', savedAllowInsecureHttp: true, execPath: null, baked: null }),
    { url: 'http://192.168.1.10:8080', source: 'saved' },
  );
});

// ---- экран первого запуска (ADR 0019): показывается, только если до старта ----
// не было settings.json, и один раз за запуск. С 02.10 по 20.12 он не показывался
// вовсе: закреплённый ID ПК сохранялся в settings.json при первом старте, а признак
// считался по наличию этого же файла.

test('первый запуск: только когда файла настроек не было, и до подтверждения', () => {
  assert.equal(isFirstRun({ settingsFileExisted: false }), true, 'чистый профиль — первый запуск');
  assert.equal(isFirstRun({ settingsFileExisted: false, confirmed: true }), false, 'после «Продолжить» экран не возвращается');
  assert.equal(isFirstRun({ settingsFileExisted: true }), false, 'файл был (в т.ч. записан прошлой версией) — не первый запуск');
  assert.equal(isFirstRun({}), false, 'неизвестное состояние окном первого запуска не считается');
});

test('первый запуск: main считает признак до записи settings.json и не по наличию файла', () => {
  const main = read('main.mjs');
  const body = main.slice(main.indexOf('function loadSettings() {'), main.indexOf('function saveSettings() {'));
  assert.ok(body, 'loadSettings найден');
  const asked = body.indexOf('settingsFileExistedAtBoot = fs.existsSync(settingsPath)');
  const saved = body.indexOf('saveSettings()');
  assert.ok(asked !== -1, 'признак снимается в loadSettings');
  assert.ok(saved === -1 || asked < saved, 'признак снимается ДО первой записи settings.json');
  assert.doesNotMatch(main, /firstRun: !fs\.existsSync\(settingsPath\)/, 'признак по наличию файла после записи всегда ложен');
  assert.match(main, /firstRun: firstRun\(\)/);
});

test('первый запуск: «Продолжить» доходит до main — мост, обработчик с проверкой отправителя, словари', () => {
  const preload = read('preload.cjs');
  assert.match(preload, /firstRunDone: \(\) => ipcRenderer\.invoke\('enot:firstRunDone'\)/);
  assert.match(read('main.mjs'), /ipcMain\.handle\('enot:firstRunDone', \(e\) => \{ guard\(e\); firstRunConfirmed = true; return \{ ok: true \}; \}\);/);
  const html = read('renderer/index.html');
  assert.match(html, /<button id="btn-firstrun-continue" class="cta"[^>]*data-i18n="firstRun\.continue">/);
  const js = read('renderer/settings.js');
  assert.match(js, /\$\('btn-firstrun-continue'\)\.addEventListener\('click', finishFirstRun\)/);
  assert.match(js, /if \(open\.id === 'firstrun-overlay'\) \{ finishFirstRun\(\); return; \}/, 'Escape на экране первого запуска тоже подтверждает его');
  assert.match(js, /async function finishFirstRun\(\) \{[\s\S]*?await enot\.firstRunDone\(\);[\s\S]*?closeOverlay\(\$\('firstrun-overlay'\)\);/);
  for (const locale of ['ru', 'en']) {
    assert.match(read(`locales/${locale}.mjs`), /"firstRun\.continue": "[^"]+",/);
  }
});
