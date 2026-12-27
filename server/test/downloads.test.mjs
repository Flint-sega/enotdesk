import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, api } from './util.mjs';
import { landingHtml, isPrerelease } from '../landing.mjs';
import ru from '../../client/locales/ru.mjs';
import en from '../../client/locales/en.mjs';

function tempDist(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-dist-'));
  const prev = process.env.ENOT_DIST_DIR;
  process.env.ENOT_DIST_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.ENOT_DIST_DIR;
    else process.env.ENOT_DIST_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('корень сайта: GET / → 302 на /downloads', async (t) => {
  const { base } = await startServer(t);
  const res = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/downloads');
});

test('/downloads: общий с витриной шаблон — герой, маршруты, шаги, карточки платформ и футер с версией', async (t) => {
  const dir = tempDist(t);
  fs.writeFileSync(path.join(dir, 'EnotDesk-mac-universal.dmg'), 'ARTIFACT');
  const { base } = await startServer(t, { version: '3.2.1' });
  const res = await fetch(base + '/downloads');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html/);
  const html = await res.text();

  assert.match(html, /<h1[^>]*>Enot<span class="grad">Desk<\/span><\/h1>/);
  for (const text of ['landing.hero.eyebrow', 'landing.hero.lead', 'landing.start.h2', 'landing.how.h2', 'landing.feat.h2', 'landing.team.h2']) {
    assert.ok(html.includes(ru[text]), `нет текста «${text}»`);
  }
  assert.match(html, /href="#download"/);
  assert.match(html, /href="#how"/);
  // «Neon Emerald» (20.10): «Оператор» ведёт в программу оператора, герой — новый арт
  assert.match(html, /href="\/operator"/);
  assert.match(html, /\/brand\/hero-neon\.webp/);
  assert.match(html, /\/brand\/hero-neon-square\.webp/);
  // требования ОС на карточках — реальные (ADR 0043: единые установщики), без Windows 7 / macOS 10.13
  for (const req of [ru['server.req.win32'], ru['server.req.darwin'], ru['server.req.linux']]) {
    assert.ok(html.includes(req), `нет строки требований «${req}»`);
  }
  assert.doesNotMatch(html, /Windows 7|10\.13/);
  // чипы героя — только те, что соответствуют продукту
  for (const chip of ['server.chip.unified', 'landing.hero.chip.consent', 'landing.hero.chip.server']) {
    assert.ok(html.includes(ru[chip]), `нет чипа «${chip}»`);
  }
  // шаги: четыре получателю и четыре помогающему
  assert.equal((html.match(/class="step rise"/g) || []).length, 8);
  assert.match(html, /<div class="how-part" id="how-helped">/);
  assert.match(html, /<div class="how-part" id="how-helper">/);
  // на сервере в «Для команды» две карточки — третья колонка не пустует
  assert.match(html, /<div class="card-grid cols-2">/);
  assert.match(html, /Скачать для вашей системы/);
  assert.match(html, /EnotDesk-mac-universal\.dmg/);
  assert.match(html, /href="\/api\/v1\/downloads-files\/EnotDesk-mac-universal\.dmg"/);
  assert.match(html, /v3\.2\.1/);
  assert.match(html, /С заботой о ваших задачах/);
  assert.match(html, /Скоро будет/);
  // на сервере нет разделов витрины: «Свой сервер», «Как устроено», руководства
  for (const id of ['self-host', 'built', 'guides']) assert.ok(!html.includes(`id="${id}"`), `на сервере не должно быть раздела #${id}`);
  assert.doesNotMatch(html, /github\.com/, 'внешних ссылок на странице сервера нет — окно оператора не уходит вовне');
});

