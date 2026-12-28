// Настройки: тема, язык, адрес сервера, допуск HTTP, честный отчёт о разрешениях платформы.
// Здесь же — статус сервера (чип в шапке), мастер первого запуска с запросом разрешений ОС (ADR 0042)
// и установка машины (службы агента) из клиента — только Windows (ADR 0029).

import { $, enot, text, show, hide, setBusy, applyI18n } from './dom.js';
import { t, setLocale, getLocale } from '../lib/i18n.mjs';
import { isNewerVersion, latestVersionFrom } from '../lib/version-check.mjs';

$('btn-settings').addEventListener('click', openSettings);
$('btn-settings-close').addEventListener('click', () => closeOverlay($('settings-overlay')));

// ---------- переключение тёмной / светлой темы (ADR 0042) ----------

let currentTheme = 'dark';

function refreshThemeToggleA11y() {
  const btn = $('btn-theme-toggle');
  if (!btn) return;
  const key = currentTheme === 'dark' ? 'theme.toLight' : 'theme.toDark';
  const label = t(key);
  btn.setAttribute('data-i18n-aria-label', key);
  btn.setAttribute('data-i18n-title', key);
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);
}

export function applyTheme(theme) {
  currentTheme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = currentTheme;
  if ($('settings-theme')) $('settings-theme').value = currentTheme;
  refreshThemeToggleA11y();
}

export async function switchTheme(next) {
  const normalized = next === 'light' ? 'light' : 'dark';
  applyTheme(normalized);
  await enot.setTheme?.(normalized).catch(() => {});
}

export async function toggleTheme() {
  await switchTheme(currentTheme === 'dark' ? 'light' : 'dark');
}

$('settings-theme').addEventListener('change', (e) => { void switchTheme(e.target.value); });

// Окна поверх приложения (настройки, первый запуск) ведут себя как модальные
// (проход доступности 23.10): фон недоступен клавиатуре и диктору (inert),
// Escape закрывает верхнее окно, фокус возвращается туда, откуда окно открыли.
// окна лежат внутри <main> — закрываем не его, а всё, кроме самих окон
const OVERLAY_BACKGROUND = ['.topbar', '#main > :not(.overlay)', '#app-footer'];
let overlayReturnFocus = null;
let firstRunPollTimer = null;
let pendingFirstRunFinish = false;
let lastFirstRunPermsKey = '';

function stopFirstRunPoll() {
  if (firstRunPollTimer) {
    clearInterval(firstRunPollTimer);
    firstRunPollTimer = null;
  }
}

export function openOverlay(el) {
  if (!document.querySelector('.overlay:not(.hidden)')) overlayReturnFocus = document.activeElement;
  for (const sel of OVERLAY_BACKGROUND) document.querySelectorAll(sel).forEach((n) => n.setAttribute('inert', ''));
  show(el);
}
export function closeOverlay(el) {
  if (el?.id === 'firstrun-overlay') stopFirstRunPoll();
  hide(el);
  if (document.querySelector('.overlay:not(.hidden)')) return; // открыто другое окно — фон остаётся закрытым
  for (const sel of OVERLAY_BACKGROUND) document.querySelectorAll(sel).forEach((n) => n.removeAttribute('inert'));
  const back = overlayReturnFocus;
  overlayReturnFocus = null;
  if (back?.isConnected) back.focus();
  // Если настройки открывали из мастера первого запуска (ревью P2-5),
  // запускаем авто-старт хоста после их закрытия.
  if (el?.id === 'settings-overlay' && pendingFirstRunFinish) {
    pendingFirstRunFinish = false;
    onFirstRunClosed?.();
  }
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
  'admin-required': 'settings.agent.adminRequired',
  'create-failed': 'settings.agent.fail',
};

function updateOneClickAgentButton(authState) {
  const btn = $('btn-agent-oneclick');
  if (!btn) return;
  const isAdmin = Boolean(authState?.authenticated && authState?.user?.role === 'admin');
  (isAdmin ? show : hide)(btn);
}

enot.onAuthChanged?.((next) => updateOneClickAgentButton(next));

