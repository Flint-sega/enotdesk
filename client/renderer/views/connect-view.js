// Экран «Подключиться» (ADR 0042): подключение к другому ПК по ID и паролю
// (вход сразу) или по ссылке-приглашению (с подтверждением владельца), недавние
// подключения, авторизация корпоративного аккаунта и быстрые списки «Машины» / «Контакты».

import { $, enot, text, show, hide, setBusy, roleName } from '../dom.js';
import { t } from '../../lib/i18n.mjs';
import { parseConnectInput, formatHostId } from '../../lib/connect-input.mjs';
import { openOverlay, closeOverlay } from '../settings.js';

let auth = { authenticated: false, user: null, rememberAvailable: false, savedLogin: null };
let serverUrl = '';
let recentItems = [];
let machinesCache = [];
let activeQuickMachine = null;
let activeSubTab = 'recents';

function clearMessages() {
  text($('remote-status'), '');
  text($('remote-error'), '');
}

function connectErrorText(res) {
  switch (res?.code) {
    case 'password_required': return t('connect.passwordRequired');
    case 'bad_password': return t('connect.errBadPassword');
    case 'session_unavailable': return t('connect.errUnavailable');
    case 'rate_limited': return t('connect.errRateLimited');
    case 'guest_help_disabled': return t('connect.errGuestDisabled');
    case 'unauthorized': return t('connect.errAuth');
    case 'invalid': return t('opwin.guestInvalid');
    case 'insecure': return t('opwin.guestInsecure');
    case 'guest_invite_unavailable': return t('guest.invalid');
    case 'server-unreachable': return t('common.serverUnreachable');
    default: return res?.message || t('common.serverError');
  }
}

// Автоопределение типа ввода (ссылка / 9-значный ID / блок ID+пароль)
function updateInputPreview() {
  const raw = $('remote-input').value;
  const parsed = parseConnectInput(raw, serverUrl);
  const chip = $('remote-mode-chip');
  const passWrap = $('remote-password-wrap');
  const callerWrap = $('caller-name-wrap');
  chip.className = 'mode-chip';
  if (parsed.kind === 'empty') {
    text(chip, t('connect.modeEmpty'));
    show(passWrap);
    hide(callerWrap);
    return parsed;
  }
  if (parsed.kind === 'guest-link') {
    chip.classList.add('mode-chip--ok');
    text(chip, t('connect.modeLink'));
    hide(passWrap);
    (auth.authenticated ? hide : show)(callerWrap);
    return parsed;
  }
  if (parsed.kind === 'id-password') {
    chip.classList.add('mode-chip--ok');
    text(chip, t('connect.modeIdPass'));
    show(passWrap);
    hide(callerWrap);
    return parsed;
  }
  if (parsed.kind === 'id') {
    chip.classList.add('mode-chip--ok');
    const hasPass = Boolean($('remote-password')?.value);
    text(chip, t(hasPass ? 'connect.modeIdPass' : 'connect.modeIdConfirm'));
    show(passWrap);
    (!hasPass && !auth.authenticated ? show : hide)(callerWrap);
    return parsed;
  }
  chip.classList.add('mode-chip--warn');
  text(chip, t('connect.modeInvalid'));
  show(passWrap);
  hide(callerWrap);
  return parsed;
}

// Умная вставка: обрабатываем и paste (до того как <input type=text> вырежет \n),
// и input (ручной ввод / склеенная строка, ревью P2-3).
function applySmartSplit(rawText) {
  const parsed = parseConnectInput(rawText, serverUrl);
  if (parsed.kind === 'id-password') {
    $('remote-input').value = formatHostId(parsed.hostId);
    $('remote-password').value = parsed.password;
    return true;
  }
  return false;
}

$('remote-input').addEventListener('paste', (e) => {
  const clip = e.clipboardData?.getData('text') ?? '';
  if (!clip) return;
  if (applySmartSplit(clip)) {
    e.preventDefault();
    clearMessages();
    updateInputPreview();
  }
});

