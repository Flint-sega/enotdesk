// Стражи витрины GitHub Pages (ADR 0040): она собирается из того же шаблона, что
// и /downloads, и в git не лежит — поэтому проверяется после сборки во временном
// каталоге. Сломанная ссылка, кириллица в английской странице или имя файла,
// которого нет в релизе, ловятся здесь, а не на живом сайте.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSite, PAGES, SITE_URL, siteThemeCss } from '../../scripts/build-site.mjs';
import { RELEASE_ITEMS, GUIDES, REPO, RELEASE } from '../landing.mjs';

// файлы репозитория: на Windows рабочая копия с CRLF — приводим к одним переводам строк
const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const exists = (p) => fs.existsSync(new URL(`../../${p}`, import.meta.url));
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const cyr = /[\u0400-\u04FF]/;
// текст, который t() не нашёл в словаре, попадает в разметку сырым ключом
// (не «server.t…» из имени файла enotdesk-server.tar.gz)
const rawKey = /(?<![\w-])(?:landing|server)\.[a-z0-9]/;

function build(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-site-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = buildSite(dir);
  const text = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
  return { dir, files, text, page: Object.fromEntries(PAGES.map((p) => [p.locale, text(p.file)])) };
}

test('сборка: обе страницы, sitemap, стили, шрифты и уникальные файлы витрины', async (t) => {
  const { files, page } = build(t);
  for (const f of ['index.html', 'index-en.html', 'sitemap.xml', 'theme.css', 'site.css', 'grain.svg',
    'architecture.html', 'architecture-en.html', 'robots.txt', 'assets/favicon.png', 'assets/og-neon.png',
    'assets/social-preview.png', 'assets/enot-brand-72.png', 'assets/inter-latin.woff2']) {
    assert.ok(files.includes(f), `в сборке нет ${f}`);
  }
  for (const p of PAGES) {
    const html = page[p.locale];
    assert.match(html, new RegExp(`^<!doctype html><html lang="${p.locale}"><head>`));
    assert.equal((html.match(/<h1[ >]/g) || []).length, 1, `${p.file}: заголовок h1 один`);
    assert.match(html, /<main id="main">/);
    assert.match(html, /<body class="aurora-bg">/);
    assert.doesNotMatch(html, rawKey, `${p.file}: в разметке сырой ключ словаря`);
    assert.ok(html.endsWith('</body></html>'), `${p.file}: страница закрыта`);
  }
  assert.doesNotMatch(page.en, cyr, 'в английской странице нет кириллицы');
  assert.match(page.ru, cyr, 'русская страница на русском');
  assert.notEqual(page.ru, page.en, 'страницы различаются');
});

