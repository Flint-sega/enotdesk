// Один шаблон страницы для витрины (GitHub Pages) и страницы загрузок сервера
// (/downloads): шапка, герой, «С чего начать», «Скачать», «Как пользоваться»,
// «Возможности», «Для команды», футер. Чистый модуль без сети и файловой системы:
// тексты — только из общего словаря (t(), ключи landing.* и server.*), раскладка —
// web/site.css, токены — web/theme.css.
//
// Хост решает, какие секции показывать. На сервере нет «Своего сервера», «Как
// устроено» и руководств (они живут на GitHub), маршрут «по ссылке» и карточка
// помощи по ссылке — от выключателя. Внешние ссылки есть только на витрине:
// окно оператора не уходит вовне. Витрину собирает scripts/build-site.mjs.

import { t } from '../client/lib/i18n.mjs';

const REPO = 'https://github.com/Flint-sega/enotdesk';
const RELEASE = `${REPO}/releases/latest`;

// Сборки официального релиза, на которые ведут карточки витрины. Имена — как в
// артефактах release.yml (artifactName в build/electron-builder.yml); страж
// site-build.test.mjs сверяет список с конфигурацией упаковщика.
const RELEASE_ITEMS = [
  { platform: 'win32', arch: 'x64', name: 'EnotDesk-win-x64.exe' },
  { platform: 'win32', arch: 'x64', name: 'EnotDesk-win-x64-setup.exe' },
  { platform: 'darwin', arch: 'arm64', name: 'EnotDesk-mac-arm64.dmg' },
  { platform: 'darwin', arch: 'arm64', name: 'EnotDesk-mac-arm64.zip' },
  { platform: 'linux', arch: 'x86_64', name: 'EnotDesk-linux-x86_64.AppImage' },
];

// Руководства для людей (docs/guides) — только на витрине.
const GUIDES = [
  ['client', 'landing.guides.client'],
  ['operator', 'landing.guides.operator'],
  ['server-admin', 'landing.guides.admin'],
  ['unattended', 'landing.guides.unattended'],
  ['troubleshooting', 'landing.guides.troubleshooting'],
];

const PLATFORMS = [
  { key: 'win32', label: 'Windows', icon: 'windows' },
  { key: 'darwin', label: 'macOS', icon: 'apple' },
  { key: 'linux', label: 'Linux', icon: 'linux' },
];

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const ICONS = {
  alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  play: '<polygon points="7 4 20 12 7 20 7 4"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11.5 14.5 15.5 9.5"/>',
  bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.2-3 3.5"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7.1l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7.1l1.7-1.7"/>',
  headset: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="13" width="4" height="7" rx="1.5"/><rect x="17" y="13" width="4" height="7" rx="1.5"/><path d="M19 20a3 3 0 0 1-3 2h-2"/>',
  chevron: '<polyline points="9 6 15 12 9 18"/>',
  monitor: '<rect x="3" y="4" width="18" height="13" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/><circle cx="12" cy="10.5" r="2"/>',
  playCircle: '<circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/>',
  idCard: '<rect x="2" y="5" width="20" height="14" rx="2"/><circle cx="8.5" cy="11" r="1.8"/><path d="M5.6 15.6c.7-1.3 1.7-2.1 2.9-2.1s2.2.8 2.9 2.1"/><line x1="14.5" y1="10" x2="19" y2="10"/><line x1="14.5" y1="13.5" x2="19" y2="13.5"/>',
  checkCircle: '<circle cx="12" cy="12" r="10"/><polyline points="8 12.4 11 15.4 16 9.6"/>',
  heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 3 8.5c0 2.3 1.5 4.05 3 5.5l6 6z"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  userCheck: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/>',
  server: '<rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/>',
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  swap: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  clipboard: '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/>',
  book: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
  apple: '<path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/>',
  windows: '<path d="M0 0h11.377v11.372H0zM12.623 0H24v11.372H12.623zM0 12.623h11.377V24H0zM12.623 12.623H24V24h-11.377z"/>',
  linux: '<path d="M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z"/>',
};

export function icon(name) {
  const filled = ['apple', 'windows', 'linux', 'heart'].includes(name);
  const paint = filled
    ? 'fill="currentColor"'
    : 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  return `<svg viewBox="0 0 24 24" ${paint} aria-hidden="true">${ICONS[name] ?? ''}</svg>`;
}