test('/downloads: раскладка — внешние файлы /web/theme.css и /web/site.css, без инлайн-стилей', async (t) => {
  const { base } = await startServer(t);
  const html = await (await fetch(base + '/downloads')).text();
  assert.match(html, /<link rel="stylesheet" href="\/web\/theme\.css">/);
  assert.match(html, /<link rel="stylesheet" href="\/web\/site\.css">/);
  assert.doesNotMatch(html, /<style[\s>]/, 'стили страницы — только внешними файлами');
  assert.doesNotMatch(html, /\sstyle="/, 'инлайн-атрибуты style= не нужны');
  const css = await fetch(base + '/web/site.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const body = await css.text();
  // пути к картинкам и шрифтам на сервере и на витрине разные — раскладка их не знает
  assert.doesNotMatch(body.replace(/\/\*[\s\S]*?\*\//g, ''), /url\(/, 'site.css без url(): ассеты подключает хост');
  assert.match(body, /\.hero-art \{/);
  assert.match(body, /\.how-grid \{/);
  // шапка меряет себя (контейнерный запрос), а не окно: у витрины и сервера навигация разной
  // ширины — с порогом по ширине окна кнопки вылезали из пилюли на 641–700 px
  assert.match(body, /\.head-inner \{[^}]*\bcontainer: site-head \/ inline-size;/);
  assert.match(body, /@container site-head \(max-width: 659px\) \{\s*\.nav-btn span \{ display: none; \}/);
  assert.match(body, /@container site-head \(max-width: 334px\) \{\s*\.brand-name \{ display: none; \}/);
});

test('/downloads: помощь по ссылке — маршрут и подсказка видны по выключателю', async (t) => {
  for (const disabled of [false, true]) {
    const { base } = await startServer(t, { guestHelpDisabled: disabled });
    const html = await (await fetch(base + '/downloads')).text();
    const label = disabled ? 'выключена' : 'включена';
    // маршрут «по ссылке» в «С чего начать»
    assert.equal(html.includes('<a class="card route rise" href="#how-helper">'), !disabled, `маршрут «по ссылке», помощь ${label}`);
    // подсказка о ссылке в шаге 3 получателя
    assert.equal(html.includes(ru['landing.how.step3.link']), !disabled, `подсказка о ссылке, помощь ${label}`);
    // помогающему без ссылки — вход по аккаунту
    assert.equal(html.includes(ru['landing.how.op.step1.p']), disabled, `шаг входа по аккаунту, помощь ${label}`);
    assert.equal((html.match(/class="step rise"/g) || []).length, 8, `четыре шага в каждой колонке, помощь ${label}`);
    // маршрутов два вместо трёх — сетка без пустой колонки
    assert.equal(html.includes('<div class="routes cols-2">'), disabled, `сетка маршрутов, помощь ${label}`);
  }
});

test('/downloads: единые установщики (ADR 0043) — скрытие payload/manifest из карточек при прямой раздаче', async (t) => {
  const dir = tempDist(t);
  fs.writeFileSync(path.join(dir, 'EnotDesk-Setup.exe'), 'WIN-SETUP');
  fs.writeFileSync(path.join(dir, 'EnotDesk-mac-universal.dmg'), 'MAC-DMG');
  fs.writeFileSync(path.join(dir, 'EnotDesk-linux-setup.sh'), '#!/usr/bin/env bash\n');
  fs.writeFileSync(path.join(dir, 'EnotDesk-win-x64-payload.exe'), 'WIN-X64-PAYLOAD');
  fs.writeFileSync(path.join(dir, 'EnotDesk-win-ia32-payload.exe'), 'WIN-IA32-PAYLOAD');
  fs.writeFileSync(path.join(dir, 'EnotDesk-linux-x64-payload.tar.gz'), 'LIN-X64-PAYLOAD');
  fs.writeFileSync(path.join(dir, 'EnotDesk-install-manifest.json'), '{"schema":1,"version":"1.2.3","targets":{}}');
  fs.writeFileSync(path.join(dir, 'latest.yml'), 'version: 1.2.3\n');

  const { base } = await startServer(t, { version: '1.2.3' });
  const res = await fetch(base + '/downloads');
  const html = await res.text();
  // Пользователь видит ровно 3 установщика с подписью «Установщик», без портативок и payloads
  assert.ok(html.includes('EnotDesk-Setup.exe'));
  assert.ok(html.includes('EnotDesk-mac-universal.dmg'));
  assert.ok(html.includes('EnotDesk-linux-setup.sh'));
  assert.ok(!html.includes('EnotDesk-win-x64-payload.exe'), 'payload не должен светиться в карточках');
  assert.ok(!html.includes('EnotDesk-linux-x64-payload.tar.gz'), 'payload не должен светиться в карточках');
  assert.ok(!html.includes('EnotDesk-install-manifest.json'), 'манифест не должен светиться в карточках');
  assert.match(html, /class="kind kind-installer"/);
  assert.doesNotMatch(html, /kind-portable/);
  assert.ok(html.includes(ru['server.kind.installer']));
  assert.ok(html.includes(ru['server.arch.universal']));

  // Английская версия страницы
  const enRes = await fetch(base + '/downloads', { headers: { 'accept-language': 'en' } });
  const enHtml = await enRes.text();
  assert.ok(enHtml.includes(en['server.kind.installer']));
  assert.ok(enHtml.includes(en['server.arch.universal']));

  // API /api/v1/downloads отдаёт только 3 пользовательских установщика
  const list = await api(base, 'GET', '/downloads');
  assert.deepEqual(
    list.json.items.map((f) => f.name).sort(),
    ['EnotDesk-Setup.exe', 'EnotDesk-linux-setup.sh', 'EnotDesk-mac-universal.dmg'],
  );

  // А /api/v1/downloads-files/ отдаёт и payloads, и манифест (с корректным Content-Type), и latest.yml, и .sh как attachment
  const mf = await fetch(base + '/api/v1/downloads-files/EnotDesk-install-manifest.json');
  assert.equal(mf.status, 200);
  assert.match(mf.headers.get('content-type'), /^application\/json/);
  assert.equal((await mf.json()).schema, 1);

  const pl = await fetch(base + '/api/v1/downloads-files/EnotDesk-win-x64-payload.exe');
  assert.equal(pl.status, 200);
  assert.equal(await pl.text(), 'WIN-X64-PAYLOAD');

  const sh = await fetch(base + '/api/v1/downloads-files/EnotDesk-linux-setup.sh');
  assert.equal(sh.status, 200);
  assert.match(sh.headers.get('content-disposition') ?? '', /attachment; filename="EnotDesk-linux-setup\.sh"/);

  const yml = await fetch(base + '/api/v1/downloads-files/latest.yml');
  assert.equal(yml.status, 200);
  assert.match(yml.headers.get('content-type'), /^text\/yaml/);
});

test('/invite: тот же стиль, шапка и футер с версией', async (t) => {
  const { base } = await startServer(t, { version: '4.5.6' });
  const res = await fetch(base + '/invite');
  const html = await res.text();
  assert.match(html, /Приглашение в команду EnotDesk/);
  assert.match(html, /class="site-head"/);
  assert.match(html, /v4\.5\.6/);
  assert.match(html, /С заботой о ваших задачах/);
  // Форма принятия приглашения живая: скрипт грузится, его fetch к
  // /api/v1/invites/accept не блокируется CSP (ревью 04.10: без connect-src
  // форма загрузалась, но submit умирал в «Failed to fetch»)
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /connect-src 'self'/);
});

test('/brand/: бренд-статика и маскоты отдаются, traversal и лишние имена — 404', async (t) => {
  const { base } = await startServer(t);
  const icon = await fetch(base + '/brand/enot-icon.svg');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
  assert.match(await icon.text(), /<svg/);

  for (const name of ['mascot-site.png', 'mascot-app.png']) {
    const res = await fetch(base + '/brand/' + name);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], name);
  }

  assert.equal((await fetch(base + '/brand/../../etc/passwd', { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(base + '/brand/..%2F..%2Fetc%2Fpasswd')).status, 404);
  assert.equal((await fetch(base + '/brand/README.md')).status, 404);
});

test('ENOT_DIST_DIR: артефакт из temp-каталога виден в /api/v1/downloads', async (t) => {
  const dir = tempDist(t);
  const name = 'EnotDesk-linux-setup.sh';
  fs.writeFileSync(path.join(dir, name), 'ARTIFACT');

  const { base } = await startServer(t);
  const res = await api(base, 'GET', '/downloads');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.items.map((f) => f.name), [name]);
  assert.equal(res.json.items[0].platform, 'linux');
  assert.equal(res.json.items[0].arch, 'universal');
  assert.equal(res.json.items[0].size, 'ARTIFACT'.length);
});

test('downloads-files: Range → 206 точными байтами, без Range → 200 с Content-Length', async (t) => {
  const dir = tempDist(t);
  const name = 'EnotDesk-mac-universal.dmg';
  const body = Buffer.from('0123456789abcdef'.repeat(100)); // 1600 байт
  fs.writeFileSync(path.join(dir, name), body);
  const { base } = await startServer(t);
  const url = `${base}/api/v1/downloads-files/${name}`;

  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-length'), String(body.length));
  assert.equal(Buffer.compare(Buffer.from(await full.arrayBuffer()), body), 0);

  // HEAD — те же заголовки без тела (качалки и менеджеры загрузок)
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(body.length));
  assert.equal(await head.text(), '');
  const headPart = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=0-1023' } });
  assert.equal(headPart.status, 206);
  assert.equal(headPart.headers.get('content-length'), '1024');

  const part = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-length'), '1024');
  assert.equal(part.headers.get('content-range'), `bytes 0-1023/${body.length}`);
  assert.equal(Buffer.compare(Buffer.from(await part.arrayBuffer()), body.subarray(0, 1024)), 0);

  const tail = await fetch(url, { headers: { Range: 'bytes=-100' } });
  assert.equal(tail.status, 206);
  assert.equal(Buffer.compare(Buffer.from(await tail.arrayBuffer()), body.subarray(body.length - 100)), 0);

  // RFC 9110: невалидный/чужой Range игнорируется — полный 200 без Content-Range
  for (const invalid of ['bytes=abc', 'bytes=0-1,5-6', 'items=', 'bytes=5-1']) {
    const res = await fetch(url, { headers: { Range: invalid } });
    assert.equal(res.status, 200, invalid);
    assert.equal(res.headers.get('content-range'), null, invalid);
    assert.equal(res.headers.get('content-length'), String(body.length), invalid);
  }

  const beyond = await fetch(url, { headers: { Range: 'bytes=99999-' } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), `bytes */${body.length}`);

  const zeroSuffix = await fetch(url, { headers: { Range: 'bytes=-0' } });
  assert.equal(zeroSuffix.status, 416);
  assert.equal(zeroSuffix.headers.get('content-range'), `bytes */${body.length}`);
});

test('downloads-files: ETag + If-None-Match → 304 без тела; изменение файла меняет ETag', async (t) => {
  const dir = tempDist(t);
  const name = 'EnotDesk-mac-universal.dmg';
  fs.writeFileSync(path.join(dir, name), 'BODY-1');
  const { base } = await startServer(t);
  const url = `${base}/api/v1/downloads-files/${name}`;

  // Connection: close — каждый ответ парсится на своём соединении: пул undici
  // не переиспользует keep-alive сокет, и сбой парсинга одного ответа не
  // перекидывается на соседний запрос (на CI с новым undici падало именно так).
  const first = await fetch(url, { headers: { Connection: 'close' } });
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag && etag.length >= 4, 'ETag присутствует');
  assert.ok(first.headers.get('last-modified'));

  const cached = await fetch(url, { headers: { Connection: 'close', 'If-None-Match': etag } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '', '304 отдаётся без тела');

  // файл заменили — кэш инвалидируется
  fs.writeFileSync(path.join(dir, name), 'BODY-2-LONGER');
  fs.utimesSync(path.join(dir, name), new Date(), new Date(Date.now() + 5000));
  const after = await fetch(url, { headers: { Connection: 'close', 'If-None-Match': etag } });
  assert.equal(after.status, 200);
  assert.notEqual(after.headers.get('etag'), etag);
});

test('downloads-files: traversal — 400, запрещённое имя — 404 и нет в /api/v1/downloads', async (t) => {
  const dir = tempDist(t);
  fs.writeFileSync(path.join(dir, 'secrets.zip'), 'NOPE');
  const { base } = await startServer(t);
  assert.equal((await fetch(base + '/api/v1/downloads-files/..%2F..%2Fetc%2Fpasswd')).status, 400);
  assert.equal((await fetch(base + '/api/v1/downloads-files/%2e%2e%2fsecret.zip')).status, 400);
  assert.equal((await fetch(base + '/api/v1/downloads-files/secrets.zip')).status, 404);
  const res = await api(base, 'GET', '/downloads');
  assert.deepEqual(res.json.items, []);
});

test('downloads: страница отдаётся с защитными заголовками (CSP, nosniff, DENY)', async (t) => {
  const { base } = await startServer(t);
  const res = await fetch(base + '/downloads');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('/downloads: сборка-кандидат — заметная пометка у кнопок с версией; у обычной версии и на витрине её нет', async (t) => {
  // Решение владельца 21.12: на странице загрузок сервера с кандидатом должно быть видно, что
  // это кандидат, — а не только версия с суффиксом в подвале и в именах файлов.
  tempDist(t);
  const { base } = await startServer(t, { version: '1.0.0-rc.1' });
  let html = await (await fetch(base + '/downloads')).text();
  assert.match(html, /<p class="candidate-note" role="note">/);
  assert.ok(html.includes(ru['landing.dl.candidate'].replace('{version}', '1.0.0-rc.1')), 'пометка называет версию');
  // пометка — внутри раздела загрузок, до карточек платформ
  const at = html.indexOf('class="candidate-note"');
  assert.ok(at > html.indexOf('id="download"') && at < html.indexOf('class="cards"'), 'пометка над карточками');
  html = await (await fetch(base + '/downloads', { headers: { 'accept-language': 'en' } })).text();
  assert.ok(html.includes(en['landing.dl.candidate'].replace('{version}', '1.0.0-rc.1')), 'английская пометка');

  // обычная версия — без пометки
  const { base: stable } = await startServer(t, { version: '1.0.0' });
  html = await (await fetch(stable + '/downloads')).text();
  assert.doesNotMatch(html, /candidate-note/);

  // витрина собирается из стабильного релиза — пометки там нет даже с суффиксом в версии
  assert.doesNotMatch(landingHtml({ locale: 'ru', host: 'pages', version: '1.0.0-rc.1', items: [] }), /candidate-note/);
  assert.match(landingHtml({ locale: 'ru', host: 'server', version: '1.0.0-rc.1', items: [] }), /candidate-note/);
  assert.deepEqual(['1.0.0-rc.1', '0.6.31-pre.2', '1.0.0', ''].map(isPrerelease), [true, true, false, false]);
  // стиль пометки — общий файл стилей сервера и витрины
  const css = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'site.css'), 'utf8');
  assert.match(css, /\.candidate-note \{[^}]*border: 1px solid var\(--warn\)/);
});