$('remote-input').addEventListener('input', () => {
  clearMessages();
  applySmartSplit($('remote-input').value);
  updateInputPreview();
});

$('remote-password').addEventListener('input', () => {
  clearMessages();
  updateInputPreview();
});

$('caller-name').addEventListener('blur', () => {
  enot.setCallerName?.($('caller-name').value).catch(() => {});
});

$('remote-connect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('btn-remote-connect');
  if (btn.disabled) return;
  clearMessages();
  const raw = $('remote-input').value.trim();
  const parsed = parseConnectInput(raw, serverUrl);
  if (parsed.kind === 'empty' || parsed.kind === 'invalid') {
    text($('remote-error'), t('connect.modeInvalid'));
    return;
  }
  const callerName = $('caller-name').value.trim();
  if (callerName) enot.setCallerName?.(callerName).catch(() => {});

  setBusy(btn, true, t('connect.busy'));
  try {
    let res;
    if (parsed.kind === 'guest-link') {
      res = await enot.connectDirect({ kind: 'guest-link', link: raw, callerName });
    } else {
      const hostId = parsed.hostId;
      const password = parsed.kind === 'id-password' ? parsed.password : $('remote-password').value;
      if (auth.authenticated && ['admin', 'operator'].includes(auth.user?.role)) {
        res = await enot.connectDirect({ kind: 'operator-claim', hostId, ...(password ? { password } : {}) });
      } else {
        res = await enot.connectDirect({ kind: 'guest-id', hostId, ...(password ? { password } : {}), callerName });
      }
    }
    if (!res?.ok) {
      text($('remote-error'), connectErrorText(res));
      if (res?.code === 'password_required' || res?.code === 'bad_password') {
        show($('remote-password-wrap'));
        $('remote-password').focus();
      }
      return;
    }
    if (parsed.kind === 'guest-link') $('remote-input').value = '';
    $('remote-password').value = '';
    updateInputPreview();
    const okKey = res.kind === 'browser'
      ? 'connect.openedBrowser'
      : (res.autoApproved ? 'connect.openedDirect' : 'connect.opened');
    text($('remote-status'), t(okKey));
    await refreshRecents();
  } catch {
    text($('remote-error'), t('common.serverError'));
  } finally {
    setBusy(btn, false);
  }
});

// ---- Быстрые вкладки: Недавние / Машины / Контакты ----

function selectSubTab(name) {
  activeSubTab = name;
  for (const k of ['recents', 'machines', 'contacts']) {
    const active = k === name;
    const btn = $('subtab-' + k);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
    (active ? show : hide)($('panel-' + k));
  }
  if (name === 'machines' && auth.authenticated) void loadQuickMachines();
  if (name === 'contacts' && auth.authenticated) void loadQuickContacts();
}
$('subtab-recents').addEventListener('click', () => selectSubTab('recents'));
$('subtab-machines').addEventListener('click', () => selectSubTab('machines'));
$('subtab-contacts').addEventListener('click', () => selectSubTab('contacts'));

function renderRecents() {
  const list = $('recents-list');
  list.replaceChildren();
  if (!recentItems.length) {
    show($('recents-empty'));
    hide($('btn-recents-clear'));
    return;
  }
  hide($('recents-empty'));
  show($('btn-recents-clear'));
  for (const item of recentItems) {
    const row = document.createElement('div');
    row.className = 'quick-row';
    const info = document.createElement('div');
    info.className = 'quick-info';
    const name = document.createElement('span');
    name.className = 'quick-title';
    name.textContent = item.label || item.id;
    const meta = document.createElement('span');
    meta.className = 'quick-meta';
    meta.textContent = item.kind === 'id'
      ? formatHostId(item.id)
      : (item.kind === 'machine' ? t('connect.tabMachines') : t('web.guest.modeLink'));
    info.append(name, meta);
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'btn btn-sm';
    go.textContent = t('connect.machineConnect');
    go.addEventListener('click', async () => {
      if (item.kind === 'machine') {
        selectSubTab('machines');
        if (!machinesCache.length && auth.authenticated) await loadQuickMachines();
        const found = machinesCache.find((m) => m.id === item.id);
        if (found) openInlineMachineClaim(found);
        return;
      }
      $('remote-input').value = formatHostId(item.id);
      updateInputPreview();
      $('remote-password').focus();
    });
    row.append(info, go);
    list.append(row);
  }
}

