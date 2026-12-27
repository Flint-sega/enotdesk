import test from 'node:test';
import assert from 'node:assert/strict';

// Шов серверных страниц (история 9): /downloads и /invite читают общий словарь,
// язык страницы задаётся вызывающим (app.mjs — по Accept-Language).

import { page, downloadsHtml, inviteHtml, isInsecurePage } from '../pages.mjs';
import { pickLocale } from '../../client/lib/i18n.mjs';
import ru from '../../client/locales/ru.mjs';
import en from '../../client/locales/en.mjs';

function fakeRes() {
  return {
    headers: null, body: '',
    writeHead(code, headers) { this.code = code; this.headers = headers; },
    end(payload) { this.body = payload ?? ''; },
  };
}

test('downloadsHtml и inviteHtml переводятся: ru и en из одного словаря', () => {
  const r = downloadsHtml([], '1.0.0', 'ru');
  assert.match(r, /Скачать для вашей системы/);
  assert.ok(r.includes(ru['landing.nav.how']));
  const e = downloadsHtml([], '1.0.0', 'en');
  assert.match(e, /Download for your system/);
  assert.ok(e.includes(en['landing.nav.how']));
  assert.doesNotMatch(e, /[\u0400-\u04FF]/, 'английская страница не должна содержать кириллицу');
  // сырых ключей в разметке нет: каждый t() нашёл свой текст
  assert.doesNotMatch(e, /\b(landing|server)\.[a-z0-9.]+\b/, 'неразрешённый ключ словаря в английской странице');

  assert.match(inviteHtml('1.0.0', 'ru'), /Приглашение в команду EnotDesk/);
  assert.match(inviteHtml('1.0.0', 'en'), /Invitation to the EnotDesk team/);
  assert.doesNotMatch(inviteHtml('1.0.0', 'en'), /[\u0400-\u04FF]/, 'английское приглашение без кириллицы');
});

test('page() ставит lang по локали и честный utf-8 — кириллица не ломает вёрстку', () => {
  const res = fakeRes();
  page(res, 'T', '<p>Проверка — кириллица</p>', 'ru');
  assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.match(res.body, /<html lang="ru">/);
  assert.match(res.body, /Проверка — кириллица/);
  // стили — общими внешними файлами; инлайн-блока раскладки больше нет
  assert.match(res.body, /<link rel="stylesheet" href="\/web\/theme\.css"><link rel="stylesheet" href="\/web\/site\.css">/);
  assert.doesNotMatch(res.body, /<style/);
  const resEn = fakeRes();
  page(resEn, 'T', '<p>ok</p>', 'en');
  assert.match(resEn.body, /<html lang="en">/);
});

test('platformCard-подобный вывод: файл сборки подписан локализованным «Скачать»', () => {
  const items = [{ platform: 'darwin', name: 'EnotDesk-mac-universal.dmg', size: 104857600, arch: 'universal', url: '/downloads-files/x' }];
  assert.match(downloadsHtml(items, '1', 'ru'), /Скачать/);
  assert.match(downloadsHtml(items, '1', 'en'), />Download</);
  assert.match(downloadsHtml(items, '1', 'ru'), /100 МБ/);
  assert.match(downloadsHtml(items, '1', 'en'), /100 MB/);
});

test('pickLocale: сервер выбирает ru/en из Accept-Language, без заголовка — ru', () => {
  assert.equal(pickLocale('ru-RU,ru;q=0.9,en;q=0.8'), 'ru');
  assert.equal(pickLocale('en-US,en;q=0.9'), 'en');
  assert.equal(pickLocale('de-DE'), 'ru');
  assert.equal(pickLocale(undefined), 'ru');
});

// R16i.2: честное предупреждение на страницах при http наружу (не loopback).

test('http на не-loopback хосте: на страницах есть плашка о незащищённом соединении', () => {
  const ru = downloadsHtml([], '1.0.0', 'ru', true);
  assert.match(ru, /Соединение не защищено/);
  assert.match(ru, /docs\/SERVER\.md/);
  const en = inviteHtml('1.0.0', 'en', true);
  assert.match(en, /not secure/i);
  assert.match(en, /docs\/SERVER\.md/);
  assert.match(downloadsHtml([], '1.0.0', 'ru', true), /role="alert"/);
});

test('https или loopback: плашки нет (по умолчанию флаг выключен)', () => {
  for (const html of [downloadsHtml([], '1.0.0', 'ru'), inviteHtml('1.0.0', 'ru'), inviteHtml('1.0.0', 'ru', false)]) {
    assert.doesNotMatch(html, /Соединение не защищено/);
  }
});

test('isInsecurePage: http наружу — да; https, loopback, https из publicUrl и прокси — нет', () => {
  const req = (host, proto) => ({ headers: { host, ...(proto ? { 'x-forwarded-proto': proto } : {}) } });
  assert.equal(isInsecurePage(req('example.com'), ''), true); // прямой http наружу
  assert.equal(isInsecurePage(req('example.com'), ''), true);
  assert.equal(isInsecurePage(req('example.com', 'https'), ''), false); // за TLS-прокси
  assert.equal(isInsecurePage(req('127.0.0.1'), ''), false); // loopback
  assert.equal(isInsecurePage(req('localhost:8080'), ''), false);
  assert.equal(isInsecurePage(req('[::1]:8080'), ''), false);
  assert.equal(isInsecurePage(req('example.com'), 'https://demo.example.com'), false); // publicUrl https
  assert.equal(isInsecurePage(req('example.com'), 'http://demo.example.com'), true); // publicUrl http
});

test('/invite: invite.js находит все свои элементы, «Готово» прячется атрибутом, а не классом .hidden', async () => {
  const { readFile } = await import('node:fs/promises');
  const js = await readFile(new URL('../../web/invite.js', import.meta.url), 'utf8');
  const html = inviteHtml('1.0.0', 'ru');
  const ids = [...js.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(ids.length >= 8, `invite.js обращается к элементам: ${ids}`);
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `в разметке /invite нет #${id}`);
  // theme.css: .hidden { display:none !important } — снять его можно только классом,
  // а invite.js снимает атрибут hidden: элемент с классом остался бы невидим навсегда
  for (const id of ids) {
    const tag = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))[0];
    assert.doesNotMatch(tag, /class="[^"]*\bhidden\b/, `#${id} прячется классом .hidden — invite.js его не снимет`);
  }
  // с токеном путь — форма: советы «откройте приложение» и скачивание прячутся,
  // после успеха есть «Войти» на /operator (в т.ч. в окне оператора desktop)
  assert.match(js, /'invite-landing'\)\.hidden = true/);
  assert.match(html, /<div id="invite-ok" hidden>[\s\S]*href="\/operator"[\s\S]*Войти/);
  assert.match(inviteHtml('1.0.0', 'en'), /Sign in/);
});