test('ссылки и ресурсы страниц: файл сборки, https:// или существующий якорь — без корневых путей', async (t) => {
  const { dir, page } = build(t);
  for (const p of PAGES) {
    const html = page[p.locale];
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const urls = [...html.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
    for (const set of html.matchAll(/srcset="([^"]+)"/g)) urls.push(...set[1].split(',').map((c) => c.trim().split(/\s+/)[0]));
    assert.ok(urls.length > 20, `${p.file}: на странице есть ссылки`);
    for (const url of urls) {
      const label = `${p.file}: ${url}`;
      if (url.startsWith('#')) {
        assert.ok(ids.has(url.slice(1)), `${label} — якоря нет на странице`);
      } else if (url.startsWith('https://')) {
        assert.ok(url.startsWith(REPO) || url.startsWith(SITE_URL) || url.startsWith('https://raw.githubusercontent.com/Flint-sega/enotdesk/'), `${label} — посторонний домен`);
      } else {
        assert.ok(!url.startsWith('/'), `${label} — корневой путь не работает на GitHub Pages`);
        assert.ok(fs.existsSync(path.join(dir, url)), `${label} — файла нет в сборке`);
      }
    }
    // переключатель языка — обе страницы, текущая отмечена
    for (const other of PAGES) {
      assert.match(html, new RegExp(`<a class="lang-btn(?: on)?" href="${other.file}" hreflang="${other.locale}"`), `${p.file}: нет переключателя на ${other.locale}`);
    }
    assert.match(html, new RegExp(`<a class="lang-btn on" href="${p.file}"[^>]* aria-current="page"`), `${p.file}: текущий язык не отмечен`);
  }
});

test('страницы без скриптов и инлайн-стилей; в CSS нет корневых путей, все url() ведут в файл сборки', async (t) => {
  const { dir, text, page } = build(t);
  for (const p of PAGES) {
    assert.doesNotMatch(page[p.locale], /<script\b/, `${p.file}: витрина статичная, скриптов нет`);
    assert.doesNotMatch(page[p.locale], /<style\b|\sstyle="/, `${p.file}: стили — только внешние файлы`);
  }
  assert.doesNotMatch(stripComments(text('site.css')), /url\(/, 'site.css не знает путей к ассетам — они разные на сервере и на витрине');
  for (const file of ['site.css', 'theme.css']) {
    const css = stripComments(text(file));
    assert.doesNotMatch(css, /url\(\s*['"]?\//, `${file}: корневой url() не работает на GitHub Pages`);
    for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
      assert.ok(fs.existsSync(path.resolve(dir, m[1])), `${file}: url(${m[1]}) — файла нет в сборке`);
    }
  }
  // исходная тема адресует шрифты через /brand/ — сборка переписывает путь, больше ничего не меняет
  // (сборка читает файл с диска — на Windows с CRLF; сравниваем, приведя переводы строк)
  const source = read('web/theme.css');
  assert.equal(siteThemeCss().replace(/\r\n/g, '\n'), source.replaceAll("url('/brand/", "url('assets/"));
  assert.match(source, /url\('\/brand\/inter-latin\.woff2'\)/);
});

test('обязательные разделы на обеих страницах; карточки «Скачать» ведут на файлы релиза', async (t) => {
  const { page } = build(t);
  for (const p of PAGES) {
    const html = page[p.locale];
    for (const id of ['start', 'download', 'how', 'how-helped', 'how-helper', 'features', 'team', 'guides', 'self-host', 'built']) {
      assert.ok(html.includes(`id="${id}"`), `${p.file}: нет раздела #${id}`);
    }
    assert.equal((html.match(/class="step rise"/g) || []).length, 8, `${p.file}: четыре шага получателю и четыре помогающему`);
    assert.equal((html.match(/class="card route rise"/g) || []).length, 3, `${p.file}: три маршрута «С чего начать»`);
    assert.match(html, /<div class="card-grid">/, `${p.file}: на витрине в «Для команды» три карточки`);
    for (const item of RELEASE_ITEMS) {
      const url = `${RELEASE}/download/${item.name}`;
      assert.ok(html.includes(`href="${url}"`), `${p.file}: нет ссылки на ${item.name}`);
    }
    assert.ok(html.includes(`${RELEASE}/download/enotdesk-server.tar.gz`), `${p.file}: нет ссылки на серверный тарболл`);
  }
});

test('canonical и hreflang: страница указывает на себя, языковая пара взаимная, x-default — английская', async (t) => {
  const { page } = build(t);
  const ru = SITE_URL;
  const en = `${SITE_URL}${PAGES[1].file}`;
  assert.ok(page.ru.includes(`<link rel="canonical" href="${ru}">`));
  assert.ok(page.en.includes(`<link rel="canonical" href="${en}">`));
  for (const html of [page.ru, page.en]) {
    assert.ok(html.includes(`<link rel="alternate" hreflang="ru" href="${ru}">`));
    assert.ok(html.includes(`<link rel="alternate" hreflang="en" href="${en}">`));
    assert.ok(html.includes(`<link rel="alternate" hreflang="x-default" href="${en}">`), 'x-default ведёт на английскую');
    assert.ok(html.includes(`<meta property="og:image" content="${SITE_URL}assets/og-neon.png">`));
  }
  assert.ok(page.en.includes('<meta property="og:locale" content="en_US">'));
  assert.ok(page.ru.includes('<meta property="og:locale" content="ru_RU">'));
});

test('sitemap перечисляет страницы витрины; адрес витрины совпадает с robots.txt', async (t) => {
  const { text } = build(t);
  const xml = text('sitemap.xml');
  for (const f of ['index.html', 'index-en.html', 'architecture.html', 'architecture-en.html']) {
    const loc = f === 'index.html' ? SITE_URL : `${SITE_URL}${f}`;
    assert.ok(xml.includes(`<loc>${loc}</loc>`), `в sitemap нет ${loc}`);
  }
  assert.equal((xml.match(/<url>/g) || []).length, 4, 'в sitemap только страницы витрины');
  assert.match(xml, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
  assert.ok(read('site/robots.txt').includes(`Sitemap: ${SITE_URL}sitemap.xml`), 'robots.txt указывает на sitemap той же витрины');
});

test('имена сборок витрины совпадают с артефактами релиза (electron-builder и release.yml)', () => {
  const builder = read('build/electron-builder.yml');
  const release = read('.github/workflows/release.yml');
  const template = builder.match(/^artifactName:\s*"([^"]+)"/m)?.[1];
  assert.equal(template, 'EnotDesk-${os}-${arch}.${ext}');
  const osName = { win32: 'win', darwin: 'mac', linux: 'linux' };
  const ext = (name) => name.slice(name.lastIndexOf('.') + 1);
  const render = (tpl, item) => tpl.replace('${os}', osName[item.platform]).replace('${arch}', item.arch).replace('${ext}', ext(item.name));
  // общий шаблон — портативная Windows, zip и dmg на Mac
  const own = RELEASE_ITEMS.filter((i) => !(i.platform === 'win32' && i.name.includes('-setup')) && i.platform !== 'linux');
  for (const item of own) assert.equal(item.name, render(template, item), `${item.name} не выводится из artifactName упаковщика`);
  // установщик Windows — своё имя в блоке nsis
  const nsisName = builder.match(/^nsis:[\s\S]*?^\s+artifactName:\s*(\S+)/m)?.[1];
  assert.equal(nsisName, 'EnotDesk-win-x64-setup.${ext}');
  const setup = RELEASE_ITEMS.find((i) => i.platform === 'win32' && i.name.includes('-setup'));
  assert.equal(setup?.name, render(nsisName, setup), 'установщик Windows назван как в nsis.artifactName');
  // Linux: артефакт несёт версию в имени — релиз кладёт копию с постоянным именем для ссылок витрины
  assert.match(builder, /^linux:[\s\S]*?^\s+artifactName:\s*"EnotDesk-\$\{version\}-linux-\$\{arch\}\.\$\{ext\}"/m);
  assert.match(release, /cp dist\/EnotDesk-\*-linux-x86_64\.AppImage dist\/EnotDesk-linux-x86_64\.AppImage$/m);
  const appImage = RELEASE_ITEMS.find((i) => i.platform === 'linux');
  assert.equal(appImage?.name, render(template, appImage), 'карточка Linux ведёт на копию с постоянным именем');
  assert.equal(RELEASE_ITEMS.length, 5, 'портативная и установщик Windows, dmg и zip на Mac, AppImage на Linux');
  // тарболл сервера — в активах релиза
  assert.match(release, /dist\/enotdesk-server\.tar\.gz/);
  // сборки, которые выпускает release.yml, покрывают каждую платформу карточек
  assert.match(builder, /^win:\n[\s\S]*?^\s+- portable/m);
  assert.match(builder, /^mac:\n[\s\S]*?^\s+- zip\n\s+- dmg/m);
  assert.match(builder, /^linux:\n[\s\S]*?^\s+- AppImage/m);
  assert.match(release, /--win nsis/);
});

test('руководства и ссылки витрины ведут на существующие документы', () => {
  for (const [file] of GUIDES) assert.ok(exists(`docs/guides/${file}.md`), `нет docs/guides/${file}.md`);
  assert.ok(exists('docs/SERVER.md'));
});

test('страницы схемы: русская с lang="ru", обе со ссылкой назад на сайт', () => {
  const ru = read('site/architecture.html');
  const en = read('site/architecture-en.html');
  assert.match(ru, /^<!DOCTYPE html>\s*<html lang="ru"/);
  assert.match(en, /^<!DOCTYPE html>\s*<html lang="en"/);
  // ссылка — в строке заголовка (тулбар на телефоне прижат вправо и уводит её за край),
  // строка заголовка переносится, чтобы на узком экране ссылка ушла под заголовок
  assert.match(ru, /<\/h1>\s*<a class="site-home" href="index\.html"/);
  assert.match(en, /<\/h1>\s*<a class="site-home" href="index-en\.html"/);
  for (const html of [ru, en]) {
    assert.doesNotMatch(html, /class="toolbar-home"/, 'ссылка больше не в тулбаре');
    assert.match(html, /<style id="enot-site-home">\s*\/\*[\s\S]*?\*\/\s*\.header-row \{ flex-wrap: wrap; \}/);
    // страница задаёт свои размеры каждому svg (правило для самой схемы) — иконка ссылки сбрасывает их
    assert.match(html, /\.site-home > svg \{ flex: none; width: 0\.875rem; height: 0\.875rem; min-width: 0; \}/);
  }
});

test('сгенерированные страницы не лежат в git: их собирает deploy-pages.yml', () => {
  for (const f of ['site/index.html', 'site/sitemap.xml', 'site/assets/hero-neon.webp', 'site/assets/fonts/inter-latin.woff2']) {
    assert.ok(!exists(f), `${f} собирается в CI и в git не лежит`);
  }
  const wf = read('.github/workflows/deploy-pages.yml');
  assert.match(wf, /node scripts\/build-site\.mjs/);
  assert.match(wf, /path: site-dist/);
  assert.match(wf, /node-version: 24/);
  // публикация реагирует на всё, что попадает в сборку
  for (const p of ['site/**', 'server/landing.mjs', 'web/site.css', 'web/theme.css', 'client/locales/**', 'scripts/build-site.mjs']) {
    assert.ok(wf.includes(`- '${p}'`), `в триггере Pages нет пути ${p}`);
  }
  assert.match(read('.gitignore'), /^\/site-dist\/$/m);
});
