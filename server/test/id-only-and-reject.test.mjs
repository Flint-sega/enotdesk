import test from 'node:test';
import assert from 'node:assert/strict';
import { api, adminLogin, startServer, tmpDb, wsAuth, wsConnect } from './util.mjs';

async function startHost(base, port, opts = {}) {
  const created = await api(base, 'POST', '/sessions', { body: opts });
  assert.equal(created.status, 201);
  const { sessionId, hostToken } = created.json;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  return { ...created.json, host };
}

async function createOperator(base, adminToken, login, role = 'operator') {
  const inv = await api(base, 'POST', '/invites', { token: adminToken, body: { role } });
  assert.equal(inv.status, 201);
  const password = `pass-${login}-12345`;
  const acc = await api(base, 'POST', '/invites/accept', { body: { token: inv.json.token, login, name: login, password } });
  assert.equal(acc.status, 200);
  const li = await api(base, 'POST', '/auth/login', { body: { login, password } });
  assert.equal(li.status, 200);
  return li.json;
}

test('GET /api/v1/health exposes idOnlyHelp: true when guest help is on and omits it when disabled', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);

  const on = await api(base, 'GET', '/health');
  assert.equal(on.status, 200);
  assert.equal(on.json.guestHelp, true);
  assert.equal(on.json.idOnlyHelp, true);

  const offRes = await api(base, 'POST', '/settings/security', { token: admin.token, body: { guestHelp: false } });
  assert.equal(offRes.status, 200);
  const off = await api(base, 'GET', '/health');
  assert.equal(off.status, 200);
  assert.equal(off.json.guestHelp, undefined);
  assert.equal(off.json.idOnlyHelp, undefined);
  assert.equal(Object.hasOwn(off.json, 'idOnlyHelp'), false);

  const locked = await startServer(t, { guestHelpDisabled: true });
  const lockedHealth = await api(locked.base, 'GET', '/health');
  assert.equal(lockedHealth.status, 200);
  assert.equal(lockedHealth.json.guestHelp, undefined);
  assert.equal(lockedHealth.json.idOnlyHelp, undefined);
});

test('POST /guest/claim-id connects by formatted 9-digit ID with callerName, host approves, rtc-config works', async (t) => {
  const { base, port } = await startServer(t, { leaseMs: 15_000 });
  const fixedHostId = '777888999';
  const { sessionId, hostToken, host } = await startHost(base, port, { hostId: fixedHostId });

  const formatted = '777 888-999';
  const claim = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: formatted, callerName: 'Иван' },
  });
  assert.equal(claim.status, 201);
  assert.equal(claim.json.sessionId, sessionId);
  assert.equal(claim.json.mode, 'id-only');
  assert.equal(claim.json.state, 'pending-consent');
  assert.ok(claim.json.claimId);
  assert.ok(claim.json.token.startsWith(`g.${sessionId}.`));
  assert.deepEqual(claim.json.operator, {
    id: `guest:${claim.json.claimId}`,
    name: 'Иван',
    guest: true,
    callerName: 'Иван',
  });

  const guest = wsConnect(port);
  const ready = await wsAuth(guest, {
    type: 'auth',
    role: 'operator',
    sessionId,
    claimId: claim.json.claimId,
    token: claim.json.token,
  });
  assert.equal(ready.state, 'pending-consent');

  const claimMsg = await host.wait((m) => m.type === 'claim');
  assert.equal(claimMsg.claimId, claim.json.claimId);
  assert.equal(claimMsg.mode, 'id-only');
  assert.deepEqual(claimMsg.operator, {
    id: `guest:${claim.json.claimId}`,
    name: 'Иван',
    guest: true,
    callerName: 'Иван',
  });

  const decision = await api(base, 'POST', `/sessions/${sessionId}/decision`, {
    token: hostToken,
    body: { claimId: claim.json.claimId, allow: true },
  });
  assert.equal(decision.status, 200);
  await guest.wait((m) => m.type === 'approved');
  await host.wait((m) => m.type === 'approved');

  const rtc = await api(base, 'GET', '/rtc-config', { token: claim.json.token });
  assert.equal(rtc.status, 200);

  // Also works by raw sessionId formatted with spaces/dashes
  const secondHost = await startHost(base, port);
  const sidFormatted = `${secondHost.sessionId.slice(0, 3)}-${secondHost.sessionId.slice(3, 6)} ${secondHost.sessionId.slice(6, 9)}`;
  const secondClaim = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sidFormatted } });
  assert.equal(secondClaim.status, 201);
  assert.equal(secondClaim.json.sessionId, secondHost.sessionId);
  assert.equal(secondClaim.json.mode, 'id-only');
  assert.equal(secondClaim.json.operator.name, 'Guest');
  assert.equal(secondClaim.json.operator.callerName, undefined);
});

