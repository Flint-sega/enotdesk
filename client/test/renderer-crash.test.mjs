import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ru from '../locales/ru.mjs';
import en from '../locales/en.mjs';

// Самопроверка «одного приложения» (20.12): при падении отрисовщика окно оператора
// оставалось тёмным — своего содержимого у окна нет, и ничего не объясняло, что
// случилось. Главному окну после второго краша тоже нечего было показать.

const clientRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(clientRoot, p), 'utf8').replace(/\r\n/g, '\n');
const main = read('main.mjs');

test('краш отрисовщика: окну предлагают перезагрузку или закрытие — системным диалогом, строки из словаря', () => {
  const helper = main.slice(main.indexOf('async function offerReloadAfterCrash('), main.indexOf('\n}\n', main.indexOf('async function offerReloadAfterCrash(')));
  assert.ok(helper, 'offerReloadAfterCrash найден');
  assert.match(helper, /dialog\.showMessageBox\(target, \{/);
  assert.match(helper, /message: t\(messageKey\),\s*detail: t\(detailKey\),/);
  assert.match(helper, /buttons: \[t\('crash\.reload'\), t\('crash\.close'\)\],\s*defaultId: 0,\s*cancelId: 1,/);
  assert.match(helper, /if \(r\.response === 0\) reload\(\);\s*else if \(!target\.isDestroyed\(\)\) target\.close\(\);/);
  // диалог недоступен — окно не остаётся тёмным
  assert.match(helper, /catch \{[\s\S]*?target\.close\(\);/);
});

test('окно оператора: краш отрисовщика ведёт к диалогу, перезагрузка открывает тот же адрес', () => {
  const at = main.indexOf("wc.on('render-process-gone'");
  assert.ok(at !== -1);
  const handler = main.slice(at, main.indexOf("wc.on('context-menu'", at));
  assert.match(handler, /if \(details\.reason === 'cleaned' \|\| operatorWin !== thisWin\) return;/, 'штатная выгрузка и закрывающееся окно — не краш');
  assert.match(handler, /offerReloadAfterCrash\(thisWin, 'crash\.operator\.message', 'crash\.operator\.detail',/);
  assert.match(handler, /thisWin\.loadURL\(operatorUrl\)\.catch\(/);
  // перезагрузить можно только то, что окно действительно показывало
  assert.equal((main.match(/operatorUrl = target;\n\s+operatorWin\.loadURL\(target\)/g) ?? []).length, 1, 'адрес запоминается при создании окна');
  assert.match(main, /if \(inviteToken \|\| guestInvite\) \{ operatorUrl = target; operatorWin\.loadURL\(target\)/);
  assert.match(main, /if \(operatorWin === thisWin\) \{ operatorWin = null; operatorOrigin = null; operatorUrl = null; \}/, 'закрытое окно не оставляет адреса для перезагрузки');
});

test('главное окно: первый краш — один автоперезапуск, повторный — диалог вместо тёмного окна', () => {
  const at = main.indexOf("win.webContents.on('render-process-gone'");
  const handler = main.slice(at, main.indexOf("win.webContents.on('did-fail-load'", at));
  assert.match(handler, /if \(!rendererReloaded\) \{[\s\S]*?rendererReloaded = true;[\s\S]*?win\.webContents\.reload\(\);\s*return;\s*\}/);
  assert.match(handler, /rendererReloaded = false;[\s\S]*?offerReloadAfterCrash\(win, 'crash\.host\.message', 'crash\.host\.detail', \(\) => \{\s*if \(!win\.isDestroyed\(\)\) win\.webContents\.reload\(\);/);
});

test('краш отрисовщика: строки диалога есть в обоих словарях', () => {
  for (const key of ['crash.reload', 'crash.close', 'crash.operator.message', 'crash.operator.detail', 'crash.host.message', 'crash.host.detail']) {
    assert.ok(ru[key], `ru: нет строки «${key}»`);
    assert.ok(en[key], `en: нет строки «${key}»`);
  }
});
