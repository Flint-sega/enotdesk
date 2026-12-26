// Рендерер EnotDesk (ADR 0041): точка сборки единого двухколоночного окна.
// Сеть и нативный ввод — только через window.enot (context-isolated мост).
// Сигналинг этого окна — только host-роль клиента помощи; исходящие сеансы
// открываются напрямую в отдельном окне управления ПК.

import { $, enot, text, show, applyI18n, errorText } from './dom.js';
import { state, endReasonText } from './state.js';
import { initLocale, getLocale, t } from '../lib/i18n.mjs';
import { clientShow, startHelp, initClientView, refreshClientTexts } from './views/client-view.js';
import { initConnectView, refreshConnectTexts, onServerUrlChanged, showConsoleStatus } from './views/connect-view.js';
import { cleanupSession, startHostRtc, resetHostRtcState, attachOperator, dropOperator, clearPendingOperators, rehomeOperators, routeOperatorSignal, updateSeenStatus } from './session-media.js';
import { listenChatWidgetOut } from './session-services.js';
listenChatWidgetOut(); // маршрут ответов из чат-виджета в DC чата
import { checkForUpdate, openFirstRun, updateServerChip, onLocaleChanged, onServerChanged, setOnFirstRunClosed } from './settings.js';

// ---------- сигналинг: единая точка входа событий (host-роль) ----------

enot.onSignal(async (msg) => {
  switch (msg.type) {
    case 'rtc-reset':
      // main переподключил сигналинг в грейсе (ADR 0013, только host-роль):
      resetHostRtcState();
      $('client-file-prompt').replaceChildren();
      break;
    case 'claim': {
      // Клиент подтверждает видимое имя звонящего (оператор, помощник по ссылке или по ID)
      const guest = msg.operator?.guest === true;
      const callerDisplay = guest
        ? (msg.operator?.callerName || (msg.operator?.name && msg.operator.name !== 'Guest' ? msg.operator.name : t('guest.name')))
        : (msg.operator?.name ?? t('client.noOperator'));
      state.pendingClaim = { sessionId: state.session?.sessionId, claimId: msg.claimId, guest, mode: msg.mode ?? null };
      const intro = document.querySelector('#client-consent [data-i18n-html^="client.consentIntro"]');
      if (intro) setI18nText(intro, 'data-i18n-html', guest ? 'client.consentIntroGuestHtml' : 'client.consentIntroHtml');
      text($('consent-operator'), callerDisplay);
      text($('consent-mode-note'), msg.mode === 'id-only'
        ? t('client.consentModeIdOnly')
        : (msg.mode === 'link' ? t('client.consentModeLink') : ''));
      text($('host-notice'), '');
      clientShow('consent');
      break;
    }
    case 'claim-cleared': {
      // Неразрушающий отказ / таймаут / отмена звонящего (ADR 0041):
      // чистим отложенные очереди операторов (ревью P0-1), чтобы отклонённый
      // не перехватил ввод/видеослот у следующего, и остаёмся в waiting с тем же ID.
      if (!state.session) break;
      clearPendingOperators();
      text($('client-operators'), '');
      state.pendingClaim = null;
      const key = msg.reason === 'consent-timeout' ? 'client.claimTimeoutNote'
        : msg.reason === 'operator-lost' ? 'client.claimCancelledNote'
          : 'client.claimRejectedNote';
      text($('host-notice'), t(key));
      clientShow('waiting');
      break;
    }
    case 'approved': {
      if (!state.session) break;
      if (state.localStream) { rehomeOperators(); break; }
      clientShow('connected');
      const guest = state.pendingClaim?.guest === true;
      setI18nText($('client-connected').querySelector('h2'), 'data-i18n', guest ? 'client.connectedTitleGuest' : 'client.connectedTitle');
      const connectedIntro = document.querySelector('#client-connected [data-i18n-html^="client.connectedIntro"]');
      if (connectedIntro) setI18nText(connectedIntro, 'data-i18n-html', guest ? 'client.connectedIntroGuestHtml' : 'client.connectedIntroHtml');
      setI18nText($('connecting-intro'), 'data-i18n', guest ? 'client.helperConnecting' : 'client.operatorConnecting');
      text($('connected-operator'), document.getElementById('consent-operator').textContent);
      updateSeenStatus();
      try { await startHostRtc(); } catch (e) {
        if (state.session) {
          text($('client-error-text'), errorText(e));
          clientShow('error');
        }
      }
      if (state.session) {
        text($('client-access-note'), state.pendingClaim?.guest ? '' :
          t('client.accessNote', { id: state.session.hostId ?? state.session.sessionId, password: state.session.password }));
      }
      break;
    }
    case 'signal':
      try {
        if (!state.session) break;
        if (msg.data?.description?.type === 'answer' || msg.data?.candidate) routeOperatorSignal(msg.from, msg.data);
      } catch { /* некорректный сигнал игнорируется: транспорт не открывается */ }
      break;
    case 'peer-reconnecting':
      if (state.session) text($('client-live-note'), msg.role === 'operator' ? t('op.operatorReconnecting') : t('op.genericReconnecting'));
      break;
    case 'resumed':
      if (state.session) text($('client-live-note'), '');
      break;
    case 'ended':
      cleanupSession();
      text($('ended-reason'), endReasonText(msg.reason));
      clientShow('ended');
      break;
    case 'operator-joined': {
      const op = msg.operator ?? {};
      const name = op.guest === true
        ? (op.callerName || (op.name && op.name !== 'Guest' ? op.name : t('guest.name')))
        : (op.name ?? '');
      attachOperator(msg.claimId, name, { rejoin: true }).catch(() => {});
      if (op.guest !== true) text($('client-operators'), t('client.operatorJoined', { name, login: op.login ?? '' }));
      break;
    }
    case 'operator-left':
      if (msg.claimId) dropOperator(msg.claimId);
      break;
    case 'idle-warning':
      text($('client-live-note'), t('client.idleWarning', { sec: msg.remainingSec ?? 60 }));
      break;
    case 'idle-clear':
      text($('client-live-note'), '');
      break;
    case 'file-link':
      // Резервный файловый релей: кнопка скачивает файл через main IPC (enot:downloadRelayFile),
      // потому что cross-origin <a download> в file:// блокируется will-navigate (ADR 0041).
      if (msg.url && msg.name) {
        const relayServer = (await enot.getSettings().catch(() => null))?.serverUrl ?? '';
        let href = msg.url;
        try { href = new URL(msg.url, relayServer || undefined).href; } catch { /* без базы — как есть */ }
        const box = $('client-file-prompt');
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn btn-sm';
        dlBtn.textContent = t('files.relayLink', { name: msg.name });
        const statusEl = document.createElement('span');
        statusEl.className = 'note';
        dlBtn.addEventListener('click', async () => {
          dlBtn.disabled = true;
          text(statusEl, '');
          try {
            const res = await enot.downloadRelayFile?.(href, msg.name);
            if (res?.ok) text(statusEl, t('client.relayDownloaded'));
            else if (res?.reason !== 'canceled') text(statusEl, t('client.relayDownloadFail', { reason: res?.reason ?? 'fail' }));
          } finally {
            dlBtn.disabled = false;
          }
        });
        box.replaceChildren(dlBtn, statusEl);
      }
      break;
    case 'error':
      if (msg.code === 'not_approved' && state.session) break;
      if (state.session) { text($('client-error-text'), msg.message ?? t('common.serverError')); clientShow('error'); }
      break;
    default:
      break;
  }
});