async function refreshRecents() {
  const s = await enot.getSettings().catch(() => null);
  if (s) {
    serverUrl = s.serverUrl ?? serverUrl;
    recentItems = Array.isArray(s.recentConnections) ? s.recentConnections : [];
  }
  renderRecents();
}

$('btn-recents-clear').addEventListener('click', async () => {
  await enot.clearRecents?.().catch(() => {});
  recentItems = [];
  renderRecents();
});

// ---- Быстрые машины и контакты (для корпоративного аккаунта) ----

function openInlineMachineClaim(machine) {
  // Личная машина без обязательной причины и без PIN (Волна 1): вход в 1 клик
  if (machine.reasonOptional && !machine.hasPin) {
    void connectMachineNow(machine, '', '');
    return;
  }
  activeQuickMachine = machine;
  text($('qm-name'), t('web.machines.claimTarget', { name: machine.name || machine.id }));
  $('qm-reason').value = '';
  $('qm-pin').value = '';
  text($('qm-error'), '');
  const reasonField = $('qm-reason')?.closest('.field');
  if (reasonField) (machine.reasonOptional ? hide : show)(reasonField);
  (machine.hasPin ? show : hide)($('qm-pin-wrap'));
  show($('quick-machine-claim'));
  (machine.reasonOptional && machine.hasPin ? $('qm-pin') : $('qm-reason')).focus();
}

async function connectMachineNow(machine, reason, pin) {
  text($('remote-error'), '');
  try {
    const res = await enot.connectDirect({
      kind: 'machine-claim',
      machineId: machine.id,
      reason,
      pin,
      targetName: machine.name || machine.id,
    });
    if (!res?.ok) {
      text($('remote-error'), connectErrorText(res));
      return false;
    }
    text($('remote-status'), t('connect.openedDirect'));
    await refreshRecents();
    return true;
  } catch {
    text($('remote-error'), t('common.serverError'));
    return false;
  }
}

function closeInlineMachineClaim() {
  activeQuickMachine = null;
  hide($('quick-machine-claim'));
  text($('qm-error'), '');
}

$('btn-qm-cancel').addEventListener('click', closeInlineMachineClaim);
$('btn-qm-submit').addEventListener('click', async () => {
  if (!activeQuickMachine) return;
  const btn = $('btn-qm-submit');
  text($('qm-error'), '');
  setBusy(btn, true, t('connect.busy'));
  try {
    const res = await enot.connectDirect({
      kind: 'machine-claim',
      machineId: activeQuickMachine.id,
      reason: $('qm-reason').value.trim(),
      pin: activeQuickMachine.hasPin ? $('qm-pin').value : '',
      targetName: activeQuickMachine.name || activeQuickMachine.id,
    });
    if (!res?.ok) {
      text($('qm-error'), connectErrorText(res));
      return;
    }
    closeInlineMachineClaim();
    text($('remote-status'), t('connect.openedDirect'));
    await refreshRecents();
  } catch {
    text($('qm-error'), t('common.serverError'));
  } finally {
    setBusy(btn, false);
  }
});

