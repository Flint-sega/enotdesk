// Экран «Этот компьютер» (ADR 0042): авто-готовность при запуске,
// 9-значный ID (123 456 789), ротация и скрытие одноразового пароля,
// два понятных способа входа (ID+пароль сразу, ссылка — с подтверждением),
// баннер прав ОС (macOS/Wayland) и неразрушающий отказ на согласии.

import { $, enot, text, show, hide, setBusy, errorText } from '../dom.js';
import { state } from '../state.js';
import { t } from '../../lib/i18n.mjs';
import { formatHostId } from '../../lib/connect-input.mjs';
import { cleanupSession } from '../session-media.js';

let passVisible = true;
let permanentHostId = '';
let currentAccessMode = 'password_or_confirm';

function updateAccessHint(mode = currentAccessMode) {
  const hint = $('host-access-hint');
  if (!hint) return;
  const key = mode === 'confirm_always'
    ? 'client.accessHintConfirm'
    : mode === 'password_only'
      ? 'client.accessHintPassOnly'
      : 'client.accessHint';
  hint.setAttribute('data-i18n', key);
  text(hint, t(key));
}

function updateStatusBadge(section) {
  const badge = $('host-status-badge');
  badge.className = 'status-badge';
  if (section === 'waiting') {
    badge.classList.add('status-badge--ready');
    text(badge, t('client.acceptOn'));
  } else if (section === 'consent') {
    badge.classList.add('status-badge--consent');
    text(badge, t('client.consentTitle'));
  } else if (section === 'connected') {
    badge.classList.add('status-badge--ready');
    text(badge, t('client.connectedTitle'));
  } else if (section === 'registering') {
    text(badge, t('client.registering'));
  } else {
    text(badge, t('client.acceptOff'));
  }
}

function renderPasswordValue() {
  const pwd = state.session?.password ?? '';
  if (!pwd) { text($('client-password'), '—'); return; }
  text($('client-password'), passVisible ? pwd : '••••••••');
  const tip = t(passVisible ? 'client.hidePass' : 'client.showPass');
  $('btn-toggle-pass').setAttribute('title', tip);
  $('btn-toggle-pass').setAttribute('aria-label', tip);
}

export function clientShow(section) {
  for (const id of ['client-idle', 'client-registering', 'client-waiting', 'client-consent', 'client-connected', 'client-ended', 'client-error']) {
    hide($(id));
  }
  show($('client-' + section));
  $('view-client').dataset.state = section;
  // При активном входящем сеансе скрываем вкладки и показываем #client-connected целиком
  (section === 'connected' ? hide : show)($('desktop-shell'));
  updateStatusBadge(section);
  $('toggle-accept').checked = section === 'waiting' || section === 'registering' || section === 'consent' || section === 'connected' || (section === 'error' && Boolean(state.session));
  enot.reportHostUiState?.({ hostState: section, acceptEnabled: $('toggle-accept').checked }).catch(() => {});
  if (section === 'consent') $('client-consent')?.querySelector('h2')?.focus();
  if (section === 'idle') {
    text($('client-id'), permanentHostId ? formatHostId(permanentHostId) : '—');
    text($('client-password'), '—');
    text($('copy-status'), '');
    text($('join-status'), '');
  }
}

// ---- Проверка прав ОС на экране «Этот компьютер» (macOS TCC + Wayland) ----

export async function refreshPermissionsBanner() {
  const banner = $('perm-banner');
  const perms = await enot.permissions().catch(() => null);
  if (!perms) { hide(banner); return; }
  hide($('btn-perm-screen'));
  hide($('btn-perm-accessibility'));
  if (perms.platform === 'darwin') {
    const missingScreen = perms.screenCapture !== 'granted';
    const missingAcc = perms.accessibility === false;
    if (missingScreen || missingAcc) {
      const notes = [];
      if (missingScreen) { notes.push(t('client.permBannerScreen')); show($('btn-perm-screen')); }
      if (missingAcc) { notes.push(t('client.permBannerInput')); show($('btn-perm-accessibility')); }
      text($('perm-banner-text'), notes.join(' '));
      show(banner);
      return;
    }
  } else if (perms.wayland) {
    text($('perm-banner-text'), perms.controlNote || t('client.waylandInputNote'));
    show(banner);
    return;
  }
  hide(banner);
}

$('btn-perm-screen').addEventListener('click', async () => {
  await (enot.requestPermission?.('screen') ?? enot.openSystemSettings?.('screen'))?.catch(() => {});
  void refreshPermissionsBanner();
});
$('btn-perm-accessibility').addEventListener('click', async () => {
  await (enot.requestPermission?.('accessibility') ?? enot.openSystemSettings?.('accessibility'))?.catch(() => {});
  void refreshPermissionsBanner();
});
$('btn-perm-refresh').addEventListener('click', () => { void refreshPermissionsBanner(); });

// ---- Старт / пауза входящего хоста ----

$('btn-start').addEventListener('click', () => { void startHelp(); });
$('btn-retry').addEventListener('click', () => { void startHelp(); });

let acceptEpoch = 0;

