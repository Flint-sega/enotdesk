import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, api, adminLogin, tmpDb, wsConnect, wsAuth } from './util.mjs';

const OFFER = { description: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' } };
const ANSWER = { description: { type: 'answer', sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n' } };
const CAND = { candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host', sdpMid: '0' } };

async function makeOperator(base, admin, login) {
  const inv = await api(base, 'POST', '/invites', { token: admin.token, body: { role: 'operator' } });
  const password = 'Пароль-operator-123';
  await api(base, 'POST', '/invites/accept', { body: { token: inv.json.token, login, name: 'Тест operator', password } });
  const res = await api(base, 'POST', '/auth/login', { body: { login, password } });
  return res.json;
}

async function setup(t, extra = {}) {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 8000, heartbeatMs: 200, authTimeoutMs: 2000, ...extra });
  const admin = await adminLogin(dbPath, base);
  return { base, port, admin, dbPath };
}

test('полный сценарий: register → claim → consent → WS relay → end', async (t) => {
  const { base, port, admin } = await setup(t);

  const reg = await api(base, 'POST', '/sessions');
  assert.equal(reg.status, 201);
  const { sessionId, password, hostToken } = reg.json;
  assert.match(sessionId, /^\d{9}$/);
  assert.equal(password.length, 8);
  assert.ok(!/[0O1lI|]/.test(password));

  // host WS аутентифицируется первым сообщением
  const host = wsConnect(port);
  const ready = await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  assert.equal(ready.state, 'waiting');
  assert.equal(ready.role, 'host');

  // claim с неверным паролем — честный 403 bad_password (без тихого отката в ID-only)
  const badClaim = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password: 'неверный' } });
  assert.equal(badClaim.status, 403);
  assert.equal(badClaim.json.error.code, 'bad_password');

  // claim корректный; ожидание сообщения вешаем до HTTP-вызова
  const claimMsgP = host.wait((m) => m.type === 'claim');
  const claim = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password, contactId: null } });
  assert.equal(claim.status, 201);
  assert.equal(claim.json.state, 'pending-consent');
  assert.equal(claim.json.operator.name, 'Главный Енот');
  const { claimId } = claim.json;
  const claimMsg = await claimMsgP;
  assert.equal(claimMsg.claimId, claimId);
  assert.equal(claimMsg.operator.name, 'Главный Енот');

  // operator WS
  const op = wsConnect(port);
  const opReady = await wsAuth(op, { type: 'auth', role: 'operator', sessionId, token: admin.token, claimId });
  assert.equal(opReady.state, 'pending-consent');

  // сигнал до подтверждения отклонён
  op.send(JSON.stringify({ type: 'signal', data: OFFER }));
  const earlyErr = await op.wait((m) => m.type === 'error');
  assert.equal(earlyErr.code, 'not_approved');

  // решение host: согласие — оба получают approved
  const approvedHP = host.wait((m) => m.type === 'approved');
  const approvedOP = op.wait((m) => m.type === 'approved');
  const decision = await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  assert.equal(decision.status, 200);
  assert.equal((await approvedHP).claimId, claimId);
  assert.equal((await approvedOP).claimId, claimId);

  // relay: host → offer → operator; operator → answer + candidate → host
  const gotOfferP = op.wait((m) => m.type === 'signal' && m.data.description?.type === 'offer');
  host.send(JSON.stringify({ type: 'signal', data: OFFER }));
  assert.equal((await gotOfferP).data.description.sdp, OFFER.description.sdp);
  const gotAnswerP = host.wait((m) => m.type === 'signal' && m.data.description?.type === 'answer');
  const gotCandP = host.wait((m) => m.type === 'signal' && m.data.candidate);
  op.send(JSON.stringify({ type: 'signal', data: ANSWER }));
  op.send(JSON.stringify({ type: 'signal', data: CAND }));
  assert.equal((await gotAnswerP).data.description.sdp, ANSWER.description.sdp);
  assert.equal((await gotCandP).data.candidate.candidate, CAND.candidate.candidate);

  // второй оператор не получает чужие сигналы (изоляция сеансов)
  const reg2 = await api(base, 'POST', '/sessions');
  const claim2 = await api(base, 'POST', `/sessions/${reg2.json.sessionId}/claim`, {
    token: admin.token, body: { password: reg2.json.password },
  });
  const other = wsConnect(port);
  await wsAuth(other, { type: 'auth', role: 'operator', sessionId: reg2.json.sessionId, token: admin.token, claimId: claim2.json.claimId });
  const otherLeakP = other.wait((m) => m.type === 'signal', 400);
  host.send(JSON.stringify({ type: 'signal', data: { candidate: { candidate: 'candidate:second 1 udp 1 1 1 typ host' } } }));
  await assert.rejects(otherLeakP);

  // end от оператора — оба получают ended, host-сокет закрывается
  const endHP = host.wait((m) => m.type === 'ended');
  const endOP = op.wait((m) => m.type === 'ended');
  const hostCloseP = host.closeCode();
  const end = await api(base, 'POST', `/sessions/${sessionId}/end`, { token: admin.token, body: {} });
  assert.equal(end.status, 200);
  assert.equal((await endHP).reason, 'ended');
  assert.equal((await endOP).reason, 'ended');
  assert.equal(await hostCloseP, 1000);

  // повторный end легитимным вызывающим — идемпотентен
  const end2 = await api(base, 'POST', `/sessions/${sessionId}/end`, { token: hostToken, body: {} });
  assert.equal(end2.status, 200);

  // устаревший hostToken: WS и decision больше не работают
  const stale = wsConnect(port);
  await stale.opened;
  stale.send(JSON.stringify({ type: 'auth', role: 'host', sessionId, token: hostToken }));
  assert.equal(await stale.closeCode(), 4003);
  const staleDecision = await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  assert.equal(staleDecision.status, 403);
});