function formatSize(bytes, locale) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['server.units.b', 'server.units.kb', 'server.units.mb', 'server.units.gb'].map((k) => t(k, {}, locale));
  let n = bytes; let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

// Подпись типа сборки по имени файла (владелец, 06.10): портативная или установщик.
// Файл без «setup» — портативный (win-одиночка, mac zip, AppImage); «setup» и .dmg — установщик.
function fileKind(name) {
  return /setup|\.dmg$/i.test(String(name)) ? 'installer' : 'portable';
}

// Главная сборка карточки: на Mac — установщик .dmg, на Windows — портативная
// (продукт «без установки»), иначе — самая свежая. Карточка ведёт на неё,
// остальные сборки — строками ниже.
function primaryFile(platform, sorted) {
  if (platform.key === 'darwin') return sorted.find((f) => /\.dmg$/i.test(f.name)) ?? sorted[0];
  if (platform.key === 'win32') return sorted.find((f) => fileKind(f.name) === 'portable') ?? sorted[0];
  return sorted[0];
}

function platformCard(platform, files, locale) {
  const headInner = `<span class="os-icon">${icon(platform.icon)}</span>` +
    `<div><h3>${esc(platform.label)}</h3><p class="req">${esc(t(`server.req.${platform.key}`, {}, locale))}</p></div>`;
  if (!files.length) {
    return `<article class="card platform-card rise"><div class="card-head">${headInner}</div><p class="meta">${esc(t('server.notReady', {}, locale))}</p><span class="soon">${esc(t('server.soon', {}, locale))}</span></article>`;
  }
  // Все сборки платформы (portable и setup оба актуальны — ревью 04.10):
  // свежей — первый ряд, сортировка по mtime убывания.
  const sorted = [...files].sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
  const main = primaryFile(platform, sorted);
  const rows = sorted.map((f) => {
    const kind = fileKind(f.name);
    const meta = [formatSize(f.size, locale), f.arch].filter(Boolean).join(' · ');
    return `<a class="file-row" href="${esc(f.url)}">${icon('download')}<span class="file">${esc(f.name)}</span>` +
      `<span class="kind kind-${kind}">${esc(t(`server.kind.${kind}`, {}, locale))}</span>` +
      (meta ? `<span class="meta">${esc(meta)}</span>` : '') + `</a>`;
  }).join('');
  return `<article class="card platform-card active rise"><a class="card-head card-link" href="${esc(main.url)}" aria-label="${esc(t('server.download', {}, locale))} ${esc(platform.label)}">${headInner}${icon('chevron')}</a>` +
    `<div class="file-rows">${rows}</div></article>`;
}

// ---- секции ----

function insecureBanner(locale) {
  return `<div class="insecure-warn" role="alert">${icon('alert')}<span>${esc(t('server.insecureBanner', {}, locale))}</span></div>`;
}

function secHead(locale, eyebrowKey, titleKey, leadKey = null) {
  return `<div class="sec-head"><p class="eyebrow">${esc(t(eyebrowKey, {}, locale))}</p><h2>${esc(t(titleKey, {}, locale))}</h2>` +
    (leadKey ? `<p class="sec-lead">${esc(t(leadKey, {}, locale))}</p>` : '') + `</div>`;
}