$('toggle-accept').addEventListener('change', async (e) => {
  if (e.target.checked) {
    await startHelp();
  } else {
    acceptEpoch += 1;
    if (state.session) {
      await enot.request('session.end', { sessionId: state.session.sessionId, asHost: true }).catch(() => {});
      cleanupSession();
    }
    text($('host-notice'), '');
    clientShow('idle');
  }
});

// Флаг «create в полёте»: гвард по state.session бессилен против двух
// параллельных вызовов (join-ссылка + автостарт уходят в один тик — ревью v0.4.6)
let joinInFlight = false;
let startHelpPromise = null;
export async function startHelp({ forJoin = false } = {}) {
  if (state.session || joinInFlight) return null;
  joinInFlight = true;
  const myEpoch = ++acceptEpoch;
  text($('host-notice'), '');
  setBusy($('btn-start'), true, t('client.startBusy'));
  clientShow('registering');
  const run = (async () => {
    try {
      // 0C-1: для enotdesk://join всегда отключаем autoApprovePassword, чтобы хост явно подтвердил доступ
      const res = await enot.request('session.create', {
        autoApprovePassword: !forJoin,
        ...(forJoin ? { forJoin: true } : {}),
      });
      if (res.status !== 201) throw new Error(res.body?.error?.message ?? t('client.serverAnswered', { status: res.status }));
      if (myEpoch !== acceptEpoch) {
        // Пользователь выключил приём подключений, пока session.create был в полёте (ревью P2-9)
        await enot.request('session.end', { sessionId: res.body.sessionId, asHost: true }).catch(() => {});
        cleanupSession();
        clientShow('idle');
        return null;
      }
      state.session = {
        sessionId: res.body.sessionId,
        password: res.body.password,
        hostId: res.body.hostId ?? res.body.sessionId,
        guestHelp: res.body.guestHelp === true,
      };
      permanentHostId = state.session.hostId;
      text($('client-id'), formatHostId(state.session.hostId));
      renderPasswordValue();
      await enot.openSignal({ role: 'host', sessionId: res.body.sessionId });
      if (myEpoch !== acceptEpoch) {
        await enot.request('session.end', { sessionId: res.body.sessionId, asHost: true }).catch(() => {});
        cleanupSession();
        clientShow('idle');
        return null;
      }
      (res.body.guestHelp === true ? show : hide)($('btn-copy-guest'));
      clientShow('waiting');
      return state.session;
    } catch (e) {
      if (myEpoch !== acceptEpoch) {
        cleanupSession();
        clientShow('idle');
        return null;
      }
      state.session = null;
      text($('client-error-text'), errorText(e));
      clientShow('error');
      return null;
    } finally {
      joinInFlight = false;
      startHelpPromise = null;
      setBusy($('btn-start'), false);
    }
  })();
  startHelpPromise = run;
  return run;
}

// One-click (R04): ссылка enotdesk://join — если параллельно идёт автостарт или
// сервер сменился (main уже погасил прежний сеанс), честно пересоздаём сеанс.
enot.onJoinStart(({ server, token }) => {
  void handleJoinStart(server, token);
});

async function handleJoinStart(server, token) {
  if (startHelpPromise) await startHelpPromise;
  // 0C-1 + P1-4: не прерываем активный сеанс/экран согласия, уважаем первый запуск
  // и не включаем приём подключений обратно, если человек явно снял #toggle-accept.
  const st = $('view-client')?.dataset.state;
  if (st === 'connected' || st === 'consent') return;
  if (!$('firstrun-overlay')?.classList.contains('hidden')) return;
  const toggle = $('toggle-accept');
  if (toggle && !toggle.checked) return;
  if (state.session) {
    await enot.request('session.end', { sessionId: state.session.sessionId, asHost: true }).catch(() => {});
    cleanupSession();
  }
  const session = await startHelp({ forJoin: true });
  if (!session) return;
  if (!server || !token) return;
  const status = $('join-status');
  try {
    const r = await enot.joinReport(server, token, { sessionId: session.sessionId, password: session.password });
    if (!r.ok) throw new Error(t('common.httpError', { status: r.status }));
    text(status, t('join.reportOk'));
  } catch {
    text(status, t('join.reportFailed'));
  }
}

$('btn-cancel-wait').addEventListener('click', async () => {
  acceptEpoch += 1;
  await enot.request('session.end', { sessionId: state.session?.sessionId, asHost: true }).catch(() => {});
  cleanupSession();
  text($('host-notice'), '');
  clientShow('idle');
});

async function restartHostWaiting() {
  if ($('view-client')?.dataset.state === 'connected') return;
  acceptEpoch += 1;
  if (state.session) {
    await enot.request('session.end', { sessionId: state.session.sessionId, asHost: true }).catch(() => {});
    cleanupSession();
  }
  text($('host-notice'), '');
  text($('copy-status'), '');
  await startHelp();
}

$('btn-restart-wait')?.addEventListener('click', () => { void restartHostWaiting(); });

