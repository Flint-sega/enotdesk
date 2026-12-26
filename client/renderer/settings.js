// Настройки: язык, адрес сервера, допуск HTTP, честный отчёт о разрешениях платформы.
// Здесь же — статус сервера: чип на главном экране и экран первого запуска (B3).
// И установка машины (службы агента) из клиента — только Windows (ADR 0029).

import { $, enot, text, show, hide, setBusy, applyI18n } from './dom.js';
import { t, setLocale, getLocale } from '../lib/i18n.mjs';
import { isNewerVersion, latestVersionFrom } from '../lib/version-check.mjs';

$('btn-settings').addEventListener('click', openSettings);
$('btn-settings-close').addEventListener('click', () => closeOverlay($('settings-overlay')));

// Окна поверх приложения (настройки, первый запуск) ведут себя как модальные
// (проход доступности 23.10): фон недоступен клавиатуре и диктору (inert),
// Escape закрывает верхнее окно, фокус возвращается туда, откуда окно открыли.
// окна лежат внутри <main> — закрываем не его, а всё, кроме самих окон
const OVERLAY_BACKGROUND = ['.topbar', '#main > :not(.overlay)', '#app-footer'];
let overlayReturnFocus = null;
export function openOverlay(el) {
  if (!document.querySelector('.overlay:not(.hidden)')) overlayReturnFocus = document.activeElement;
  for (const sel of OVERLAY_BACKGROUND) document.querySelectorAll(sel).forEach((n) => n.setAttribute('inert', ''));
  show(el);
}
export function closeOverlay(el) {
  hide(el);
  if (document.querySelector('.overlay:not(.hidden)')) return; // открыто другое окно — фон остаётся закрытым
  for (const sel of OVERLAY_BACKGROUND) document.querySelectorAll(sel).forEach((n) => n.removeAttribute('inert'));
  const back = overlayReturnFocus;
  overlayReturnFocus = null;
  if (back?.isConnected) back.focus();
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const open = [...document.querySelectorAll('.overlay:not(.hidden)')].pop();
  if (!open) return;
  e.preventDefault();
  if (open.id === 'firstrun-overlay') { finishFirstRun(); return; }
  closeOverlay(open);
});

// ---------- машина (постоянный доступ): установка службы из клиента ----------

// Секция только для Windows: на других платформах остаётся скрытой.
enot.permissions().then((perms) => {
  if (perms?.platform === 'win32') show($('agent-install-box'));
}).catch(() => { /* платформа неизвестна — секция скрыта, это честно */ });

// Причина отказа main -> ключ словаря; install-failed раскрывается хвостом журнала.
const AGENT_FAIL_REASONS = {
  'bad-code': 'settings.agent.badCode',
  unsupported: 'settings.agent.unsupported',
  'no-log': 'settings.agent.noLog',
  'setup-verify': 'settings.agent.setupVerify',
};