// how / download — адреса кнопок шапки: на самой странице это якоря, на /invite —
// те же разделы страницы загрузок
export function siteHeader({ locale, host, assetsBase, home, langLinks, how = '#how', download = '#download' }) {
  const lang = langLinks?.length
    ? `<div class="lang" role="group" aria-label="${esc(t('landing.lang.aria', {}, locale))}">` +
      langLinks.map((l) => `<a class="lang-btn${l.locale === locale ? ' on' : ''}" href="${esc(l.href)}" hreflang="${esc(l.locale)}"${l.locale === locale ? ' aria-current="page"' : ''}>${l.locale === 'ru' ? 'RU' : 'EN'}</a>`).join('') +
      `</div>`
    : '';
  // на сервере «Оператор» ведёт в программу оператора; окно оператора не уходит вовне —
  // на витрине этой кнопки нет
  const operator = host === 'server'
    ? `<a class="nav-btn" href="/operator" aria-label="${esc(t('server.nav.ariaOperator', {}, locale))}">${icon('monitor')}<span>${esc(t('server.nav.operator', {}, locale))}</span></a>`
    : '';
  // на узком экране подписи прячутся (span display:none) — имена кнопок держат aria-label
  return `<header class="site-head"><div class="wrap"><div class="head-inner">` +
    `<a class="brand" href="${esc(home)}"><img src="${esc(assetsBase)}enot-brand-72.png" alt="" width="40" height="40">` +
    `<span class="brand-name">Enot<span class="grad">Desk</span></span></a>` +
    `<nav class="head-nav" aria-label="${esc(t('server.nav.ariaMain', {}, locale))}">${lang}` +
    `<a class="nav-btn" href="${esc(how)}" aria-label="${esc(t('landing.nav.how', {}, locale))}">${icon('headset')}<span>${esc(t('landing.nav.how', {}, locale))}</span></a>` +
    operator +
    `<a class="btn" href="${esc(download)}" aria-label="${esc(t('server.download', {}, locale))}">${icon('download')}<span>${esc(t('server.download', {}, locale))}</span></a>` +
    `</nav></div></div></header>`;
}

function hero(locale, assetsBase) {
  return `<section class="wrap hero"><div class="hero-copy">` +
    `<p class="eyebrow">${esc(t('landing.hero.eyebrow', {}, locale))}</p><h1>Enot<span class="grad">Desk</span></h1>` +
    `<p class="lead">${esc(t('landing.hero.lead', {}, locale))}</p>` +
    `<p class="cta"><a class="btn" href="#download">${icon('download')}<span>${esc(t('server.download', {}, locale))}</span></a>` +
    `<a class="btn ghost" href="#how">${icon('play')}<span>${esc(t('landing.nav.how', {}, locale))}</span></a></p>` +
    `<ul class="chips"><li>${icon('lock')}<span>${esc(t('server.chip.noInstall', {}, locale))}</span></li>` +
    `<li>${icon('checkCircle')}<span>${esc(t('landing.hero.chip.consent', {}, locale))}</span></li>` +
    `<li>${icon('shield')}<span>${esc(t('landing.hero.chip.server', {}, locale))}</span></li></ul>` +
    // data-full-bleed: арт уходит до правого края экрана намеренно (макет 20.10)
    `</div><picture class="hero-art" data-full-bleed><source media="(max-width: 640px)" srcset="${esc(assetsBase)}hero-neon-square.webp">` +
    `<img src="${esc(assetsBase)}hero-neon.webp" srcset="${esc(assetsBase)}hero-neon-1100.webp 1100w, ${esc(assetsBase)}hero-neon.webp 1774w" sizes="(max-width: 1024px) 100vw, 78vw" alt="${esc(t('server.mascotAlt', {}, locale))}" width="1774" height="887" fetchpriority="high" data-full-bleed></picture></section>`;
}

// «С чего начать»: три маршрута карточками-ссылками на разделы этой же страницы
function startSection(locale, guestHelp) {
  const route = (href, ico, titleKey, textKey) =>
    `<a class="card route rise" href="${href}"><span class="route-ico">${icon(ico)}</span>` +
    `<h3>${esc(t(titleKey, {}, locale))}</h3><p>${esc(t(textKey, {}, locale))}</p></a>`;
  return `<section id="start" class="wrap section">${secHead(locale, 'landing.start.eyebrow', 'landing.start.h2')}` +
    `<div class="routes${guestHelp ? '' : ' cols-2'}">${route('#how-helped', 'headset', 'landing.start.helped.t', 'landing.start.helped.p')}` +
    (guestHelp ? route('#how-helper', 'link', 'landing.start.helper.t', 'landing.start.helper.p') : '') +
    `${route('#team', 'users', 'landing.start.team.t', 'landing.start.team.p')}</div></section>`;
}

// Сборка-кандидат: в версии есть суффикс после дефиса (1.0.0-rc.1) — как у предрелиза GitHub
export function isPrerelease(version) {
  return /-/.test(version ?? '');
}

