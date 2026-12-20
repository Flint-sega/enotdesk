// Рендерер ЕнотDesk: точка сборки. Табы ролей, роутер сигналов сервера, запуск.
// Сеть и нативный ввод — только через window.enot (context-isolated мост).
// Сигналинг этого окна — только host-роль клиента помощи: программа оператора
// живёт в отдельном окне со страницей сервера (ADR 0033, этап 3).

import { $, enot, text, show, hide, setBusy, applyI18n, errorText } from './dom.js';
import { state, endReasonText } from './state.js';
import { initLocale, getLocale, t } from '../lib/i18n.mjs';
import { clientShow } from './views/client-view.js';
import { cleanupSession, startHostRtc, resetHostRtcState, attachOperator, dropOperator, rehomeOperators, routeOperatorSignal, updateSeenStatus } from './session-media.js';
import { listenChatWidgetOut } from './session-services.js';
listenChatWidgetOut(); // маршрут ответов из чат-виджета в DC чата
import { checkForUpdate, openFirstRun, updateServerChip } from './settings.js';

function switchView(role) {
  state.role = role;
  for (const [id, active] of [['tab-client', role === 'client'], ['tab-operator', role === 'operator']]) {
    $(id).classList.toggle('active', active);
    $(id).setAttribute('aria-pressed', String(active));
  }
  $(role === 'client' ? 'view-client' : 'view-operator').classList.remove('hidden');
  hide($(role === 'client' ? 'view-operator' : 'view-client'));
}
$('tab-client').addEventListener('click', () => switchView('client'));
// Вкладка «Я помогаю» предлагает два пути — по ссылке и как оператор; окно
// оператора открывается кнопкой, а не самим переходом на вкладку
$('tab-operator').addEventListener('click', () => switchView('operator'));

// ---------- помощь по ссылке без аккаунта (ADR 0039) ----------
// Ссылку разбирает main (lib/operator-window.mjs): на сервер из настроек она
// открывается в окне оператора, на чужой сервер — в браузере. Приглашение —
// секрет: после отправки поле пустеет, в рендерере оно не хранится.
$('op-guest-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('btn-op-guest');
  if (btn.disabled) return;
  const input = $('op-guest-link');
  text($('op-guest-error'), '');
  text($('op-guest-status'), '');
  setBusy(btn, true);
  try {
    const r = await enot.guestConnect(input.value);
    if (!r?.ok) {
      text($('op-guest-error'), t(r?.reason === 'invalid' ? 'opwin.guestInvalid'
        : r?.reason === 'insecure' ? 'opwin.guestInsecure' : 'opwin.guestFail'));
      return;
    }
    input.value = '';
    text($('op-guest-status'), t(r.kind === 'app' ? 'opwin.guestOpened' : 'opwin.guestBrowser'));
  } catch {
    text($('op-guest-error'), t('opwin.guestFail'));
  } finally {
    setBusy(btn, false);
  }
});

// ---------- программа оператора (ADR 0033, этап 2) ----------
// Оператор работает в отдельном окне со страницей сервера <сервер>/operator;
// здесь — только кнопка и честный статус: проверка сервера, сервер не отвечает,
// сервер старый («обновите сервер»), окно открыто/закрыто.
async function showOperatorWindowState(st) {
  text($('op-window-error'), '');
  text($('op-window-status'), '');
  if (st.state === 'checking') text($('op-window-status'), t('opwin.checking'));
  else if (st.state === 'open') text($('op-window-status'), t('opwin.opened'));
  else if (st.state === 'closed') text($('op-window-status'), t('opwin.closed'));
  else if (st.state === 'error') {
    const server = (await enot.getSettings().catch(() => null))?.serverUrl ?? '';
    text($('op-window-error'), st.reason === 'server-outdated'
      ? t('opwin.outdated', { server, version: st.version ?? '?' })
      : t('opwin.unreachable', { server }));
  }
}
enot.onOperatorWindow((st) => { if (st && typeof st === 'object') void showOperatorWindowState(st); });
async function openOperatorWindow() {
  const btn = $('btn-op-window');
  btn.disabled = true;
  try { await enot.openOperatorWindow(); } catch { /* статус уже пришёл событием */ } finally { btn.disabled = false; }
}
$('btn-op-window').addEventListener('click', () => { void openOperatorWindow(); });
// deep-link enotdesk://invite#…: main открывает /invite в окне оператора, мы — вкладку
enot.onInvitePrefill?.(() => switchView('operator'));