$('btn-agent-install').addEventListener('click', async () => {
  const btn = $('btn-agent-install');
  const code = String($('agent-code').value ?? '').trim();
  text($('agent-install-status'), '');
  if (!code) {
    text($('agent-install-status'), t('settings.agent.needCode'));
    return;
  }
  setBusy(btn, true, t('settings.agent.installing'));
  try {
    const r = await enot.installAgentService(code);
    if (r?.ok) {
      text($('agent-install-status'), t('settings.agent.done'));
      $('agent-code').value = '';
    } else {
      const key = AGENT_FAIL_REASONS[r?.reason] ?? 'settings.agent.fail';
      const tail = String(r?.log ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? String(r?.reason ?? '');
      text($('agent-install-status'), t(key, { reason: tail.slice(-140) }));
    }
  } catch (err) {
    text($('agent-install-status'), t('settings.agent.fail', { reason: err.message }));
  } finally {
    setBusy(btn, false);
  }
});

let lastChip = { cls: 'server-chip--checking', key: 'server.checking', vars: undefined };
function setChip(cls, key, vars) {
  lastChip = { cls, key, vars };
  const chip = $('server-chip');
  chip.className = `server-chip ${cls}`;
  text(chip, t(key, vars));
}

// Health-проверка через существующий мост; чип синхронизируется с результатом.
async function checkHealth() {
  try {
    const health = await enot.request('health', {});
    const ok = health?.status === 200;
    const version = ok ? (health.body?.version ?? '—') : '—';
    setChip(ok ? 'server-chip--ok' : 'server-chip--down', ok ? 'server.statusOk' : 'server.statusDown', { version });
    // ADR 0037: сервер называет минимальную поддерживаемую версию клиента —
    // устаревший клиент честно просит обновиться (ссылка — страница загрузок)
    const min = ok ? health.body?.minClientVersion : null;
    if (min) {
      const s = await enot.getSettings().catch(() => null);
      if (s?.version && isNewerVersion(s.version, min)) {
        text($('update-banner'), t('settings.clientTooOld', { version: min }));
        show($('update-banner'));
      }
    }
    return { ok, version, error: ok ? null : t('settings.serverBad') };
  } catch (e) {
    setChip('server-chip--down', 'server.statusDown');
    return { ok: false, version: null, error: e.message };
  }
}

// Фоновое обновление чипа при старте приложения.
export async function updateServerChip() {
  return checkHealth();
}

export async function openSettings() {
  const s = await enot.getSettings();
  $('settings-locale').value = getLocale();
  $('settings-url').value = s.serverUrl;
  $('settings-insecure').checked = !!s.allowInsecureHttp;
  text($('settings-status'), s.firstRun ? t('settings.firstRun') : '');
  text($('settings-error'), '');
  text($('perm-report'), '');
  openOverlay($('settings-overlay'));
  $('settings-url').focus();
}

// Переключатель языка (R08.2 + ADR 0041): синхронизирует шапку и настройки
// без перезагрузки окна — живой сеанс и токен не теряются.
const localeListeners = new Set();
export function onLocaleChanged(cb) { localeListeners.add(cb); }
const serverListeners = new Set();
export function onServerChanged(cb) { serverListeners.add(cb); }

export async function switchLocale(next) {
  if (next !== 'ru' && next !== 'en') return;
  const saved = await enot.setLocale(next).catch(() => null);
  const actual = saved?.ok ? saved.locale : next;
  setLocale(actual);
  document.documentElement.lang = getLocale();
  if ($('settings-locale')) $('settings-locale').value = getLocale();
  if ($('topbar-lang')) $('topbar-lang').value = getLocale();
  applyI18n();
  // Перерисовываем чип статуса сервера, чтобы applyI18n не вернул «Проверяем сервер…» (ревью P3-2)
  setChip(lastChip.cls, lastChip.key, lastChip.vars);
  for (const cb of localeListeners) cb();
}

$('settings-locale').addEventListener('change', (e) => { void switchLocale(e.target.value); });
$('topbar-lang')?.addEventListener('change', (e) => { void switchLocale(e.target.value); });

$('btn-settings-save').addEventListener('click', async () => {
  const btn = $('btn-settings-save');
  setBusy(btn, true, t('settings.checkBusy'));
  text($('settings-error'), ''); text($('settings-status'), '');
  try {
    const r = await enot.setServerUrl($('settings-url').value.trim(), { allowInsecureHttp: $('settings-insecure').checked });
    if (!r.ok) throw new Error(r.error ?? t('settings.saveFail'));
    for (const cb of serverListeners) cb(r.serverUrl);
    const health = await checkHealth();
    if (!health.ok) throw new Error(health.error ?? t('settings.serverBad'));
    text($('settings-status'), t('settings.serverOk', { version: health.version }));
    const perms = await enot.permissions();
    const notes = [];
    if (perms.platform === 'darwin' && perms.screenCapture !== 'granted') notes.push(t('settings.macosScreen'));
    if (perms.wayland) notes.push(perms.controlNote);
    // nativeInput проверяется лениво: «не проверено» — не повод заявлять недоступность
    if (perms.nativeInput?.checked && !perms.nativeInput.available) notes.push(t('settings.nativeInput'));
    text($('perm-report'), notes.join(' '));
    enot.getSettings().then((s2) => checkForUpdate(s2.version)).catch(() => { /* не критично */ });
  } catch (e) {
    text($('settings-error'), t('settings.unreachable', { message: e.message }));
  } finally {
    setBusy(btn, false);
  }
});

// Баннер «доступна новая версия»: сравниваем свою версию со сборками на сервере.
// Сетевые сбои молча игнорируются — баннер не критичен.
export async function checkForUpdate(currentVersion) {
  try {
    const res = await enot.request('downloads', {});
    if (res.status !== 200 || !Array.isArray(res.body?.items)) return;
    const latest = latestVersionFrom(res.body.items.map((f) => f.name));
    if (latest && currentVersion && isNewerVersion(currentVersion, latest)) {
      text($('update-banner'), t('settings.updateBanner', { version: latest }));
      show($('update-banner'));
    }
  } catch { /* не критично */ }
}

// Автообновление через GitHub Releases (история 34): main решает сам и сообщает
// сюда. auto=true — сборка скачается и применится при перезапуске; auto=false —
// платформа не умеет автоустановку (портативный .exe Windows), только уведомление.
// Тот же баннер, что у серверных сборок, — нового UI нет.
enot.onUpdate?.(({ version, auto }) => {
  if (!version) return;
  text($('update-banner'), t(auto ? 'update.autoBanner' : 'update.manualBanner', { version }));
  show($('update-banner'));
});

// ---------- первый запуск (B3): честный статус соединения ----------

async function runFirstRunCheck() {
  const btn = $('btn-firstrun-check');
  setBusy(btn, true, t('server.checking'));
  text($('firstrun-status'), t('server.checking'));
  $('firstrun-status').className = 'note';
  const { ok, version } = await checkHealth();
  text($('firstrun-status'), ok ? t('server.statusOk', { version }) : t('server.statusDown'));
  $('firstrun-status').className = ok ? 'note ok-text' : 'note err-text';
  setBusy(btn, false);
}

// Первый запуск: показываем резолвленный адрес и результат health-проверки.
// Проверка заодно обновляет чип статуса на главном экране.
export async function openFirstRun() {
  const s = await enot.getSettings();
  text($('firstrun-url'), s.serverUrl);
  openOverlay($('firstrun-overlay'));
  await runFirstRunCheck();
}

// «Продолжить» (и Escape): экран закрывается и подтверждается в main — за этот
// запуск он больше не вернётся, со следующего старта settings.json уже есть.
let onFirstRunClosed = null;
export function setOnFirstRunClosed(cb) { onFirstRunClosed = cb; }

async function finishFirstRun() {
  try {
    await enot.firstRunDone();
  } catch { /* окно закрываем и без подтверждения — экран просто покажется ещё раз */ }
  closeOverlay($('firstrun-overlay'));
  onFirstRunClosed?.();
}
$('btn-firstrun-continue').addEventListener('click', finishFirstRun);
$('btn-firstrun-check').addEventListener('click', runFirstRunCheck);
$('btn-firstrun-settings').addEventListener('click', async () => {
  closeOverlay($('firstrun-overlay'));
  enot.firstRunDone().catch(() => {});
  await openSettings();
});