test('host decision allow: false sends ended(denied) to caller, claim-cleared(denied) to host, and keeps host waiting', async (t) => {
  const { base, port, inst } = await startServer(t, { leaseMs: 15_000 });
  const { sessionId, hostToken, host } = await startHost(base, port);

  const claim = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: sessionId, callerName: 'Незнакомец' },
  });
  assert.equal(claim.status, 201);

  const guest = wsConnect(port);
  await wsAuth(guest, {
    type: 'auth',
    role: 'operator',
    sessionId,
    claimId: claim.json.claimId,
    token: claim.json.token,
  });
  await host.wait((m) => m.type === 'claim');

  const endedCaller = guest.wait((m) => m.type === 'ended');
  const clearedHost = host.wait((m) => m.type === 'claim-cleared');
  const decision = await api(base, 'POST', `/sessions/${sessionId}/decision`, {
    token: hostToken,
    body: { claimId: claim.json.claimId, allow: false },
  });
  assert.equal(decision.status, 200);

  assert.equal((await endedCaller).reason, 'denied');
  const cleared = await clearedHost;
  assert.equal(cleared.claimId, claim.json.claimId);
  assert.equal(cleared.reason, 'denied');

  await assert.rejects(host.wait((m) => m.type === 'ended', 80), /timeout/);
  const row = inst.db.prepare('SELECT state, claim_id FROM sessions WHERE id = ?').get(sessionId);
  assert.equal(row.state, 'waiting');
  assert.equal(row.claim_id, null);
  assert.equal((await api(base, 'GET', '/rtc-config', { token: claim.json.token })).status, 401);
});

test('60-second reject cooldown blocks immediate retry to same target, allows another target, and can be bypassed with rejectCooldownMs: 0', async (t) => {
  let now = Date.now();
  const { base, port } = await startServer(t, { leaseMs: 15_000, nowMs: () => now });
  const first = await startHost(base, port, { hostId: '111222333' });
  const second = await startHost(base, port, { hostId: '444555666' });

  const claim1 = await api(base, 'POST', '/guest/claim-id', { body: { hostId: '111 222 333', callerName: 'А' } });
  assert.equal(claim1.status, 201);
  const g1 = wsConnect(port);
  await wsAuth(g1, { type: 'auth', role: 'operator', sessionId: first.sessionId, claimId: claim1.json.claimId, token: claim1.json.token });
  await first.host.wait((m) => m.type === 'claim');

  const reject = await api(base, 'POST', `/sessions/${first.sessionId}/decision`, {
    token: first.hostToken,
    body: { claimId: claim1.json.claimId, allow: false },
  });
  assert.equal(reject.status, 200);
  await first.host.wait((m) => m.type === 'claim-cleared');

  // Immediate retry to same hostId or same sessionId returns 429 rate_limited
  const retryByHostId = await api(base, 'POST', '/guest/claim-id', { body: { hostId: '111-222-333' } });
  assert.equal(retryByHostId.status, 429);
  assert.equal(retryByHostId.json.error.code, 'rate_limited');

  const retryBySessionId = await api(base, 'POST', '/guest/claim-id', { body: { hostId: first.sessionId } });
  assert.equal(retryBySessionId.status, 429);
  assert.equal(retryBySessionId.json.error.code, 'rate_limited');

  // Another target/session from the same IP succeeds
  const otherTarget = await api(base, 'POST', '/guest/claim-id', { body: { hostId: '444 555 666' } });
  assert.equal(otherTarget.status, 201);
  assert.equal(otherTarget.json.sessionId, second.sessionId);

  // Advancing past 60s expires cooldown
  now += 60_001;
  const afterCooldown = await api(base, 'POST', '/guest/claim-id', { body: { hostId: '111 222 333' } });
  assert.equal(afterCooldown.status, 201);

  // Server with rejectCooldownMs: 0 allows immediate retry after allow: false
  const noCd = await startServer(t, { leaseMs: 15_000, rejectCooldownMs: 0 });
  const hNoCd = await startHost(noCd.base, noCd.port);
  const cNoCd1 = await api(noCd.base, 'POST', '/guest/claim-id', { body: { hostId: hNoCd.sessionId } });
  assert.equal(cNoCd1.status, 201);
  const gNoCd = wsConnect(noCd.port);
  await wsAuth(gNoCd, { type: 'auth', role: 'operator', sessionId: hNoCd.sessionId, claimId: cNoCd1.json.claimId, token: cNoCd1.json.token });
  await hNoCd.host.wait((m) => m.type === 'claim');
  assert.equal((await api(noCd.base, 'POST', `/sessions/${hNoCd.sessionId}/decision`, {
    token: hNoCd.hostToken,
    body: { claimId: cNoCd1.json.claimId, allow: false },
  })).status, 200);
  await hNoCd.host.wait((m) => m.type === 'claim-cleared');

  const cNoCd2 = await api(noCd.base, 'POST', '/guest/claim-id', { body: { hostId: hNoCd.sessionId } });
  assert.equal(cNoCd2.status, 201);
});

