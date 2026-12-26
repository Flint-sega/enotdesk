// Окно оператора в desktop (ADR 0033, этап 2): чистая логика без Electron.
// Desktop показывает браузерную программу оператора с сервера (<сервер>/operator)
// в отдельном закалённом окне; здесь — адреса, допуск навигации и проверка,
// что сервер уже отдаёт новую страницу (иначе честное «обновите сервер»).
// Помощь по ссылке без аккаунта (ADR 0039) открывается там же: ссылка на
// «свой» сервер — в окне оператора, на чужой — в браузере.

import { GUEST_INVITE_RE } from './protocol.mjs';

// Уровень страницы /operator, который понимает этот клиент. Сервер объявляет
// свой уровень в /api/v1/health (поле operatorUi). Номер версии сервера для
// этого не годится: package.json в деплое может отставать от тега релиза.
export const OPERATOR_UI_LEVEL = 1;

const HEALTH_TIMEOUT_MS = 5000;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

function originOf(serverUrl) {
  try {
    const u = new URL(serverUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch { return null; }
}

// Страница оператора со ссылкой помощи: страница сама читает приглашение из
// #guest=… и убирает его из адреса.
function guestPage(origin, invite) {
  return `${origin}/operator#guest=${encodeURIComponent(invite)}`;
}

// Адреса окна: страница оператора и страница приглашения (deep-link
// enotdesk://invite#token=… ведёт сюда же, форма принятия живёт на сервере).
export function operatorWindowUrls(serverUrl) {
  const origin = originOf(serverUrl);
  if (!origin) return null;
  return {
    origin,
    operator: `${origin}/operator`,
    invite: (token) => `${origin}/invite#token=${encodeURIComponent(String(token))}`,
    guest: (invite) => guestPage(origin, String(invite)),
    health: `${origin}/api/v1/health`,
  };
}

// Навигация окна — только рабочие маршруты программы оператора (/operator и
// /invite) внутри origin сервера. Страницы сайта (/downloads, /) внутрь
// Electron не пускаем (ADR 0041): программа не должна превращаться в сайт.
const ALLOWED_OPERATOR_PATHS = new Set(['/operator', '/invite']);

export function isAllowedNavigation(url, origin) {
  if (typeof url !== 'string' || !origin) return false;
  try {
    const u = new URL(url);
    return u.origin === origin && ALLOWED_OPERATOR_PATHS.has(u.pathname);
  } catch { return false; }
}

// Куда вести вставленную ссылку помощи. Ввод — ссылка вида
// <сервер>/operator#guest=<приглашение> или одно приглашение (оно считается
// ссылкой на сервер из настроек приложения). Ссылка на «свой» сервер
// открывается в окне оператора: странице своего сервера окно доверяет.
// Ссылку на чужой сервер окно не показывает — доверие навигации и
// сохранённые пароли привязаны к своему серверу, — она уходит в браузер по
// умолчанию, и только по https: открытый HTTP с внешнего адреса может
// подменить посредник (как в SEC-006); loopback оставлен для отладки.
// Ответ: {ok:true, kind:'app'|'browser', invite, url} либо {ok:false, reason}.
export function guestInviteTarget(input, serverUrl) {
  const own = operatorWindowUrls(serverUrl);
  const value = typeof input === 'string' ? input.trim() : '';
  const invalid = { ok: false, reason: 'invalid' };
  if (GUEST_INVITE_RE.test(value)) {
    return own ? { ok: true, kind: 'app', invite: value, url: own.guest(value) } : invalid;
  }
  let u;
  try { u = new URL(value); } catch { return invalid; }
  const invite = new URLSearchParams(u.hash.slice(1)).get('guest') ?? '';
  if (!GUEST_INVITE_RE.test(invite) || u.pathname !== '/operator' || u.search || u.username || u.password) return invalid;
  if (own && u.origin === own.origin) return { ok: true, kind: 'app', invite, url: own.guest(invite) };
  const secure = u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.includes(u.hostname));
  return secure ? { ok: true, kind: 'browser', invite, url: guestPage(u.origin, invite) } : { ok: false, reason: 'insecure' };
}

// Вердикт по ответу /api/v1/health. reason — код без локализации:
// server-unreachable (нет ответа / не наш сервер), server-outdated (старая
// страница оператора; version — что сообщил сервер, для текста пользователю).
export function evaluateHealth(status, body) {
  if (status !== 200 || !body || typeof body !== 'object' || body.ok !== true) {
    return { ok: false, reason: 'server-unreachable' };
  }
  const version = typeof body.version === 'string' ? body.version.slice(0, 40) : null;
  const level = Number.isInteger(body.operatorUi) ? body.operatorUi : 0;
  if (level < OPERATOR_UI_LEVEL) return { ok: false, reason: 'server-outdated', version };
  return { ok: true, version };
}

// Проба сервера перед открытием окна. fetchImpl — инъекцией (тесты без сети).
export async function probeOperatorServer(serverUrl, fetchImpl = fetch, timeoutMs = HEALTH_TIMEOUT_MS) {
  const urls = operatorWindowUrls(serverUrl);
  if (!urls) return { ok: false, reason: 'server-unreachable' };
  let res;
  try {
    res = await fetchImpl(urls.health, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch {
    return { ok: false, reason: 'server-unreachable' };
  }
  let body = null;
  try { body = await res.json(); } catch { /* не JSON — не наш сервер */ }
  return evaluateHealth(res.status, body);
}

// «Запомнить меня» — только для https или loopback: страницу, пришедшую по
// открытому HTTP с внешнего адреса (галочка «Разрешить HTTP»), может подменить
// посредник — такой странице сохранённый пароль не отдаём и не берём.
export function rememberAllowed(origin) {
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && LOOPBACK_HOSTS.includes(u.hostname);
  } catch { return false; }
}

// Отправитель IPC моста «запомнить меня»: только главный фрейм окна оператора
// и только со страницы сервера (не со стороннего адреса, куда окно не пускаем,
// и не из iframe).
export function isTrustedOperatorFrame({ isOperatorWindow, isMainFrame, frameUrl, origin }) {
  return isOperatorWindow === true && isMainFrame === true && isAllowedNavigation(frameUrl, origin);
}
