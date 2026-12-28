// Рендерер EnotDesk (ADR 0042): точка сборки разделённого двухтемного окна
// («Этот компьютер» | «Подключиться»). Сеть и нативный ввод — только через
// window.enot (context-isolated мост). Сигналинг этого окна — только host-роль
// клиента помощи; исходящие сеансы открываются напрямую в отдельном окне управления ПК.

import { $, enot, text, show, hide, applyI18n, errorText } from './dom.js';
import { state, endReasonText } from './state.js';
import { initLocale, getLocale, t } from '../lib/i18n.mjs';
import { clientShow, startHelp, initClientView, refreshClientTexts, refreshPermissionsBanner } from './views/client-view.js';
import { initConnectView, refreshConnectTexts, onServerUrlChanged, showConsoleStatus, handleIncomingGuestLink } from './views/connect-view.js';
import { cleanupSession, startHostRtc, resetHostRtcState, attachOperator, dropOperator, clearPendingOperators, rehomeOperators, routeOperatorSignal, updateSeenStatus, registerClientShow } from './session-media.js';
import { listenChatWidgetOut } from './session-services.js';
registerClientShow(clientShow); // CS-2: разрыв цикла session-media ↔ client-view
listenChatWidgetOut(); // маршрут ответов из чат-виджета в DC чата
import { checkForUpdate, openFirstRun, updateServerChip, onLocaleChanged, onServerChanged, setOnFirstRunClosed, applyTheme, toggleTheme } from './settings.js';

// ---------- верхний переключатель разделённых экранов (ADR 0042) ----------

let activeMainTab = 'this-pc';

function selectMainTab(tab) {
  activeMainTab = tab === 'connect' ? 'connect' : 'this-pc';
  const isThisPc = activeMainTab === 'this-pc';
  const tabThisPc = $('tab-this-pc');
  const tabConnect = $('tab-connect');
  tabThisPc.classList.toggle('active', isThisPc);
  tabThisPc.setAttribute('aria-selected', String(isThisPc));
  tabConnect.classList.toggle('active', !isThisPc);
  tabConnect.setAttribute('aria-selected', String(!isThisPc));
  (isThisPc ? show : hide)($('view-client'));
  (isThisPc ? hide : show)($('view-connect'));
}

$('tab-this-pc').addEventListener('click', () => selectMainTab('this-pc'));
$('tab-connect').addEventListener('click', () => selectMainTab('connect'));
$('btn-theme-toggle').addEventListener('click', () => { void toggleTheme(); });

// Клавиатурная навигация вкладок (стрелки Left/Right)
$('main-tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault();
  const next = activeMainTab === 'this-pc' ? 'connect' : 'this-pc';
  selectMainTab(next);
  $(next === 'this-pc' ? 'tab-this-pc' : 'tab-connect').focus();
});

// ---------- сигналинг: единая точка входа событий (host-роль) ----------

function guestDisplayName(op, mode) {
  const fallback = mode === 'password' ? t('guest.passwordHelper') : t('guest.name');
  return op?.callerName || (op?.name && op.name !== 'Guest' ? op.name : fallback);
}

enot.onSignal(async (msg) => {
  switch (msg.type) {
    case 'rtc-reset':
      // main переподключил сигналинг в грейсе (ADR 0013, только host-роль):
      resetHostRtcState();
      $('client-file-prompt').replaceChildren();
      break;
    case 'claim': {
      // Входящее подключение (ADR 0042):
      // - по ID и паролю (autoApproved: true) — подтверждение не требуется, сразу ждём approved;
      // - по ссылке-приглашению (autoApproved !== true) — показываем окно согласия.
      const guest = msg.operator?.guest === true;
      const callerDisplay = guest
        ? guestDisplayName(msg.operator, msg.mode)
        : (msg.operator?.name ?? t('client.noOperator'));
      state.pendingClaim = {
        sessionId: state.session?.sessionId,
        claimId: msg.claimId,
        guest,
        mode: msg.mode ?? null,
        autoApproved: msg.autoApproved === true,
        callerDisplay,
      };
      selectMainTab('this-pc');
      if (msg.autoApproved === true) {
        text($('host-notice'), '');
        break;
      }
      const intro = document.querySelector('#client-consent [data-i18n-html^="client.consentIntro"]');
      if (intro) setI18nText(intro, 'data-i18n-html', guest ? 'client.consentIntroGuestHtml' : 'client.consentIntroHtml');
      // Записываем имя ПОСЛЕ setI18nText (ревью P1-1): иначе innerHTML перезапишет его на «—»
      text($('consent-operator'), callerDisplay);
      text($('consent-mode-note'), msg.mode === 'link'
        ? t('client.consentModeLink')
        : msg.mode === 'id' ? t('client.consentModeId') : '');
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
      text($('consent-operator'), '—');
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
      selectMainTab('this-pc');
      clientShow('connected');
      const guest = state.pendingClaim?.guest === true;
      setI18nText($('client-connected').querySelector('h2'), 'data-i18n', guest ? 'client.connectedTitleGuest' : 'client.connectedTitle');
      const connectedIntro = document.querySelector('#client-connected [data-i18n-html^="client.connectedIntro"]');
      if (connectedIntro) setI18nText(connectedIntro, 'data-i18n-html', guest ? 'client.connectedIntroGuestHtml' : 'client.connectedIntroHtml');
      setI18nText($('connecting-intro'), 'data-i18n', guest ? 'client.helperConnecting' : 'client.operatorConnecting');
      text($('connected-operator'), state.pendingClaim?.callerDisplay || document.getElementById('consent-operator').textContent);
      text($('client-live-note'), state.pendingClaim?.autoApproved ? t('client.autoConnectedNote') : '');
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
      selectMainTab('this-pc');
      clientShow('ended');
      break;
    case 'operator-joined': {
      const op = msg.operator ?? {};
      const name = op.guest === true ? guestDisplayName(op, state.pendingClaim?.mode) : (op.name ?? '');
      attachOperator(msg.claimId, name, { rejoin: true }).catch(() => {});
      const curName = $('connected-operator')?.textContent?.trim();
      if (name && (!curName || curName === '—')) text($('connected-operator'), name);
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

enot.onInvitePrefill?.(() => {
  selectMainTab('connect');
});

enot.onJoinStart?.(() => {
  selectMainTab('this-pc');
});

enot.onGuestLink?.((payload) => {
  selectMainTab('connect');
  handleIncomingGuestLink(payload);
});

(async function boot() {
  const s = await enot.getSettings();
  initLocale(s.locale);
  document.documentElement.lang = getLocale();
  applyTheme(s.theme);
  applyI18n();
  if (s.version) { text($('app-version'), s.version); show($('app-footer')); }

  selectMainTab('this-pc');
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
    setOnFirstRunClosed(() => {
      void refreshPermissionsBanner();
      void autoStartHost();
    });
    void openFirstRun();
  } else {
    void autoStartHost();
  }
  void checkForUpdate(s.version);
})();