test('PATCH /sessions/:id/policy updates allowIdOnly, rotates password, and enforces hostToken authorization', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const admin = await adminLogin(dbPath, base);
  const { sessionId, hostToken, password: initialPassword, host } = await startHost(base, port);
  const other = await startHost(base, port);

  // Authorization checks
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { body: { allowIdOnly: false } })).status, 403);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: other.hostToken, body: { allowIdOnly: false } })).status, 403);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: admin.token, body: { allowIdOnly: false } })).status, 403);

  // Validation checks
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: hostToken, body: {} })).status, 400);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: hostToken, body: { allowIdOnly: 'false' } })).status, 400);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: hostToken, body: { password: 'short' } })).status, 400);

  // Flip allowIdOnly -> false
  const flipped = await api(base, 'PATCH', `/sessions/${sessionId}/policy`, {
    token: hostToken,
    body: { allowIdOnly: false },
  });
  assert.equal(flipped.status, 200);
  assert.deepEqual(flipped.json, { ok: true, allowIdOnly: false, passwordChanged: false });

  // Guest claim without password fails with 403 password_required
  const noPass = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId } });
  assert.equal(noPass.status, 403);
  assert.equal(noPass.json.error.code, 'password_required');

  // Guest claim with valid password succeeds with mode: 'password'
  const withPass = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId, password: initialPassword } });
  assert.equal(withPass.status, 201);
  assert.equal(withPass.json.mode, 'password');

  // Reject so session returns to waiting, then rotate password
  const g = wsConnect(port);
  await wsAuth(g, { type: 'auth', role: 'operator', sessionId, claimId: withPass.json.claimId, token: withPass.json.token });
  await host.wait((m) => m.type === 'claim');
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/decision`, {
    token: hostToken,
    body: { claimId: withPass.json.claimId, allow: false },
  })).status, 200);
  await host.wait((m) => m.type === 'claim-cleared');

  const rotatedPassword = 'NewStrongPassword99';
  const rotated = await api(base, 'PATCH', `/sessions/${sessionId}/policy`, {
    token: hostToken,
    body: { password: rotatedPassword },
  });
  assert.equal(rotated.status, 200);
  assert.deepEqual(rotated.json, { ok: true, allowIdOnly: false, passwordChanged: true });

  // Old password fails, new password succeeds
  const oldAttempt = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId, password: initialPassword } });
  assert.equal(oldAttempt.status, 400);
  assert.equal(oldAttempt.json.error.code, 'bad_request');

  const newAttempt = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId, password: rotatedPassword } });
  assert.equal(newAttempt.status, 201);
  assert.equal(newAttempt.json.mode, 'password');
});

test('authenticated operator claim: ID-only on waiting allowIdOnly=true, 403 on allowIdOnly=false, GET /connect by hostId, and password required for multi-operator join', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const admin = await adminLogin(dbPath, base);
  const op2 = await createOperator(base, admin.token, 'second-op');

  const fixedHostId = '555666777';
  const { sessionId, hostToken, password, host } = await startHost(base, port, { hostId: fixedHostId, allowIdOnly: true });

  // Flip allowIdOnly to false first -> operator claim without password gets 403 password_required
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, {
    token: hostToken,
    body: { allowIdOnly: false },
  })).status, 200);

  const blocked = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: admin.token,
    body: {},
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error.code, 'password_required');

  // Re-enable allowIdOnly -> operator claim without password by formatted hostId succeeds (mode: 'id-only')
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, {
    token: hostToken,
    body: { allowIdOnly: true },
  })).status, 200);

  const claimed = await api(base, 'POST', '/sessions/555-666-777/claim', {
    token: admin.token,
    body: {},
  });
  assert.equal(claimed.status, 201);
  assert.equal(claimed.json.sessionId, sessionId);
  assert.equal(claimed.json.mode, 'id-only');
  assert.equal(claimed.json.state, 'pending-consent');

  const hostClaim = await host.wait((m) => m.type === 'claim');
  assert.equal(hostClaim.claimId, claimed.json.claimId);
  assert.equal(hostClaim.mode, 'id-only');

  // GET /sessions/:id/connect works by formatted hostId
  const connectByHostId = await api(base, 'GET', '/sessions/555-666-777/connect', { token: admin.token });
  assert.equal(connectByHostId.status, 200);
  assert.deepEqual(connectByHostId.json, {
    sessionId,
    claimId: claimed.json.claimId,
    state: 'pending-consent',
    machineId: null,
  });

  // Connect first operator WS & approve session
  const op1Ws = wsConnect(port);
  await wsAuth(op1Ws, { type: 'auth', role: 'operator', sessionId, claimId: claimed.json.claimId, token: admin.token });
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/decision`, {
    token: hostToken,
    body: { claimId: claimed.json.claimId, allow: true },
  })).status, 200);
  await op1Ws.wait((m) => m.type === 'approved');

  // Multi-operator join on already approved session strictly requires password (empty password -> 400)
  const joinNoPass = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: op2.token,
    body: { password: '' },
  });
  assert.equal(joinNoPass.status, 400);
  assert.equal(joinNoPass.json.error.code, 'bad_request');

  const joinNoBodyPass = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: op2.token,
    body: {},
  });
  assert.equal(joinNoBodyPass.status, 400);
  assert.equal(joinNoBodyPass.json.error.code, 'bad_request');

  const joinWithPass = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: op2.token,
    body: { password },
  });
  assert.equal(joinWithPass.status, 201);
  assert.equal(joinWithPass.json.joined, true);
  assert.equal(joinWithPass.json.sessionId, sessionId);
});