function downloadSection(locale, host, items, version = '') {
  const byPlatform = new Map();
  for (const f of items) {
    if (!byPlatform.has(f.platform)) byPlatform.set(f.platform, []);
    byPlatform.get(f.platform).push(f);
  }
  const cards = PLATFORMS.map((p) => platformCard(p, byPlatform.get(p.key) || [], locale)).join('');
  const pages = host === 'pages';
  // на витрине рядом с карточками — куда идти за своим сервером; на сервере он уже свой
  const hostNote = pages
    ? `<div class="side-note"><h3>${esc(t('landing.dl.server.t', {}, locale))}</h3><p>${esc(t('landing.dl.server.p', {}, locale))}</p>` +
      `<p class="cta"><a class="btn ghost" href="#self-host">${icon('server')}<span>${esc(t('landing.dl.server.cta', {}, locale))}</span></a></p></div>`
    : '';
  const more = pages
    ? `<p class="more-links">${esc(t('landing.dl.more', {}, locale))} <a href="${RELEASE}">${esc(t('landing.dl.all', {}, locale))}</a> · ` +
      `<a href="${RELEASE}/download/enotdesk-server.tar.gz">enotdesk-server.tar.gz</a></p>` +
      // разделители — обычным текстом между ссылками: на узком экране строка переносится
    `<p class="more-links">${esc(t('landing.dl.repo', {}, locale))} <a href="${REPO}">github.com/Flint-sega/enotdesk</a> · ` +
      `${esc(t('landing.dl.license', {}, locale))} <a href="${REPO}/blob/main/LICENSE">AGPL-3.0</a></p>`
    : '';
  const note = (ico, title, text) => `<div class="note-card rise">${icon(ico)}<div><h3>${title}</h3><p>${text}</p></div></div>`;
  // сборка-кандидат (1.0.0-rc.1) видна у кнопок загрузки, а не только в подвале; только на
  // сервере — витрина собирается из стабильного релиза
  const candidate = host === 'server' && isPrerelease(version)
    ? `<p class="candidate-note" role="note">${icon('alert')}<span>${esc(t('landing.dl.candidate', { version }, locale))}</span></p>`
    : '';
  return `<section id="download" class="wrap section">${secHead(locale, 'server.download', 'server.downloadFor', pages ? 'landing.dl.lead.pages' : 'landing.dl.lead.server')}${candidate}` +
    `<div class="download-layout"><div class="cards">${cards}</div>${hostNote}</div>` +
    `<div class="notes">${note('swap', esc(t('landing.dl.difference.t', {}, locale)), esc(t('landing.dl.difference', {}, locale)))}` +
    `${note('help', esc(t('landing.dl.firstRun.t', {}, locale)), esc(t('landing.dl.firstRun.p', {}, locale)))}</div>` +
    `<p class="meta platforms-note">${esc(t('landing.dl.platformsNote', {}, locale))}</p>${more}</section>`;
}

// Четыре шага нумерованным списком: steps — пары ключей [заголовок, текст];
// третий шаг получателя дополнен ссылкой для помощника
function stepList(locale, steps, icons, anchor, partTitleKey, step3Extra = '') {
  const items = steps.map(([titleKey, textKey], i) =>
    `<li class="step rise"><div class="step-head"><span class="step-num">${i + 1}</span>${icon(icons[i])}</div>` +
    `<h3>${esc(t(titleKey, {}, locale))}</h3><p>${esc(t(textKey, {}, locale))}${i === 2 ? step3Extra : ''}</p></li>`).join('');
  return `<div class="how-part" id="${anchor}"><h3 class="how-title">${esc(t(partTitleKey, {}, locale))}</h3><ol class="steps">${items}</ol></div>`;
}