// ---------- сигналинг: единая точка входа событий (host-роль) ----------

enot.onSignal(async (msg) => {
  switch (msg.type) {
    case 'rtc-reset':
      // main переподключил сигналинг в грейсе (ADR 0013, только host-роль):
      // полный сброс host-RTC (эпоха/pc/захват/каналы/файловый приём/очередь/
      // adaptive/карточка ретрая) — без него реплей 'approved' упирается в
      // guard и видео не возобновляется (ретест 28.09 + ревью v0.4.3).
      resetHostRtcState();
      $('client-file-prompt').replaceChildren(); // карточка недопринятого файла мертва
      break;
    case 'claim': {
      // Клиент подтверждает видимое имя авторизованного оператора (R15/R15.3)
      const guest = msg.operator?.guest === true;
      state.pendingClaim = { sessionId: state.session?.sessionId, claimId: msg.claimId, guest };
      // Помощник по ссылке — не оператор: фраза запроса без слова «Оператор».
      // Меняем сам ключ data-i18n, чтобы смена языка не вернула прежний текст.
      const intro = document.querySelector('#client-consent [data-i18n-html^="client.consentIntro"]');
      if (intro) setI18nText(intro, 'data-i18n-html', guest ? 'client.consentIntroGuestHtml' : 'client.consentIntroHtml');
      text($('consent-operator'), guest ? t('guest.name') : (msg.operator?.name ?? t('client.noOperator')));
      clientShow('consent');
      break;
    }
    case 'approved': {
      // Критерий — сеанс, а не state.role (активная вкладка меняется кликом по
      // табу и не связан с ролью в живом сеансе, ревью v0.4.4)
      if (!state.session) break;
      // Мультиоператор: захват живёт через грейс-переподключение (pc операторов
      // — P2P, сигналинг их не убивает). Если захвата нет — стартуем; если есть
      // — пере-оффер тем операторам, чей pc не подключён (само-восстановление).
      if (state.localStream) { rehomeOperators(); break; }
      clientShow('connected');
      const guest = state.pendingClaim?.guest === true;
      setI18nText($('client-connected').querySelector('h2'), 'data-i18n', guest ? 'client.connectedTitleGuest' : 'client.connectedTitle');
      const connectedIntro = document.querySelector('#client-connected [data-i18n-html^="client.connectedIntro"]');
      if (connectedIntro) setI18nText(connectedIntro, 'data-i18n-html', guest ? 'client.connectedIntroGuestHtml' : 'client.connectedIntroHtml');
      // «оператор подключается» тоже не должно говорить о помощнике «оператор»
      setI18nText($('connecting-intro'), 'data-i18n', guest ? 'client.helperConnecting' : 'client.operatorConnecting');
      text($('connected-operator'), document.getElementById('consent-operator').textContent);
      // «оператор видит ваш экран» — только когда захват пошёл и оператор на связи
      // (updateSeenStatus); на Wayland захват ещё ждёт системное окно GNOME (стенд 22.10)
      updateSeenStatus();
      try { await startHostRtc(); } catch (e) {
        // 'ended' мог прийти во время await: не затираем экран завершения
        if (state.session) {
          text($('client-error-text'), errorText(e));
          clientShow('error');
        }
      }
      // креды для других операторов: закреплённый ID ПК (hostId, не меняется
      // между сеансами — просьба владельца 02.10) + пароль этого запуска
      if (state.session) {
        text($('client-access-note'), state.pendingClaim?.guest ? '' :
          t('client.accessNote', { id: state.session.hostId ?? state.session.sessionId, password: state.session.password }));
      }
      break;
    }
    case 'signal':
      // Мультиоператор: answer и ICE операторов тегированы сервером claimId
      // (from) — роутятся в персональный pc; чужие/устаревшие молча игнорируются
      try {
        if (!state.session) break;
        if (msg.data?.description?.type === 'answer' || msg.data?.candidate) routeOperatorSignal(msg.from, msg.data);
      } catch { /* некорректный сигнал игнорируется: транспорт не открывается */ }
      break;
    case 'peer-reconnecting':
      // оператор потерял связь, сеанс ещё жив (грейс сервера, ADR 0013)
      if (state.session) text($('client-live-note'), msg.role === 'operator' ? t('op.operatorReconnecting') : t('op.genericReconnecting'));
      break;
    case 'resumed':
      if (state.session) text($('client-live-note'), '');
      break;
    case 'ended':
      // cleanupSession (не просто stopMedia): гасит карточку ретрая и streamPaused —
      // они не должны переживать сеанс (ревью GLM-5.3 #3)
      cleanupSession();
      text($('ended-reason'), endReasonText(msg.reason));
      clientShow('ended');
      break;
    case 'operator-joined': {
      // Мультиоператор: хост поднимает ПЕРСОНАЛЬНЫЙ pc этому оператору
      const op = msg.operator ?? {};
      const name = op.guest === true ? t('guest.name') : (op.name ?? '');
      attachOperator(msg.claimId, name, { rejoin: true }).catch(() => {});
      if (op.guest !== true) text($('client-operators'), t('client.operatorJoined', { name, login: op.login ?? '' }));
      break;
    }
    case 'operator-left':
      // Оператор ушёл (WS закрыт): персональный pc снимается, сеанс живёт,
      // пока подключён хотя бы один оператор
      if (msg.claimId) dropOperator(msg.claimId);
      break;
    case 'idle-warning':
      text($('client-live-note'), t('client.idleWarning', { sec: msg.remainingSec ?? 60 }));
      break;
    case 'idle-clear':
      text($('client-live-note'), '');
      break;
    case 'file-link':
      // резервный релей: ссылка на файл (TTL 3 суток) — показать получателю.
      // Страница живёт на file://: относительный /api/... становился
      // file:///api/... и файл был мёртв — резолвим против адреса сервера
      // (тот же origin, куда ходят все API-запросы). Абсолютная ссылка
      // (publicUrl на сервере) проходит через new URL без изменений;
      // сервер пуст или крив — оставляем как пришло.
      if (msg.url && msg.name) {
        const relayServer = (await enot.getSettings().catch(() => null))?.serverUrl ?? '';
        let href = msg.url;
        try { href = new URL(msg.url, relayServer || undefined).href; } catch { /* без базы — как есть */ }
        const box = $('client-file-prompt');
        const a = document.createElement('a');
        a.href = href;
        a.download = msg.name;
        a.className = 'note';
        a.textContent = t('files.relayLink', { name: msg.name });
        box.textContent = '';
        box.appendChild(a);
      }
      break;
    case 'error':
      // Ранний join второго оператора (pending-consent): его offer честно
      // отвергнут сервером (not_approved) — это не ошибка СЕАНСА клиента,
      // экран ошибки ронял живой UI (W-C0). Тихий ignore: scheduleReattach
      // пере-офферит после approved.
      if (msg.code === 'not_approved' && state.session) break;
      if (state.session) { text($('client-error-text'), msg.message ?? t('common.serverError')); clientShow('error'); }
      break;
    default:
      break;
  }
});

// ---------- запуск ----------

// Текст элемента с data-i18n зависит от того, кто подключается (оператор или
// помощник по ссылке): подменяем сам ключ, applyI18n при смене языка читает атрибуты.
function setI18nText(el, attr, key) {
  el.setAttribute(attr, key);
  if (attr === 'data-i18n-html') el.innerHTML = t(key);
  else el.textContent = t(key);
}

(async function boot() {
  const s = await enot.getSettings();
  initLocale(s.locale); // сохранённый выбор, иначе системная локаль, фолбэк en
  document.documentElement.lang = getLocale();
  applyI18n(); // статическая разметка переводится после выбора языка
  if (s.version) { // футер только с фактической версией — без выдуманных чисел
    text($('app-version'), s.version);
    show($('app-footer'));
    checkForUpdate(s.version);
  }
  if (s.firstRun) { // первый запуск: экран проверки соединения (проверка обновит и чип)
    await openFirstRun();
  } else {
    updateServerChip(); // чип статуса сервера на главном экране
  }
})();
