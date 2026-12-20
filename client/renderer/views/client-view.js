// Представление «Помощь» (клиент): регистрация сеанса, согласие, завершение.

import { $, enot, text, show, hide, setBusy, errorText } from '../dom.js';
import { state } from '../state.js';
import { t } from '../../lib/i18n.mjs';
import { cleanupSession } from '../session-media.js';

export function clientShow(section) {
  for (const id of ['client-idle', 'client-registering', 'client-waiting', 'client-consent', 'client-connected', 'client-ended', 'client-error']) {
    hide($(id));
  }
  show($('client-' + section));
  // Компактный экран: шаги 1–3 подсвечиваются по состоянию (CSS по data-state)
  $('view-client').dataset.state = section;
  // Запрос оператора: фокус — на заголовок запроса (проход доступности 23.10), чтобы
  // следующий Tab вёл к кнопкам, а диктор читал запрос. Не на «Разрешить»: случайный
  // Enter не должен выдавать доступ к компьютеру.
  if (section === 'consent') $('client-consent')?.querySelector('h2')?.focus();
  // До нажатия ID и пароль — прочерки: старый пароль после отмены уже недействителен
  if (section === 'idle') {
    text($('client-id'), '—');
    text($('client-password'), '—');
    text($('copy-status'), '');
    text($('join-status'), '');
  }
}

$('btn-start').addEventListener('click', startHelp);
$('btn-retry').addEventListener('click', startHelp);

// Возвращает {sessionId, password} при успехе, null при отказе/ошибке
// (статус уже показан). Один-клик (R04) переиспользует тот же путь.
// Флаг «create в полёте»: гвард по state.session бессилен против двух
// параллельных вызовов (join-ссылка + TEST_AUTO_SESSION уходят в один тик,
// оба видят state.session=null и создают два сеанса — ревью v0.4.6)
let joinInFlight = false;
async function startHelp() {
  if (state.session || joinInFlight) return null; // двойное начало не создаёт второй сеанс
  joinInFlight = true;
  setBusy($('btn-start'), true, t('client.startBusy'));
  clientShow('registering');
  try {
    const res = await enot.request('session.create', {});
    if (res.status !== 201) throw new Error(res.body?.error?.message ?? t('client.serverAnswered', { status: res.status }));
    state.session = { sessionId: res.body.sessionId, password: res.body.password };
    // ID ПК (hostId) закреплён за машиной и не меняется между сеансами —
    // оператор подключается по нему; sessionId внутренний, в интерфейс не идёт.
    state.session.hostId = res.body.hostId ?? res.body.sessionId;
    text($('client-id'), state.session.hostId);
    text($('client-password'), res.body.password);
    await enot.openSignal({ role: 'host', sessionId: res.body.sessionId });
    // Ссылка для помощника есть, только пока сервер разрешает помощь по ссылке
    // (security.guestHelp): шаг 2 говорит правду — со ссылкой или только с ID и паролем
    setStep2Text(res.body.guestHelp !== true);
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
    setBusy($('btn-start'), false);
  }
}

// Подменяем сами ключи data-i18n (а не только текст): applyI18n при смене языка
// перечитывает атрибуты и не вернул бы прежнюю формулировку.
function setStep2Text(accountOnly) {
  for (const [id, key] of [
    ['client-step2-title', accountOnly ? 'client.step2TitleAccount' : 'client.step2Title'],
    ['client-step2-sub', accountOnly ? 'client.step2SubAccount' : 'client.step2Sub'],
  ]) {
    $(id).setAttribute('data-i18n', key);
    text($(id), t(key));
  }
}

// One-click (R04): ссылка enotdesk://join — main уже подставил сервер из ссылки,
// здесь автостарт сеанса и репорт {sessionId,password} на hub по одноразовому
// токену (сеть — в main через enot.joinReport: CSP рендерера не пускает fetch
// на hub). Сбой репорта не роняет сеанс — честный статус рядом с ID/паролем.
enot.onJoinStart(({ server, token }) => {
  void handleJoinStart(server, token);
});

async function handleJoinStart(server, token) {
  const session = await startHelp();
  if (!session) return; // сеанс уже идёт или старт не удался — статус уже показан
  if (!server || !token) return; // автостарт тестовой сборки: репорта на hub нет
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
$('btn-copy-both').addEventListener('click', (e) => copyText(e.currentTarget, `ID: ${state.session?.hostId ?? state.session?.sessionId}\n${t('client.passLabel')}: ${state.session?.password}`, t('client.bothCopied')));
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
  try {
    const res = await enot.request('session.decision', { sessionId, claimId, allow });
    if (res.status !== 200) throw new Error(res.body?.error?.message ?? t('client.decideFail'));
    if (!allow) { cleanupSession(); clientShow('idle'); }
    // при allow ждём approved из сигналинга
  } catch (e) {
    text($('ended-reason'), errorText(e));
    cleanupSession();
    clientShow('ended');
  } finally {
    setBusy($('btn-allow'), false);
  }
}

$('btn-stop').addEventListener('click', endByHost);

async function endByHost() {
  await enot.request('session.end', { sessionId: state.session?.sessionId, asHost: true }).catch(() => {});
  cleanupSession();
  text($('ended-reason'), t('client.endedByYou'));
  clientShow('ended');
}
$('btn-again').addEventListener('click', () => { cleanupSession(); clientShow('idle'); });