// ---------- запуск ----------

function setI18nText(el, attr, key) {
  el.setAttribute(attr, key);
  if (attr === 'data-i18n-html') el.innerHTML = t(key);
  else el.textContent = t(key);
}

onLocaleChanged(() => {
  refreshClientTexts();
  refreshConnectTexts();
});

onServerChanged((newUrl) => {
  void onServerUrlChanged(newUrl);
});

enot.onOperatorWindow?.((st) => {
  if (st && typeof st === 'object') void showConsoleStatus(st);
});

(async function boot() {
  const s = await enot.getSettings();
  initLocale(s.locale);
  document.documentElement.lang = getLocale();
  if ($('topbar-lang')) $('topbar-lang').value = getLocale();
  applyI18n();
  if (s.version) { text($('app-version'), s.version); show($('app-footer')); }

  initClientView(s);
  await initConnectView(s);

  const autoStartHost = async () => {
    if (s.smoke) { clientShow('idle'); return; }
    if (state.session) return;
    if (!$('toggle-accept')?.checked) { clientShow('idle'); return; }
    const health = await updateServerChip();
    if (health?.ok && !state.session && $('toggle-accept')?.checked) {
      await startHelp();
    } else if (!state.session) {
      clientShow('idle');
    }
  };

  if (s.firstRun) {
    setOnFirstRunClosed(() => { void autoStartHost(); });
    void openFirstRun();
  } else {
    void autoStartHost();
  }
  void checkForUpdate(s.version);
})();