$('btn-agent-oneclick')?.addEventListener('click', async () => {
  const btn = $('btn-agent-oneclick');
  text($('agent-install-status'), '');
  setBusy(btn, true, t('settings.agent.installing'));
  try {
    const r = await enot.setupHomeAgent?.();
    if (r?.ok) {
      text($('agent-install-status'), t('settings.agent.done'));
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
    setChip(ok ? 'server-chip--ok' : 'server-chip--down', ok ? 'server.statusShortOk' : 'server.statusDown', { version });
    // ADR 0037: сервер называет минимальную поддерживаемую версию клиента —
    // устаревший клиент честно просит обновиться (ссылка — страница загрузок)
    const min = ok ? health.body?.minClientVersion : null;
    if (min) {
      const s = await enot.getSettings().catch(() => null);
      if (s?.version && isNewerVersion(s.version, min)) {
        showUpdateBanner(t('settings.clientTooOld', { version: min }), true);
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
  $('settings-theme').value = currentTheme;
  $('settings-locale').value = getLocale();
  $('settings-url').value = s.serverUrl;
  $('settings-insecure').checked = !!s.allowInsecureHttp;
  text($('settings-status'), s.firstRun ? t('settings.firstRun') : '');
  text($('settings-error'), '');
  text($('perm-report'), '');
  text($('diag-status'), '');
  const authSt = await enot.authState?.().catch(() => null);
  updateOneClickAgentButton(authSt);
  openOverlay($('settings-overlay'));
  $('settings-url').focus();
}

// Переключатель языка (R08.2 + ADR 0042): синхронизирует настройки и интерфейс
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
  applyI18n();
  refreshThemeToggleA11y();
  // Перерисовываем чип статуса сервера, чтобы applyI18n не вернул «Проверяем сервер…» (ревью P3-2)
  setChip(lastChip.cls, lastChip.key, lastChip.vars);
  if (!$('firstrun-overlay').classList.contains('hidden')) void renderFirstRunPermissions(true);
  for (const cb of localeListeners) cb();
}

$('settings-locale').addEventListener('change', (e) => { void switchLocale(e.target.value); });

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

function showUpdateBanner(message, canInstall = false) {
  text($('update-banner-text'), message);
  (canInstall ? show : hide)($('btn-update-now'));
  show($('update-banner'));
}

async function runSelfUpdateInstall(triggerBtn, statusEl) {
  setBusy(triggerBtn, true, t('update.installing'));
  try {
    const r = await enot.installUpdate?.();
    if (r?.canceled) return;
    if (!r?.ok) {
      const msg = t('update.failed', { reason: r?.reason || 'unknown' });
      if (statusEl) text(statusEl, msg);
      else showUpdateBanner(msg, true);
      return;
    }
    let doneMsg = t('update.appliedRestart', { version: r.version || '' });
    if (r.mode === 'up-to-date') doneMsg = t('update.upToDate');
    else if (r.mode === 'opened-dmg' || r.mode === 'opened-installer') doneMsg = t('update.openedDmg');
    else if (r.mode === 'sudo-command' || r.mode === 'manual-local') doneMsg = t('update.sudoCopied');
    if (statusEl) text(statusEl, doneMsg);
    showUpdateBanner(doneMsg, false);
  } catch (err) {
    const msg = t('update.failed', { reason: err?.message || 'error' });
    if (statusEl) text(statusEl, msg);
  } finally {
    setBusy(triggerBtn, false);
  }
}

$('btn-update-now')?.addEventListener('click', () => {
  void runSelfUpdateInstall($('btn-update-now'), null);
});

$('btn-settings-check-update')?.addEventListener('click', async () => {
  const btn = $('btn-settings-check-update');
  setBusy(btn, true, t('update.checking'));
  text($('settings-error'), '');
  try {
    const info = await enot.checkSelfUpdate?.();
    if (!info?.ok) {
      text($('settings-status'), t('update.failed', { reason: info?.reason || 'unreachable' }));
      return;
    }
    if (!info.update) {
      text($('settings-status'), t('update.upToDate'));
      return;
    }
    showUpdateBanner(t('settings.updateBanner', { version: info.version }), true);
    await runSelfUpdateInstall(btn, $('settings-status'));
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
      showUpdateBanner(t('settings.updateBanner', { version: latest }), true);
    }
  } catch { /* не критично */ }
}

// Автообновление через GitHub Releases (история 34 + Волна 4): main решает сам и сообщает
// сюда. auto=true — сборка скачается и применится при перезапуске; auto=false —
// кнопка «Обновить сейчас» запускает прозрачное SHA-256 обновление через манифест.
enot.onUpdate?.(({ version, auto }) => {
  if (!version) return;
  showUpdateBanner(t(auto ? 'update.autoBanner' : 'update.manualBanner', { version }), true);
});

// ---------- первый запуск (ADR 0042): чек-лист разрешений ОС + статус сервера ----------

function makePermRow({ title, desc, ok, warn = false, actionLabel = null, onAction = null }) {
  const row = document.createElement('div');
  row.className = `perm-item${ok ? ' perm-item--ok' : (warn ? ' perm-item--warn' : '')}`;
  const info = document.createElement('div');
  info.className = 'perm-item-info';
  const titleEl = document.createElement('span');
  titleEl.className = 'perm-item-title';
  titleEl.textContent = title;
  const descEl = document.createElement('span');
  descEl.className = 'perm-item-desc';
  descEl.textContent = desc;
  info.append(titleEl, descEl);
  row.append(info);
  if (ok) {
    const badge = document.createElement('span');
    badge.className = 'perm-item-status';
    badge.textContent = t('firstRun.permGranted');
    row.append(badge);
  } else if (actionLabel && onAction) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm';
    btn.textContent = actionLabel;
    btn.addEventListener('click', onAction);
    row.append(btn);
  }
  return row;
}

async function renderFirstRunPermissions(force = false) {
  const box = $('firstrun-perms-list');
  const skipBtn = $('btn-firstrun-skip');
  const perms = await enot.permissions().catch(() => null);
  if (!perms) {
    lastFirstRunPermsKey = '';
    box.replaceChildren();
    hide(skipBtn);
    return null;
  }
  // Не перестраиваем DOM без смены статуса (ревью P2-6): иначе 2-секундный опрос
  // сбрасывает фокус клавиатуры, рвёт клики и спамит скринридеры (aria-live).
  const key = `${getLocale()}|${perms.platform}|${perms.screenCapture}|${perms.accessibility}|${perms.wayland}`;
  if (!force && key === lastFirstRunPermsKey) return perms;
  lastFirstRunPermsKey = key;

  box.replaceChildren();
  hide(skipBtn);

  if (perms.platform === 'darwin') {
    const screenOk = perms.screenCapture === 'granted';
    const accOk = perms.accessibility === true;
    box.append(
      makePermRow({
        title: t('firstRun.permScreenTitle'),
        desc: t(screenOk ? 'firstRun.permScreenReady' : 'firstRun.permScreenDesc'),
        ok: screenOk,
        warn: !screenOk,
        actionLabel: t('firstRun.permGrantBtn'),
        onAction: async () => {
          await enot.requestPermission?.('screen').catch(() => {});
          await renderFirstRunPermissions(true);
        },
      }),
      makePermRow({
        title: t('firstRun.permAccTitle'),
        desc: t(accOk ? 'firstRun.permAccReady' : 'firstRun.permAccDesc'),
        ok: accOk,
        warn: !accOk,
        actionLabel: t('firstRun.permGrantBtn'),
        onAction: async () => {
          await enot.requestPermission?.('accessibility').catch(() => {});
          await renderFirstRunPermissions(true);
        },
      }),
    );
    if (!screenOk || !accOk) show(skipBtn);
    else stopFirstRunPoll();
    return perms;
  }

  if (perms.platform === 'win32') {
    box.append(
      makePermRow({
        title: t('firstRun.permWinScreenTitle'),
        desc: t('firstRun.permWinScreenDesc'),
        ok: true,
      }),
      makePermRow({
        title: t('firstRun.permWinUacTitle'),
        desc: t('firstRun.permWinUacDesc'),
        ok: false,
      }),
    );
    return perms;
  }

  // Linux (X11 vs Wayland)
  box.append(
    makePermRow({
      title: t('firstRun.permLinuxTitle'),
      desc: perms.wayland
        ? (perms.controlNote || t('client.waylandInputNote'))
        : t('firstRun.permLinuxX11Desc'),
      ok: !perms.wayland,
      warn: Boolean(perms.wayland),
    }),
  );
  return perms;
}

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

// Первый запуск: показываем чек-лист разрешений ОС (с автоопросом раз в 2 с на macOS)
// и результат health-проверки. Проверка заодно обновляет чип статуса в шапке.
export async function openFirstRun() {
  const s = await enot.getSettings();
  text($('firstrun-url'), s.serverUrl);
  lastFirstRunPermsKey = '';
  openOverlay($('firstrun-overlay'));
  $('btn-firstrun-continue').focus();
  const [perms] = await Promise.all([renderFirstRunPermissions(true), runFirstRunCheck()]);
  stopFirstRunPoll();
  if ($('firstrun-overlay').classList.contains('hidden')) return;
  if (perms?.platform === 'darwin' && (perms.screenCapture !== 'granted' || perms.accessibility !== true)) {
    firstRunPollTimer = setInterval(() => {
      if ($('firstrun-overlay').classList.contains('hidden')) {
        stopFirstRunPoll();
        return;
      }
      void renderFirstRunPermissions(false);
    }, 2000);
  }
}

// «Продолжить» (и «Пропустить», и Escape): экран закрывается и подтверждается в main —
// за этот запуск он больше не вернётся, со следующего старта settings.json уже есть.
let onFirstRunClosed = null;
export function setOnFirstRunClosed(cb) { onFirstRunClosed = cb; }

async function finishFirstRun() {
  stopFirstRunPoll();
  pendingFirstRunFinish = false;
  try {
    await enot.firstRunDone();
  } catch { /* окно закрываем и без подтверждения — экран просто покажется ещё раз */ }
  closeOverlay($('firstrun-overlay'));
  onFirstRunClosed?.();
}
$('btn-firstrun-continue').addEventListener('click', finishFirstRun);
$('btn-firstrun-skip').addEventListener('click', finishFirstRun);
$('btn-firstrun-check').addEventListener('click', runFirstRunCheck);
$('btn-firstrun-settings').addEventListener('click', async () => {
  pendingFirstRunFinish = true;
  closeOverlay($('firstrun-overlay'));
  enot.firstRunDone().catch(() => {});
  await openSettings();
});

// ---------- самодиагностика и безопасный экспорт отчёта (ADR 0044) ----------

let lastDiagReport = '';

function renderDiagChecks(checks) {
  const box = $('diag-list');
  if (!box) return;
  box.replaceChildren();
  for (const c of checks ?? []) {
    const row = document.createElement('div');
    row.className = 'diag-row';
    const main = document.createElement('div');
    main.className = 'diag-row-main';
    const label = document.createElement('span');
    label.className = 'diag-row-label';
    label.textContent = c.label || c.id || '';
    const detail = document.createElement('span');
    detail.className = 'diag-row-detail';
    const ms = Number.isFinite(c.latencyMs) ? `${Math.round(c.latencyMs)} ms` : '';
    detail.textContent = [ms, c.detail].filter(Boolean).join(' · ');
    main.append(label, detail);
    const pill = document.createElement('span');
    const st = ['ok', 'warn', 'fail', 'info'].includes(c.status) ? c.status : 'info';
    pill.className = `diag-pill diag-pill--${st}`;
    pill.textContent = t(`diag.status.${st}`);
    row.append(main, pill);
    box.appendChild(row);
  }
  show(box);
  show($('diag-actions'));
}

$('btn-diag-run')?.addEventListener('click', async () => {
  const btn = $('btn-diag-run');
  setBusy(btn, true, t('diag.running'));
  text($('diag-status'), '');
  try {
    const res = await enot.runDiagnostics();
    if (!res?.ok) throw new Error(res?.error || t('common.serverError'));
    lastDiagReport = res.reportText || '';
    renderDiagChecks(res.checks);
    text($('diag-status'), t('diag.ready'));
  } catch (err) {
    text($('diag-status'), t('diag.failed', { message: err?.message ?? '?' }));
  } finally {
    setBusy(btn, false);
  }
});

$('btn-diag-copy')?.addEventListener('click', async () => {
  if (!lastDiagReport) return;
  const r = await enot.copy(lastDiagReport).catch(() => ({ ok: false }));
  text($('diag-status'), r?.ok ? t('diag.copied') : t('diag.copyFail'));
});

$('btn-diag-export')?.addEventListener('click', async () => {
  if (!lastDiagReport) return;
  const r = await enot.exportDiagnostics(lastDiagReport).catch((e) => ({ ok: false, error: e?.message }));
  if (r?.canceled) return;
  text($('diag-status'), r?.ok ? t('diag.exported') : t('diag.exportFail', { message: r?.error ?? '?' }));
});
