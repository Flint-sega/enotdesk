import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, adminLogin, api, wsConnect, wsAuth } from './util.mjs';

test('POST /machines/:id/power: RBAC, доставка через heartbeat, аудит даже при выключенном журнале', async (t) => {
  const { base, dbPath } = await startServer(t, { toastWaitMs: 1500 });
  const { token: adminTok } = await adminLogin(dbPath, base);

  // Создаём аудитора для проверки RBAC 403
  const inv = await api(base, 'POST', '/invites', { token: adminTok, body: { role: 'auditor' } });
  assert.equal(inv.status, 201);
  const acc = await api(base, 'POST', '/invites/accept', {
    body: { token: inv.json.token, name: 'Aud', login: 'aud1', password: 'password123' },
  });
  assert.equal(acc.status, 200);
  const audLogin = await api(base, 'POST', '/auth/login', { body: { login: 'aud1', password: 'password123' } });
  const audTok = audLogin.json.token;

  // Создаём оператора для проверки P1-1: без активного сеанса на машине оператор получает 403
  const opInv = await api(base, 'POST', '/invites', { token: adminTok, body: { role: 'operator' } });
  assert.equal(opInv.status, 201);
  const opAcc = await api(base, 'POST', '/invites/accept', {
    body: { token: opInv.json.token, name: 'OpPower', login: 'oppow', password: 'password123' },
  });
  assert.equal(opAcc.status, 200);
  const opTok = (await api(base, 'POST', '/auth/login', { body: { login: 'oppow', password: 'password123' } })).json.token;

  // Создаём и регистрируем машину
  const created = await api(base, 'POST', '/machines', { token: adminTok, body: { name: 'Office-PC' } });
  assert.equal(created.status, 201);
  const reg = await api(base, 'POST', '/agent/register', {
    body: { code: created.json.code, name: 'Office-PC', os: 'win32', version: '1.0.0' },
  });
  assert.equal(reg.status, 201);
  const machineId = reg.json.machineId;
  const agentTok = reg.json.token;

  // Первый heartbeat с инвентарём и новой appVersion (проверка фикса agent_version)
  const hb0 = await api(base, 'POST', '/agent/heartbeat', {
    token: agentTok,
    body: { inventory: { appVersion: '1.0.2', osVersion: 'Win11' } },
  });
  assert.equal(hb0.status, 200);
  const mInfo = await api(base, 'GET', `/machines/${machineId}`, { token: adminTok });
  assert.equal(mInfo.json.agentVersion, '1.0.2', 'inventory.appVersion обновляет agent_version');

  // Выключаем рутинный журнал: machine.power всё равно обязан писаться как событие безопасности
  const offRes = await api(base, 'POST', '/settings/retention', {
    token: adminTok, body: { auditEnabled: false },
  });
  assert.equal(offRes.status, 200);

  // Аноним → 401, аудитор → 403, оператор без активного сеанса на машине → 403 (P1-1), плохое действие → 400
  assert.equal((await api(base, 'POST', `/machines/${machineId}/power`, { body: { action: 'lock' } })).status, 401);
  assert.equal((await api(base, 'POST', `/machines/${machineId}/power`, { token: audTok, body: { action: 'lock' } })).status, 403);
  assert.equal((await api(base, 'POST', `/machines/${machineId}/power`, { token: opTok, body: { action: 'reboot' } })).status, 403);
  assert.equal((await api(base, 'POST', `/machines/${machineId}/power`, { token: adminTok, body: { action: 'format' } })).status, 400);

  // Полный цикл доставки lock: оператор вызывает /power → агент забирает и отвечает в heartbeat
  const powerReq = api(base, 'POST', `/machines/${machineId}/power`, {
    token: adminTok, body: { action: 'lock' },
  });
  await new Promise((r) => setTimeout(r, 40));
  const hb1 = await api(base, 'POST', '/agent/heartbeat', { token: agentTok });
  assert.equal(hb1.status, 200);
  assert.equal(hb1.json.power?.action, 'lock');
  assert.ok(hb1.json.power?.id);

  const hb2 = await api(base, 'POST', '/agent/heartbeat', {
    token: agentTok,
    body: { powerResult: { id: hb1.json.power.id, ok: true } },
  });
  assert.equal(hb2.status, 200);

  const powerRes = await powerReq;
  assert.equal(powerRes.status, 200);
  assert.deepEqual(powerRes.json, { ok: true, result: { ok: true } });

  // Аудит зафиксировал machine.power несмотря на auditEnabled=false
  const audit = await api(base, 'GET', '/audit', { token: adminTok });
  const powAudit = audit.json.items.find((x) => x.action === 'machine.power' && x.targetId === machineId);
  assert.ok(powAudit, 'machine.power записан в аудит как событие безопасности');
});

