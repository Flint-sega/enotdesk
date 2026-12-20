// Оболочка серверных страниц (/downloads, /invite, /operator): каркас страницы,
// приглашение и страница оператора. Содержание страницы загрузок — landing.mjs
// (один шаблон с витриной GitHub Pages: шапка, герой, «С чего начать», «Скачать»,
// «Как пользоваться»). Чистый модуль без сети — app.mjs только маршрутизирует.
// Тексты — из общего словаря i18n (spec §i18n), язык выбирает app.mjs по
// Accept-Language. Раскладка — /web/site.css, токены — /web/theme.css.

import { readFileSync } from 'node:fs';
import { t } from '../client/lib/i18n.mjs';
import { esc, icon, landingHtml, siteHeader, siteFooter, insecureBanner } from './landing.mjs';

// R16i.2: честный режим без TLS. Схема — из ENOT_PUBLIC_URL, иначе из
// x-forwarded-proto (обратный прокси), иначе прямой http сокета. На loopback
// (127.0.0.1/localhost/::1) плашки нет: локальное использование безопасно.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isInsecurePage(req, publicUrl) {
  const hostname = String(req?.headers?.host ?? '').replace(/:\d+$/, '').toLowerCase();
  if (LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost')) return false;
  const url = String(publicUrl ?? '').trim().toLowerCase();
  if (url) return !url.startsWith('https');
  const proto = String(req?.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return proto !== 'https';
}

function page(res, title, bodyHtml, locale) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self'; connect-src 'self'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  res.end(`<!doctype html><html lang="${esc(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${esc(title)}</title><link rel="icon" href="/brand/enot-brand-72.png" type="image/png">` +
    `<link rel="stylesheet" href="/web/theme.css"><link rel="stylesheet" href="/web/site.css"></head><body class="aurora-bg">${bodyHtml}</body></html>`);
}

// guestHelp — выключатель помощи по ссылке (security.guestHelp): страница без
// маршрута «по ссылке» и без подсказки о ссылке в шагах
function downloadsHtml(items, version, locale, insecure = false, guestHelp = true) {
  return landingHtml({ locale, host: 'server', items, version, guestHelp, insecure });
}

function inviteHtml(version, locale, insecure = false) {
  // Токен в #fragment читает web/invite.js: форма принятия прямо на странице
  // (спека владельца 02.10 — «ссылка-тупик» больше не тупик); без JS работает
  // прежний путь «откройте приложение».
  const header = siteHeader({ locale, host: 'server', assetsBase: '/brand/', home: '/downloads', how: '/downloads#how', download: '/downloads#download' });
  return (insecure ? insecureBanner(locale) : '') + header +
    `<main class="wrap invite-page"><section class="invite-card rise">` +
    `<img class="avatar" src="/brand/enot-avatar.webp" alt="" width="96" height="96">` +
    `<p class="eyebrow">${esc(t('server.invite.eyebrow', {}, locale))}</p>` +
    `<h1>${esc(t('server.invite.title', {}, locale))}</h1>` +
    `<p class="lead" id="invite-lead">${esc(t('server.invite.lead', {}, locale))}</p>` +
    `<p class="lead" id="invite-lead-form" hidden>${esc(t('server.invite.leadForm', {}, locale))}</p>` +
    `<section id="invite-accept" hidden>
      <h2>${esc(t('server.invite.acceptTitle', {}, locale))}</h2>
      <form id="invite-accept-form">
        <label for="invite-name">${esc(t('server.invite.name', {}, locale))}</label>
        <input id="invite-name" name="name" autocomplete="name" required>
        <label for="invite-login">${esc(t('server.invite.login', {}, locale))}</label>
        <input id="invite-login" name="login" autocomplete="username" required>
        <label for="invite-password">${esc(t('server.invite.password', {}, locale))}</label>
        <input id="invite-password" name="password" type="password" autocomplete="new-password" required>
        <button class="btn" type="submit">${esc(t('server.invite.submit', {}, locale))}</button>
      </form>
      <p class="form-error" id="invite-error" aria-live="polite"></p>
      <div id="invite-ok" hidden>
        <p class="note">${esc(t('server.invite.ok', {}, locale))}</p>
        <p class="cta"><a class="btn" href="/operator">${icon('play')}<span>${esc(t('server.invite.signIn', {}, locale))}</span></a></p>
      </div>
    </section>` +
    `<div id="invite-landing"><p class="cta"><a class="btn" href="/downloads">${icon('download')}<span>${esc(t('server.invite.open', {}, locale))}</span></a></p>` +
    `<p class="meta">${esc(t('server.invite.note', {}, locale))}</p></div>` +
    `</section></main>` +
    `<script src="/web/invite.js" type="module"></script>` +
    siteFooter(locale, 'server', version);
}

// Браузерный оператор: разметка живёт в web/operator.html (её проверяет контракт-тест),
// сервер подставляет только язык, заголовок, версию и признак помощи по ссылке
// (security.guestHelp). JS-модули страницы отдаются статикой app.mjs (/web,
// /client/lib, /client/renderer, /client/locales — allowlist).
let operatorHtmlCache = null;

function operatorHtml(title, locale, version, guestHelp) {
  if (!operatorHtmlCache) {
    operatorHtmlCache = readFileSync(new URL('../web/operator.html', import.meta.url), 'utf8');
  }
  // replaceAll, а не replace: __LOCALE__ в разметке дважды (html lang и
  // body data-locale, который читает operator.mjs) — одноразовая замена
  // оставляла второй плейсхолдер сырым (найдено приёмочной сборкой 20.12)
  return operatorHtmlCache
    .replaceAll('__TITLE__', esc(title))
    .replaceAll('__VERSION__', esc(version))
    .replaceAll('__LOCALE__', esc(locale))
    .replaceAll('__GUEST_HELP__', guestHelp ? '1' : '0');
}

// CSP повторяет desktop (никакого inline-кода), но странице нужны свои ES-модули,
// same-origin fetch/WS и blob: для сохранения принятых файлов.
function operatorPage(res, status, locale, title, version, guestHelp = false) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self'; media-src blob:",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
  });
  res.end(operatorHtml(title, locale, version, guestHelp));
}

export { esc, page, downloadsHtml, inviteHtml, operatorPage };