async function loadQuickMachines() {
  const list = $('quick-machines-list');
  const empty = $('quick-machines-empty');
  if (!auth.authenticated || !['admin', 'operator'].includes(auth.user?.role)) {
    show($('machines-auth-box'));
    hide(list);
    hide(empty);
    closeInlineMachineClaim();
    return;
  }
  hide($('machines-auth-box'));
  const res = await enot.listMachines?.().catch(() => ({ ok: false, items: [] }));
  machinesCache = Array.isArray(res?.items) ? res.items : [];
  list.replaceChildren();
  if (!machinesCache.length) {
    hide(list);
    show(empty);
    return;
  }
  hide(empty);
  show(list);
  for (const m of machinesCache) {
    const row = document.createElement('div');
    row.className = 'quick-row';
    const info = document.createElement('div');
    info.className = 'quick-info';
    const name = document.createElement('span');
    name.className = 'quick-title';
    name.textContent = m.name || m.id;
    const meta = document.createElement('span');
    meta.className = m.online ? 'quick-meta quick-meta--on' : 'quick-meta';
    meta.textContent = m.online ? t('web.machines.online') : t('web.machines.offlineNever');
    info.append(name, meta);
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'btn btn-sm';
    go.textContent = t('connect.machineConnect');
    go.disabled = !m.online || Boolean(m.revokedAt);
    go.addEventListener('click', () => openInlineMachineClaim(m));
    row.append(info, go);
    list.append(row);
  }
}

async function loadQuickContacts() {
  const list = $('quick-contacts-list');
  const empty = $('quick-contacts-empty');
  if (!auth.authenticated || !['admin', 'operator'].includes(auth.user?.role)) {
    show($('contacts-auth-box'));
    hide(list);
    hide(empty);
    return;
  }
  hide($('contacts-auth-box'));
  const res = await enot.listContacts?.().catch(() => ({ ok: false, items: [] }));
  const items = Array.isArray(res?.items) ? res.items : [];
  list.replaceChildren();
  if (!items.length) {
    hide(list);
    show(empty);
    return;
  }
  hide(empty);
  show(list);
  for (const c of items) {
    const row = document.createElement('div');
    row.className = 'quick-row';
    const info = document.createElement('div');
    info.className = 'quick-info';
    const name = document.createElement('span');
    name.className = 'quick-title';
    name.textContent = c.name || c.id;
    const meta = document.createElement('span');
    meta.className = 'quick-meta';
    meta.textContent = Array.isArray(c.tags) && c.tags.length ? c.tags.join(', ') : (c.notes || '').slice(0, 48);
    info.append(name, meta);
    row.append(info);
    list.append(row);
  }
}

// ---- Авторизация корпоративного аккаунта (модалка + шапка) ----

function renderAuthUi() {
  if (auth.authenticated && auth.user) {
    hide($('btn-account-login'));
    show($('account-pill'));
    text($('account-name'), auth.user.name || auth.user.login || '');
    text($('account-role'), roleName(auth.user.role));
  } else {
    show($('btn-account-login'));
    hide($('account-pill'));
  }
  updateInputPreview();
  if (activeSubTab === 'machines') void loadQuickMachines();
  if (activeSubTab === 'contacts') void loadQuickContacts();
}

async function openLoginModal() {
  const st = await enot.authState?.({ includeRemember: true }).catch(() => null);
  if (st) auth = st;
  $('acct-password').value = '';
  $('acct-totp').value = '';
  hide($('acct-totp-wrap'));
  text($('acct-error'), '');
  if (auth.rememberAvailable) {
    show($('acct-remember-wrap'));
    $('acct-remember').checked = true;
  } else {
    hide($('acct-remember-wrap'));
  }
  if (auth.savedLogin) {
    $('acct-login').value = auth.savedLogin;
    text($('acct-saved-hint'), t('auth.savedHint', { login: auth.savedLogin }));
    show($('acct-saved-hint'));
  } else {
    $('acct-login').value = '';
    hide($('acct-saved-hint'));
  }
  openOverlay($('account-login-overlay'));
  ($('acct-login').value ? $('acct-password') : $('acct-login')).focus();
}