test('негативы: отказ в согласии, дубликат сокета, чужой decision, неверный сигнал', async (t) => {
  const { base, port, admin } = await setup(t);

  const reg = await api(base, 'POST', '/sessions');
  const { sessionId, password, hostToken } = reg.json;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const claim = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } });
  const { claimId } = claim.json;
  const op = wsConnect(port);
  await wsAuth(op, { type: 'auth', role: 'operator', sessionId, token: admin.token, claimId });

  // decision не-hostToken отклоняется
  const badDecision = await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: admin.token, body: { claimId, allow: true } });
  assert.equal(badDecision.status, 403);

  // F7 (ревью 11.12): decision на сеанс без claim'а — 400, approve с claimId: null
  // не ставит сеансу approved без оператора
  const reg0 = await api(base, 'POST', '/sessions');
  const noClaim = await api(base, 'POST', `/sessions/${reg0.json.sessionId}/decision`, { token: reg0.json.hostToken, body: { claimId: null, allow: true } });
  assert.equal(noClaim.status, 400);
  const noClaim2 = await api(base, 'POST', `/sessions/${reg0.json.sessionId}/decision`, { token: reg0.json.hostToken, body: { allow: true } });
  assert.equal(noClaim2.status, 400);
  const stateAfter = await api(base, 'GET', '/history?limit=10', { token: admin.token });
  const zero = stateAfter.json.items.find((it) => it.sessionId === reg0.json.sessionId);
  assert.ok(zero?.endedAt == null || zero.state !== 'approved', 'сеанс без claim не попадает в approved');

  // дубликат host-сокета отклоняется
  const dup = wsConnect(port);
  await dup.opened;
  dup.send(JSON.stringify({ type: 'auth', role: 'host', sessionId, token: hostToken }));
  assert.equal(await dup.closeCode(), 4004);

  // approval и неверная форма сигнала
  const approvedP = host.wait((m) => m.type === 'approved');
  await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  await approvedP;
  host.send(JSON.stringify({ type: 'signal', data: { evil: 'cross-session-injection' } }));
  assert.equal((await host.wait((m) => m.type === 'error')).code, 'bad_signal');

  // отказ клиента (ADR 0041): ended у оператора с reason denied, хост получает claim-cleared и остаётся в waiting
  const reg3 = await api(base, 'POST', '/sessions');
  const host3 = wsConnect(port);
  await wsAuth(host3, { type: 'auth', role: 'host', sessionId: reg3.json.sessionId, token: reg3.json.hostToken });
  const claim3 = await api(base, 'POST', `/sessions/${reg3.json.sessionId}/claim`, { token: admin.token, body: { password: reg3.json.password } });
  const op3 = wsConnect(port);
  await wsAuth(op3, { type: 'auth', role: 'operator', sessionId: reg3.json.sessionId, token: admin.token, claimId: claim3.json.claimId });
  const deniedP = op3.wait((m) => m.type === 'ended');
  const clearedP = host3.wait((m) => m.type === 'claim-cleared');
  await api(base, 'POST', `/sessions/${reg3.json.sessionId}/decision`, { token: reg3.json.hostToken, body: { claimId: claim3.json.claimId, allow: false } });
  assert.equal((await deniedP).reason, 'denied');
  assert.equal((await clearedP).reason, 'denied');
  // после явного завершения хостом повторный claim завершённого сеанса невозможен
  await api(base, 'POST', `/sessions/${reg3.json.sessionId}/end`, { token: reg3.json.hostToken, body: {} });
  const recl = await api(base, 'POST', `/sessions/${reg3.json.sessionId}/claim`, { token: admin.token, body: { password: reg3.json.password } });
  assert.equal(recl.status, 400);
});