test('POST /settings/security { guestHelp: false } disables POST /guest/claim-id with 403 guest_help_disabled', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000 });
  const admin = await adminLogin(dbPath, base);
  const { sessionId } = await startHost(base, port);

  const off = await api(base, 'POST', '/settings/security', {
    token: admin.token,
    body: { guestHelp: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.guestHelp, false);

  const blocked = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: sessionId, callerName: 'Иван' },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error.code, 'guest_help_disabled');

  // Re-enabling restores /guest/claim-id
  const on = await api(base, 'POST', '/settings/security', {
    token: admin.token,
    body: { guestHelp: true },
  });
  assert.equal(on.status, 200);
  const allowed = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: sessionId, callerName: 'Иван' },
  });
  assert.equal(allowed.status, 201);
  assert.equal(allowed.json.mode, 'id-only');
});

test('P1-1: guest POST /sessions/:id/end in pending-consent does not kill host registration', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const { sessionId, host } = await startHost(base, port);

  const claim = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId, callerName: 'Гость' } });
  assert.equal(claim.status, 201);
  const g = wsConnect(port);
  await wsAuth(g, { type: 'auth', role: 'operator', sessionId, claimId: claim.json.claimId, token: claim.json.token });
  await host.wait((m) => m.type === 'claim');

  const clearedP = host.wait((m) => m.type === 'claim-cleared');
  const endRes = await api(base, 'POST', `/sessions/${sessionId}/end`, { token: claim.json.token });
  assert.equal(endRes.status, 200);
  assert.equal((await clearedP).reason, 'operator-lost');

  // Host session stays online in waiting — next caller can connect without host recreating session
  const next = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId, callerName: 'Следующий' } });
  assert.equal(next.status, 201);
});

test('P1-2: rejectPendingClaim clears joined session_operators so rejected/rotated session cannot be re-entered', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const admin = await adminLogin(dbPath, base);
  const op2 = await createOperator(base, admin.token, 'joined-op');
  const { sessionId, password, hostToken, host } = await startHost(base, port);

  const c1 = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } });
  assert.equal(c1.status, 201);
  await host.wait((m) => m.type === 'claim');

  // Second operator joins during pending-consent
  const c2 = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: op2.token, body: { password } });
  assert.equal(c2.status, 201);
  assert.equal(c2.json.joined, true);

  // Host rejects -> session returns to waiting AND op2 is removed from session_operators
  const clearedP = host.wait((m) => m.type === 'claim-cleared');
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/decision`, {
    token: hostToken,
    body: { claimId: c1.json.claimId, allow: false },
  })).status, 200);
  await clearedP;

  const conn = await api(base, 'GET', `/sessions/${sessionId}/connect`, { token: op2.token });
  assert.equal(conn.status, 404, 'joined operator must not retain access after host rejects');
});