$('btn-account-login').addEventListener('click', () => void openLoginModal());
$('btn-machines-signin').addEventListener('click', () => void openLoginModal());
$('btn-contacts-signin').addEventListener('click', () => void openLoginModal());
$('btn-acct-cancel').addEventListener('click', () => closeOverlay($('account-login-overlay')));

$('acct-login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('btn-acct-submit');
  if (btn.disabled) return;
  text($('acct-error'), '');
  setBusy(btn, true, t('web.login.busy'));
  try {
    const login = $('acct-login').value.trim();
    const password = $('acct-password').value;
    const totp = $('acct-totp-wrap').classList.contains('hidden') ? '' : $('acct-totp').value.trim();
    const remember = !$('acct-remember-wrap').classList.contains('hidden') && $('acct-remember').checked;
    const useSaved = Boolean(!password && auth.savedLogin && login === auth.savedLogin);
    const res = await enot.authLogin({
      login, password, totp, remember, useSaved,
      clearSaved: !remember && Boolean(auth.savedLogin),
    });
    if (!res?.ok) {
      if (res?.code === 'totp_required') {
        show($('acct-totp-wrap'));
        $('acct-totp').focus();
        text($('acct-error'), t('op.totpRequired'));
        return;
      }
      text($('acct-error'), res?.message || t('common.serverError'));
      return;
    }
    auth = { ...auth, authenticated: true, user: res.user };
    $('acct-password').value = '';
    $('acct-totp').value = '';
    hide($('acct-totp-wrap'));
    closeOverlay($('account-login-overlay'));
    renderAuthUi();
  } catch {
    text($('acct-error'), t('common.serverError'));
  } finally {
    setBusy(btn, false);
  }
});

$('btn-open-console').addEventListener('click', async () => {
  const btn = $('btn-open-console');
  setBusy(btn, true);
  try {
    const res = await enot.openManagementConsole();
    if (!res?.ok) {
      text($('remote-error'), t('auth.consoleError', { reason: res?.reason ?? 'fail' }));
    }
  } finally {
    setBusy(btn, false);
  }
});

$('btn-account-logout').addEventListener('click', async () => {
  await enot.authLogout?.().catch(() => {});
  auth = { ...auth, authenticated: false, user: null };
  renderAuthUi();
});

enot.onAuthChanged?.((next) => {
  auth = { ...auth, authenticated: Boolean(next?.authenticated), user: next?.user ?? null };
  renderAuthUi();
});

export async function initConnectView(initialSettings) {
  serverUrl = initialSettings?.serverUrl ?? '';
  recentItems = Array.isArray(initialSettings?.recentConnections) ? initialSettings.recentConnections : [];
  if (typeof initialSettings?.callerName === 'string') {
    $('caller-name').value = initialSettings.callerName;
  }
  updateInputPreview();
  renderRecents();
  const st = await enot.authState?.().catch(() => null);
  if (st) auth = st;
  renderAuthUi();
}

export async function onServerUrlChanged(nextUrl) {
  if (typeof nextUrl === 'string' && nextUrl) serverUrl = nextUrl;
  const st = await enot.authState?.().catch(() => null);
  if (st) auth = st;
  renderAuthUi();
  updateInputPreview();
}

export async function showConsoleStatus(st) {
  if (st.state !== 'error') return;
  const server = (await enot.getSettings().catch(() => null))?.serverUrl ?? serverUrl;
  text($('remote-error'), st.reason === 'server-outdated'
    ? t('opwin.outdated', { server, version: st.version ?? '?' })
    : t('opwin.unreachable', { server }));
}

export function handleIncomingGuestLink(payload) {
  const link = payload?.link || payload?.invite || '';
  if (!link) return;
  clearMessages();
  $('remote-input').value = link;
  $('remote-password').value = '';
  updateInputPreview();
  text($('remote-status'), t('connect.guestLinkReady'));
  $('btn-remote-connect')?.focus();
}

export function refreshConnectTexts() {
  updateInputPreview();
  renderRecents();
  renderAuthUi();
}
