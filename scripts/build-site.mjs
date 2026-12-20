// Сборка витрины GitHub Pages из того же шаблона, что рендерит /downloads на
// сервере (server/landing.mjs). Две статичные страницы без скриптов — русская
// (index.html) и английская (index-en.html), каждая со своим canonical и
// hreflang; sitemap — из того же списка страниц.
//
// Запуск: node scripts/build-site.mjs [каталог]   (по умолчанию site-dist)
// В git лежат только источники (site/architecture*.html, robots.txt, уникальные
// картинки в site/assets/); страницы, стили, шрифты и sitemap собирает CI
// (.github/workflows/deploy-pages.yml). Стражи — server/test/site-build.test.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { t } from '../client/lib/i18n.mjs';
import { esc, landingHtml, releaseItems } from '../server/landing.mjs';

const root = path.resolve(import.meta.dirname, '..');

// Адрес витрины: должен совпадать с robots.txt (проверяет site-build.test.mjs)
export const SITE_URL = 'https://flint-sega.github.io/enotdesk/';

// Страницы витрины: file — имя в каталоге сборки, locale — язык страницы.
// x-default (hreflang без языка) ведёт на английскую.
export const PAGES = [
  { file: 'index.html', locale: 'ru' },
  { file: 'index-en.html', locale: 'en' },
];
export const DEFAULT_PAGE = PAGES.find((p) => p.locale === 'en');

// Страницы схемы (артефакт archify) — копируются как есть.
const DIAGRAMS = ['architecture.html', 'architecture-en.html'];

// Общие ассеты: из assets/ репозитория (те же файлы, что сервер отдаёт с /brand/)
const SHARED_ASSETS = [
  'enot-brand-72.png', 'hero-neon.webp', 'hero-neon-1100.webp', 'hero-neon-square.webp',
  'inter-cyrillic.woff2', 'inter-latin.woff2',
  'jetbrains-mono-cyrillic.woff2', 'jetbrains-mono-latin.woff2',
  'unbounded-cyrillic.woff2', 'unbounded-latin.woff2',
];
// Только витрине: снимки схемы, значок и карточки для соцсетей (site/assets/)
const SITE_ASSETS = ['architecture.webp', 'architecture-en.webp', 'favicon.png', 'og-neon.png', 'social-preview.png'];

const PRELOAD_FONTS = { ru: ['inter-latin', 'inter-cyrillic'], en: ['inter-latin'] };

const pageUrl = (file) => (file === 'index.html' ? SITE_URL : `${SITE_URL}${file}`);
const ogLocale = (locale) => (locale === 'ru' ? 'ru_RU' : 'en_US');

function head({ file, locale }) {
  const title = t('landing.meta.title', {}, locale);
  const desc = t('landing.meta.desc', {}, locale);
  const other = PAGES.find((p) => p.locale !== locale);
  const alternates = PAGES.map((p) => `<link rel="alternate" hreflang="${p.locale}" href="${pageUrl(p.file)}">`).join('') +
    `<link rel="alternate" hreflang="x-default" href="${pageUrl(DEFAULT_PAGE.file)}">`;
  const preload = PRELOAD_FONTS[locale].map((f) => `<link rel="preload" href="assets/${f}.woff2" as="font" type="font/woff2" crossorigin>`).join('');
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${esc(title)}</title><meta name="description" content="${esc(desc)}">` +
    `<meta property="og:type" content="website"><meta property="og:site_name" content="EnotDesk">` +
    `<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">` +
    `<meta property="og:url" content="${pageUrl(file)}">` +
    `<meta property="og:image" content="${SITE_URL}assets/og-neon.png">` +
    `<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">` +
    `<meta property="og:locale" content="${ogLocale(locale)}">` +
    `<meta property="og:locale:alternate" content="${ogLocale(other.locale)}">` +
    `<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}">` +
    `<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${SITE_URL}assets/og-neon.png">` +
    `<link rel="canonical" href="${pageUrl(file)}">${alternates}` +
    `<meta name="theme-color" content="#020D0B">` +
    `<link rel="icon" href="assets/favicon.png" type="image/png">${preload}` +
    `<link rel="stylesheet" href="theme.css"><link rel="stylesheet" href="site.css"></head>`;
}

export function sitePage({ file, locale }) {
  const langLinks = PAGES.map((p) => ({ locale: p.locale, href: p.file }));
  return head({ file, locale }) +
    `<body class="aurora-bg">${landingHtml({ locale, host: 'pages', assetsBase: 'assets/', langLinks, items: releaseItems() })}</body></html>`;
}

// Стили темы с путями витрины: на сервере шрифты лежат на /brand/, здесь — рядом со страницей.
export function siteThemeCss() {
  const css = fs.readFileSync(path.join(root, 'web/theme.css'), 'utf8');
  return css.replaceAll("url('/brand/", "url('assets/");
}

function sitemap() {
  // языковая пара — с hreflang-альтернативами (включая x-default — английская)
  const defaultPage = PAGES.find((p) => p.locale === 'en');
  const alt = [...PAGES.map((p) => [p.locale, p.file]), ['x-default', defaultPage.file]]
    .map(([lang, file]) => `    <xhtml:link rel="alternate" hreflang="${lang}" href="${pageUrl(file)}"/>`).join('\n');
  const page = (file, priority) =>
    `  <url>\n    <loc>${pageUrl(file)}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>${priority}</priority>\n${alt}\n  </url>`;
  const plain = (file) => `  <url>\n    <loc>${pageUrl(file)}</loc>\n    <changefreq>monthly</changefreq>\n    <priority>0.6</priority>\n  </url>`;
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n' +
    [page('index.html', '1.0'), page('index-en.html', '0.9'), plain('architecture.html'), plain('architecture-en.html')].join('\n') +
    '\n</urlset>\n';
}

// Собирает витрину в outDir (создаёт при необходимости, файлы перезаписывает) и
// возвращает список записанных файлов относительно outDir.
export function buildSite(outDir) {
  const written = [];
  const write = (rel, data) => {
    const full = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
    written.push(rel);
  };
  const copy = (src, rel) => write(rel, fs.readFileSync(path.join(root, src)));

  for (const p of PAGES) write(p.file, sitePage(p));
  write('sitemap.xml', sitemap());
  write('theme.css', siteThemeCss());
  copy('web/site.css', 'site.css');
  copy('web/grain.svg', 'grain.svg');
  for (const name of DIAGRAMS) copy(`site/${name}`, name);
  copy('site/robots.txt', 'robots.txt');
  for (const name of SHARED_ASSETS) copy(`assets/${name}`, `assets/${name}`);
  for (const name of SITE_ASSETS) copy(`site/assets/${name}`, `assets/${name}`);
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = path.resolve(process.argv[2] ?? 'site-dist');
  const files = buildSite(out);
  console.log(`Витрина собрана: ${path.relative(process.cwd(), out) || out} — ${files.length} файлов`);
  for (const f of files) console.log(`  ${f}`);
}