function howSection(locale, host, guestHelp) {
  // шаги получателя — server.step* (ключи .title/.text), шаги помогающего — landing.how.*
  const step = (k) => [`${k}.title`, `${k}.text`];
  const how = (k) => [`${k}.t`, `${k}.p`];
  const helped = stepList(locale, ['server.step1', 'server.step2', 'server.step3', 'server.step4'].map(step),
    ['link', 'playCircle', 'idCard', 'checkCircle'], 'how-helped', 'landing.how.helped.h3',
    guestHelp ? esc(t('landing.how.step3.link', {}, locale)) : '');
  // помогающему без ссылки — вход по аккаунту (другие первые два шага)
  const first = guestHelp ? ['landing.how.helper.step1', 'landing.how.helper.step2'] : ['landing.how.op.step1', 'landing.how.op.step2'];
  const helper = stepList(locale, [...first, 'landing.how.helper.step3', 'landing.how.helper.step4'].map(how),
    guestHelp ? ['link', 'headset', 'userCheck', 'checkCircle'] : ['monitor', 'idCard', 'userCheck', 'checkCircle'], 'how-helper', 'landing.how.helper.h3');
  // руководства — на GitHub, только на витрине
  const guides = host === 'pages'
    ? `<p class="cta how-guides"><a class="btn ghost" href="${REPO}/blob/main/docs/guides/client.md">${icon('book')}<span>${esc(t('landing.how.helped.h3', {}, locale))} — ${esc(t('landing.how.guide', {}, locale))}</span></a>` +
      `<a class="btn ghost" href="${REPO}/blob/main/docs/guides/operator.md">${icon('book')}<span>${esc(t('landing.how.helper.h3', {}, locale))} — ${esc(t('landing.how.guide', {}, locale))}</span></a></p>`
    : '';
  return `<section id="how" class="wrap section">${secHead(locale, 'landing.how.eyebrow', 'landing.how.h2')}` +
    `<div class="how-grid">${helped}${helper}</div>${guides}</section>`;
}

// карточка с иконкой: [иконка, ключ заголовка, ключ текста, дополнение внутри карточки]
function card(locale, [ico, titleKey, textKey, extra = '']) {
  return `<article class="card f-card rise"><span class="f-ico">${icon(ico)}</span>` +
    `<h3>${esc(t(titleKey, {}, locale))}</h3><p>${esc(t(textKey, {}, locale))}</p>${extra}</article>`;
}

function featuresSection(locale, host) {
  // «в сеансе»: иконки-чипы вместо перечисления в тексте
  const sessionChips = `<p class="f-chips" aria-hidden="true">${['chat', 'swap', 'clipboard', 'terminal'].map((i) => `<span class="chip">${icon(i)}</span>`).join('')}</p>`;
  const cards = [
    ['bolt', 'landing.feat.noInstall.t', 'landing.feat.noInstall.p'],
    ['lock', 'landing.feat.consent.t', 'landing.feat.consent.p'],
    ['link', 'landing.feat.link.t', 'landing.feat.link.p'],
    ['monitor', 'landing.feat.browser.t', 'landing.feat.browser.p'],
    ['swap', 'landing.feat.session.t', 'landing.feat.session.p', sessionChips],
  ];
  // на сервере карточка «ваш сервер» лишняя — он уже свой
  if (host === 'pages') cards.push(['server', 'landing.feat.server.t', 'landing.feat.server.p']);
  return `<section id="features" class="wrap section">${secHead(locale, 'landing.feat.eyebrow', 'landing.feat.h2')}` +
    `<div class="feature-grid">${cards.map((c) => card(locale, c)).join('')}</div></section>`;
}

function teamSection(locale, host) {
  const cards = [
    ['idCard', 'landing.team.roles.t', 'landing.team.roles.p'],
    ['lock', 'landing.team.unattended.t', 'landing.team.unattended.p'],
  ];
  // хаб — отдельная опциональная служба; на странице сервера неизвестно, стоит ли она
  if (host === 'pages') cards.push(['inbox', 'landing.team.hub.t', 'landing.team.hub.p']);
  return `<section id="team" class="wrap section">${secHead(locale, 'landing.team.eyebrow', 'landing.team.h2')}` +
    `<div class="card-grid${cards.length === 2 ? ' cols-2' : ''}">${cards.map((c) => card(locale, c)).join('')}</div></section>`;
}

function guidesSection(locale) {
  const links = GUIDES.map(([file, key]) =>
    `<a class="card guide-card rise" href="${REPO}/blob/main/docs/guides/${file}.md">${icon('book')}<span>${esc(t(key, {}, locale))}</span>${icon('external')}</a>`).join('');
  return `<section id="guides" class="wrap section">${secHead(locale, 'landing.guides.eyebrow', 'landing.guides.h2', 'landing.guides.p')}` +
    `<div class="guide-grid">${links}</div></section>`;
}