test('WS: первый пакет должен быть auth в течение таймаута; иное — закрытие', async (t) => {
  const { port } = await setup(t);
  const ws = wsConnect(port);
  await ws.opened;
  ws.send(JSON.stringify({ type: 'signal', data: OFFER }));
  assert.equal(await ws.closeCode(), 4002);
});

// Таймаут согласия (решение владельца 20.12 + ADR 0041): клейм без ответа хоста
// снимается по таймауту (оператор получает ended consent-timeout, attended-хост
// получает claim-cleared и остаётся в waiting с тем же ID).
test('consent-timeout: клейм без решения хоста снимается по таймауту; ответ в окне — работает', async (t) => {
  const { base, port, admin } = await setup(t, { consentTimeoutMs: 400, rejectCooldownMs: 0 });
  const reg = await api(base, 'POST', '/sessions');
  const { sessionId, password, hostToken } = reg.json;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const claim = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } });
  assert.equal(claim.status, 201);
  const op = wsConnect(port);
  await wsAuth(op, { type: 'auth', role: 'operator', sessionId, token: admin.token, claimId: claim.json.claimId });

  // хост молчит дольше таймаута: оператор получает ended(consent-timeout), хост — claim-cleared и остаётся онлайн
  const clearedHostP = host.wait((m) => m.type === 'claim-cleared');
  const endedOpP = op.wait((m) => m.type === 'ended');
  assert.equal((await clearedHostP).reason, 'consent-timeout');
  assert.equal((await endedOpP).reason, 'consent-timeout');
  // вторая попытка после таймаута прямо к тому же сеансу хоста — проходит с ответом в окне
  const claim2 = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } });
  assert.equal(claim2.status, 201);
  const approvedP = host.wait((m) => m.type === 'approved');
  const decision = await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId: claim2.json.claimId, allow: true } });
  assert.equal(decision.status, 200);
  await approvedP;
});

// A-2w (стенд 22.10): клиент помощи сообщает операторам статус показа экрана тем же
// machine-video, что и машина: ждём системное окно Wayland / захват не удался.
// Сервер пересылает только allowlist (state, короткая reason) и только в approved.
test('attended: статус показа экрана клиента (machine-video) доходит до оператора', async (t) => {
  const { base, port, admin } = await setup(t);
  const reg = await api(base, 'POST', '/sessions');
  const { sessionId, password, hostToken } = reg.json;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const claim = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password, contactId: null } });
  const { claimId } = claim.json;
  const op = wsConnect(port);
  await wsAuth(op, { type: 'auth', role: 'operator', sessionId, token: admin.token, claimId });
  const approvedOP = op.wait((m) => m.type === 'approved');
  await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  await approvedOP;
  host.send(JSON.stringify({ type: 'machine-video', state: 'connecting', reason: 'wayland-portal', extra: 'x'.repeat(500) }));
  const mv = await op.wait((m) => m.type === 'machine-video');
  assert.deepEqual(mv, { type: 'machine-video', state: 'connecting', reason: 'wayland-portal' });
  host.send(JSON.stringify({ type: 'machine-video', state: 'error', reason: 'capture-denied' }));
  const mv2 = await op.wait((m) => m.type === 'machine-video' && m.state === 'error');
  assert.equal(mv2.reason, 'capture-denied');
  // «Скрыть экран» у клиента (приёмка 21.12): помощнику приходит paused, снова
  // показывает — running; неизвестное состояние по-прежнему превращается в error
  host.send(JSON.stringify({ type: 'machine-video', state: 'paused', reason: 'host-hidden' }));
  const mv3 = await op.wait((m) => m.type === 'machine-video' && m.state === 'paused');
  assert.deepEqual(mv3, { type: 'machine-video', state: 'paused', reason: 'host-hidden' });
  host.send(JSON.stringify({ type: 'machine-video', state: 'running' }));
  const mv4 = await op.wait((m) => m.type === 'machine-video' && m.state === 'running');
  assert.deepEqual(mv4, { type: 'machine-video', state: 'running' });
  host.send(JSON.stringify({ type: 'machine-video', state: 'whatever' }));
  // wait видит всю очередь: отличаем от прежнего error с причиной (его reason был)
  const mv5 = await op.wait((m) => m.type === 'machine-video' && m.state === 'error' && !m.reason);
  assert.deepEqual(mv5, { type: 'machine-video', state: 'error' });
  host.close(); op.close();
});

