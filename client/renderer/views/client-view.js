// Левая колонка «Этот компьютер» (ADR 0041): авто-готовность при запуске,
// 9-значный ID (123 456 789), ротация и скрытие пароля, политика входящего
// доступа, баннер прав ОС (macOS/Wayland) и неразрушающий отказ на согласии.

import { $, enot, text, show, hide, setBusy, errorText } from '../dom.js';
import { state } from '../state.js';
import { t } from '../../lib/i18n.mjs';
import { formatHostId } from '../../lib/connect-input.mjs';
import { cleanupSession } from '../session-media.js';

let passVisible = true;
let permanentHostId = '';

function updateStatusBadge(section) {
  const badge = $('host-status-badge');
  badge.className = 'status-pill';
  if (section === 'waiting') {
    badge.classList.add('status-pill--ready');
    text(badge, t('client.acceptOn'));
  } else if (section === 'consent') {
    badge.classList.add('status-pill--consent');
    text(badge, t('client.consentTitle'));
  } else if (section === 'connected') {
    badge.classList.add('status-pill--ready');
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
  // При активном входящем сеансе показываем #client-connected на всю ширину окна
  (section === 'connected' ? hide : show)($('desktop-grid'));
  updateStatusBadge(section);
  $('toggle-accept').checked = section === 'waiting' || section === 'registering' || section === 'consent' || section === 'connected' || (section === 'error' && Boolean(state.session));
  if (section === 'consent') $('client-consent')?.querySelector('h2')?.focus();
  if (section === 'idle') {
    text($('client-id'), permanentHostId ? formatHostId(permanentHostId) : '—');
    text($('client-password'), '—');
    text($('copy-status'), '');
    text($('join-status'), '');
  }
}

// ---- Проверка прав ОС прямо на главном экране (macOS TCC + Wayland) ----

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

$('btn-perm-screen').addEventListener('click', () => { enot.openSystemSettings?.('screen').catch(() => {}); });
$('btn-perm-accessibility').addEventListener('click', () => { enot.openSystemSettings?.('accessibility').catch(() => {}); });
$('btn-perm-refresh').addEventListener('click', () => { void refreshPermissionsBanner(); });

// ---- Старт / пауза входящего хоста ----

$('btn-start').addEventListener('click', () => { void startHelp(); });
$('btn-retry').addEventListener('click', () => { void startHelp(); });

$('toggle-accept').addEventListener('change', async (e) => {
  if (e.target.checked) {
    await startHelp();
  } else {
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
export async function startHelp() {
  if (state.session || joinInFlight) return null;
  joinInFlight = true;
  text($('host-notice'), '');
  setBusy($('btn-start'), true, t('client.startBusy'));
  clientShow('registering');
  const run = (async () => {
    try {
      const res = await enot.request('session.create', {});
      if (res.status !== 201) throw new Error(res.body?.error?.message ?? t('client.serverAnswered', { status: res.status }));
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
      (res.body.guestHelp === true ? show : hide)($('btn-copy-guest'));
      clientShow('waiting');
      return state.session;
    } catch (e) {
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
  if (server && state.session) {
    cleanupSession();
  }
  const session = state.session ?? await startHelp();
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
  await enot.request('session.end', { sessionId: state.session?.sessionId, asHost: true }).catch(() => {});
  cleanupSession();
  text($('host-notice'), '');
  clientShow('idle');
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

$('host-policy').addEventListener('change', async (e) => {
  const allowIdOnly = e.target.value !== 'password-only';
  const prevValue = allowIdOnly ? 'password-only' : 'id-and-link';
  const res = await enot.updateSessionPolicy?.({ allowIdOnly }).catch(() => null);
  if (res?.ok) {
    text($('host-notice'), t('client.policySaved'));
  } else {
    // Откатываем выбор, если сервер не принял смену политики (ревью P2-5)
    $('host-policy').value = prevValue;
    text($('host-notice'), res?.message || t('common.serverError'));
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
  $('host-policy').value = initialSettings?.allowIdOnly === false ? 'password-only' : 'id-and-link';
  void refreshPermissionsBanner();
}

export function refreshClientTexts() {
  const current = $('view-client')?.dataset.state || 'idle';
  updateStatusBadge(current);
  renderPasswordValue();
  void refreshPermissionsBanner();
}