$('host-access-mode')?.addEventListener('change', async (e) => {
  const sel = e.currentTarget;
  const nextMode = sel.value;
  const prevMode = currentAccessMode;
  sel.disabled = true;
  try {
    const res = await enot.updateSessionPolicy?.({ accessMode: nextMode });
    if (res?.ok) {
      currentAccessMode = res.accessMode || nextMode;
      sel.value = currentAccessMode;
      updateAccessHint(currentAccessMode);
      text($('copy-status'), t('client.accessModeSaved'));
    } else {
      sel.value = prevMode;
      text($('host-notice'), res?.message || t('common.serverError'));
    }
  } catch {
    sel.value = prevMode;
  } finally {
    sel.disabled = false;
  }
});

enot.onTrayAction?.((payload) => {
  const action = payload?.action;
  if (action === 'toggle-accept') {
    const st = $('view-client')?.dataset.state;
    if (st === 'connected' || st === 'consent') return;
    const toggle = $('toggle-accept');
    if (toggle) {
      toggle.checked = !toggle.checked;
      toggle.dispatchEvent(new Event('change'));
    }
  } else if (action === 'restart') {
    void restartHostWaiting();
  }
});

async function copyText(btn, value, okMsg) {
  setBusy(btn, true);
  const r = await enot.copy(value);
  text($('copy-status'), r.ok ? okMsg : (r.error ?? t('common.copyFail')));
  setBusy(btn, false);
}
$('btn-copy-id').addEventListener('click', (e) => copyText(e.currentTarget, state.session?.hostId ?? state.session?.sessionId ?? '', t('client.idCopied')));
$('btn-copy-password').addEventListener('click', (e) => copyText(e.currentTarget, state.session?.password ?? '', t('client.passCopied')));
$('btn-copy-both').addEventListener('click', (e) => copyText(e.currentTarget, `ID: ${formatHostId(state.session?.hostId ?? state.session?.sessionId)}\n${t('client.passLabel')}: ${state.session?.password}`, t('client.bothCopied')));

$('btn-toggle-pass').addEventListener('click', () => {
  passVisible = !passVisible;
  renderPasswordValue();
});

$('btn-rotate-pass').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  setBusy(btn, true);
  try {
    const res = await enot.updateSessionPolicy?.({ rotatePassword: true });
    if (res?.ok && res.password && state.session) {
      state.session.password = res.password;
      renderPasswordValue();
      text($('copy-status'), t('client.passRotated'));
    }
  } finally {
    setBusy(btn, false);
  }
});

$('btn-copy-guest').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  const sessionId = state.session?.sessionId;
  if (!sessionId) return;
  setBusy(button, true);
  try {
    const result = await enot.request('session.guest-invite', { sessionId });
    if (state.session?.sessionId === sessionId) {
      text($('copy-status'), t(result.status === 201 ? 'guest.copied' : 'guest.copyError'));
    }
  } catch {
    if (state.session?.sessionId === sessionId) text($('copy-status'), t('guest.copyError'));
  } finally {
    setBusy(button, false);
  }
});

$('btn-allow').addEventListener('click', () => decide(true));
$('btn-deny').addEventListener('click', () => decide(false));

async function decide(allow) {
  const { sessionId, claimId } = state.pendingClaim ?? {};
  setBusy($('btn-allow'), true);
  setBusy($('btn-deny'), true);
  try {
    const res = await enot.request('session.decision', { sessionId, claimId, allow });
    if (res.status !== 200) throw new Error(res.body?.error?.message ?? t('client.decideFail'));
    if (!allow) {
      // Неразрушающий отказ (ADR 0041): хост остаётся онлайн в waiting с тем же 9-значным ID!
      state.pendingClaim = null;
      text($('host-notice'), t('client.claimRejectedNote'));
      clientShow('waiting');
    }
    // при allow ждём approved из сигналинга
  } catch (e) {
    text($('ended-reason'), errorText(e));
    cleanupSession();
    clientShow('ended');
  } finally {
    setBusy($('btn-allow'), false);
    setBusy($('btn-deny'), false);
  }
}

$('btn-stop').addEventListener('click', endByHost);

async function endByHost() {
  await enot.request('session.end', { sessionId: state.session?.sessionId, asHost: true }).catch(() => {});
  cleanupSession();
  text($('ended-reason'), t('client.endedByYou'));
  clientShow('ended');
}
$('btn-again').addEventListener('click', () => {
  cleanupSession();
  void startHelp();
});

export function initClientView(initialSettings) {
  if (initialSettings?.hostId) {
    permanentHostId = initialSettings.hostId;
    text($('client-id'), formatHostId(permanentHostId));
  }
  if (initialSettings?.accessMode && $('host-access-mode')) {
    currentAccessMode = initialSettings.accessMode;
    $('host-access-mode').value = currentAccessMode;
  }
  updateAccessHint(currentAccessMode);
  void refreshPermissionsBanner();
}

export function refreshClientTexts() {
  const current = $('view-client')?.dataset.state || 'idle';
  updateStatusBadge(current);
  updateAccessHint(currentAccessMode);
  renderPasswordValue();
  void refreshPermissionsBanner();
}