// Мультиоператор (v0.4.0): /end от присоединённого — его ВЫХОД из сеанса
// (left:true, сокет гасится, запись session_operators удаляется), сеанс для
// primary и хоста жив; /end от primary по-прежнему завершает сеанс для всех.
test('joined-оператор выходит через /end (left:true), сеанс жив; primary завершает сеанс', async (t) => {
  const { base, port, admin, dbPath } = await setup(t);
  const joinedOp = await makeOperator(base, admin, 'op-leave');
  const reg = await api(base, 'POST', '/sessions');
  const { sessionId, password, hostToken } = reg.json;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const claim = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } });
  const { claimId } = claim.json;
  const opWs = wsConnect(port);
  await wsAuth(opWs, { type: 'auth', role: 'operator', sessionId, token: admin.token, claimId });
  const approvedP = opWs.wait((m) => m.type === 'approved');
  await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  assert.equal((await approvedP).claimId, claimId);

  // коллега присоединяется существующим join-путём по паролю сеанса
  const joined = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: joinedOp.token, body: { password } });
  assert.equal(joined.status, 201);
  assert.equal(joined.json.joined, true);
  const joinedWs = wsConnect(port);
  assert.equal((await wsAuth(joinedWs, {
    type: 'auth', role: 'operator', sessionId, token: joinedOp.token, claimId: joined.json.claimId,
  })).state, 'approved');

  // его /end — выход, не завершение: left:true, сокет закрыт, хост получил operator-left
  const opLeftP = host.wait((m) => m.type === 'operator-left' && m.claimId === joined.json.claimId);
  const joinedCloseP = joinedWs.closeCode();
  const leave = await api(base, 'POST', `/sessions/${sessionId}/end`, { token: joinedOp.token, body: {} });
  assert.equal(leave.status, 200);
  assert.equal(leave.json.ok, true);
  assert.equal(leave.json.left, true);
  assert.equal(await joinedCloseP, 1000);
  assert.equal((await opLeftP).claimId, joined.json.claimId);

  // запись удалена из session_operators; повторный вход и повторный /end — отказ
  const db = new DatabaseSync(dbPath);
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_operators WHERE session_id = ?').get(sessionId).n, 0);
  } finally { db.close(); }
  const reJoin = wsConnect(port);
  await reJoin.opened;
  reJoin.send(JSON.stringify({ type: 'auth', role: 'operator', sessionId, token: joinedOp.token, claimId: joined.json.claimId }));
  assert.equal(await reJoin.closeCode(), 4003);
  const again = await api(base, 'POST', `/sessions/${sessionId}/end`, { token: joinedOp.token, body: {} });
  assert.equal(again.status, 403);

  // сеанс жив: primary получает сигналы хоста
  const gotP = opWs.wait((m) => m.type === 'signal' && m.data.description?.type === 'offer');
  host.send(JSON.stringify({ type: 'signal', data: OFFER }));
  assert.equal((await gotP).data.description.sdp, OFFER.description.sdp);

  // регресс: /end от primary завершает сеанс для всех
  const endHP = host.wait((m) => m.type === 'ended');
  const endOP = opWs.wait((m) => m.type === 'ended');
  const end = await api(base, 'POST', `/sessions/${sessionId}/end`, { token: admin.token, body: {} });
  assert.equal(end.status, 200);
  assert.equal(end.json.ok, true);
  assert.equal(end.json.left, undefined);
  assert.equal((await endHP).reason, 'ended');
  assert.equal((await endOP).reason, 'ended');
});