test('файловый релей: просроченный файл сразу отдаёт 410 gone (без 2× TTL)', async (t) => {
  let fakeNow = Date.parse('2026-12-25T12:00:00.000Z');
  const { base, dbPath } = await startServer(t, { relayTtlDays: 1, nowMs: () => fakeNow });
  const { token: tok } = await adminLogin(dbPath, base);

  const up = await fetch(`${base}/api/v1/relay`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok}`,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent('note.txt'),
      'Content-Length': '5',
    },
    body: Buffer.from('hello'),
  });
  assert.equal(up.status, 201);
  const { url } = await up.json();

  // Пока TTL не истёк — скачивается 200
  const okDl = await fetch(`${base}${url}`);
  assert.equal(okDl.status, 200);
  assert.equal(await okDl.text(), 'hello');

  // Спустя ровно 1 сутки + 1 мс — файл истёк: 410 gone сразу
  fakeNow += 86_400_000 + 1;
  const expiredDl = await fetch(`${base}${url}`);
  assert.equal(expiredDl.status, 410);
});

test('WS: переподключение присоединённого оператора сохраняет его claimId и machine-video прокидывает мониторы/inputBlocked', async (t) => {
  const { base, port, dbPath } = await startServer(t, { graceMs: 5000 });
  const { token: tok1 } = await adminLogin(dbPath, base);

  const inv = await api(base, 'POST', '/invites', { token: tok1, body: { role: 'operator' } });
  await api(base, 'POST', '/invites/accept', {
    body: { token: inv.json.token, name: 'Op2', login: 'op2', password: 'password123' },
  });
  const op2Login = await api(base, 'POST', '/auth/login', { body: { login: 'op2', password: 'password123' } });
  const tok2 = op2Login.json.token;

  const sess = await api(base, 'POST', '/sessions', { body: { password: 'secret-pw' } });
  assert.equal(sess.status, 201);
  const { sessionId, hostToken } = sess.json;

  const hostWs = wsConnect(port);
  await wsAuth(hostWs, { type: 'auth', role: 'host', sessionId, token: hostToken });

  const claim1 = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: tok1, body: { password: 'secret-pw' },
  });
  assert.equal(claim1.status, 201);
  const op1Ws = wsConnect(port);
  await wsAuth(op1Ws, { type: 'auth', role: 'operator', sessionId, claimId: claim1.json.claimId, token: tok1 });

  const dec = await api(base, 'POST', `/sessions/${sessionId}/decision`, {
    token: hostToken, body: { claimId: claim1.json.claimId, allow: true },
  });
  assert.equal(dec.status, 200);
  await op1Ws.wait((m) => m.type === 'approved');

  // Второй оператор присоединяется к живому сеансу (свой claimId)
  const claim2 = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: tok2, body: { password: 'secret-pw' },
  });
  assert.equal(claim2.status, 201);
  assert.notEqual(claim2.json.claimId, claim1.json.claimId);

  const op2Ws = wsConnect(port);
  await wsAuth(op2Ws, { type: 'auth', role: 'operator', sessionId, claimId: claim2.json.claimId, token: tok2 });
  const app2 = await op2Ws.wait((m) => m.type === 'approved');
  assert.equal(app2.claimId, claim2.json.claimId, 'присоединённый оператор получает свой claimId в replay approved, не primary');

  // machine-video прокидывает inputBlocked, monitors, monitor
  hostWs.send(JSON.stringify({
    type: 'machine-video',
    state: 'running',
    helper: { state: 'ok', displayOff: false, inputBlocked: true, monitors: 2, monitor: 1 },
  }));
  const mv = await op1Ws.wait((m) => m.type === 'machine-video');
  assert.equal(mv.helperInputBlocked, true);
  assert.equal(mv.helperMonitors, 2);
  assert.equal(mv.helperMonitor, 1);

  // Статика remote-tools.mjs отдаётся сервером
  const asset = await fetch(`${base}/web/remote-tools.mjs`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type') || '', /javascript/);

  hostWs.close();
  op1Ws.close();
  op2Ws.close();
});