function hostSection(locale) {
  const cmd = 'curl -fsSL https://raw.githubusercontent.com/Flint-sega/enotdesk/main/scripts/quick-setup.sh | sudo bash';
  return `<section id="self-host" class="wrap section">${secHead(locale, 'landing.host.eyebrow', 'landing.host.h2', 'landing.host.p')}` +
    `<div class="card host-card rise"><pre><code>${esc(cmd)}</code></pre>` +
    `<p class="cta"><a class="btn ghost" href="${REPO}#quick-start">${icon('book')}<span>${esc(t('landing.host.cta.install', {}, locale))}</span></a>` +
    `<a class="btn ghost" href="${REPO}/blob/main/docs/guides/server-admin.md">${icon('book')}<span>${esc(t('landing.host.cta.admin', {}, locale))}</span></a></p>` +
    `<p class="meta">${esc(t('landing.host.note', {}, locale))}</p></div></section>`;
}

function archSection(locale, assetsBase, base) {
  const en = locale === 'en';
  return `<section id="built" class="wrap section">${secHead(locale, 'landing.arch.eyebrow', 'landing.arch.h2', 'landing.arch.p')}` +
    `<figure class="shot rise"><img src="${esc(assetsBase)}${en ? 'architecture-en.webp' : 'architecture.webp'}" alt="${esc(t('landing.arch.alt', {}, locale))}" loading="lazy">` +
    `<figcaption class="shot-note"><a class="btn ghost" href="${esc(base)}${en ? 'architecture-en.html' : 'architecture.html'}">${icon('play')}<span>${esc(t('landing.arch.cta', {}, locale))}</span></a></figcaption></figure></section>`;
}

function siteFooter(locale, host, version) {
  if (host === 'server') {
    return `<footer class="site-foot"><div class="wrap"><div class="foot-inner">` +
      `<p>EnotDesk <span class="foot-ver">v${esc(version)}</span></p>` +
      `<p class="foot-love">${icon('heart')}<span>${esc(t('app.care', {}, locale))}</span></p></div></div></footer>`;
  }
  // переключатель языка — в шапке; в подвале только руководства и проект
  return `<footer class="site-foot"><div class="wrap"><div class="foot-inner">` +
    `<p>${esc(t('landing.foot.tagline', {}, locale))}</p>` +
    `<p class="foot-links"><a href="#guides">${esc(t('landing.foot.guides', {}, locale))}</a> · ` +
    `<a href="${REPO}">GitHub</a> · <a href="${REPO}/blob/main/LICENSE">AGPL-3.0</a></p>` +
    `</div></div></footer>`;
}

// Тело страницы: <body class="aurora-bg">…</body> собирает вызывающий (page() на сервере,
// build-site.mjs на витрине).
//   host       'server' | 'pages'
//   assetsBase префикс картинок и шрифтов: '/brand/' на сервере, 'assets/' на витрине
//   base       префикс страниц витрины (на Pages обе страницы в корне — пусто)
//   langLinks  [{ locale, href }] — переключатель RU/EN ссылками; на сервере его нет
//   items      сборки для карточек «Скачать»
export function landingHtml({
  locale = 'ru',
  host = 'server',
  assetsBase = '/brand/',
  base = '',
  langLinks = null,
  items = [],
  version = '',
  guestHelp = true,
  insecure = false,
}) {
  const pages = host === 'pages';
  const home = pages ? `${base}${locale === 'en' ? 'index-en.html' : 'index.html'}` : '/downloads';
  return (insecure ? insecureBanner(locale) : '') +
    `<a class="skip-link" href="#main">${esc(t('landing.skip', {}, locale))}</a>` +
    siteHeader({ locale, host, assetsBase, home, langLinks }) +
    `<main id="main">` + hero(locale, assetsBase) + startSection(locale, guestHelp) +
    downloadSection(locale, host, items, version) + howSection(locale, host, guestHelp) +
    featuresSection(locale, host) + teamSection(locale, host) +
    (pages ? guidesSection(locale) + hostSection(locale) + archSection(locale, assetsBase, base) : '') +
    `</main>` + siteFooter(locale, host, version);
}

// Сборки официального релиза для витрины: те же карточки, что на сервере, без размеров.
export function releaseItems() {
  return RELEASE_ITEMS.map((f) => ({ ...f, size: 0, mtimeMs: 0, url: `${RELEASE}/download/${encodeURIComponent(f.name)}` }));
}

export { REPO, RELEASE, RELEASE_ITEMS, GUIDES, PLATFORMS, insecureBanner, siteFooter };
