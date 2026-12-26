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

async function makeGuestInvite(base, sessionId, hostToken) {
  const res = await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  assert.equal(res.status, 201);
  return res.json.invite;
}

test('GET /api/v1/health exposes passwordAutoApprove: true, idOnlyHelp: false when guestHelp is on, and omits guest fields when disabled', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);

  const on = await api(base, 'GET', '/health');
  assert.equal(on.status, 200);
  assert.equal(on.json.guestHelp, true);
  assert.equal(on.json.idOnlyHelp, false);
  assert.equal(on.json.passwordAutoApprove, true);

  const offRes = await api(base, 'POST', '/settings/security', { token: admin.token, body: { guestHelp: false } });
  assert.equal(offRes.status, 200);
  const off = await api(base, 'GET', '/health');
  assert.equal(off.status, 200);
  assert.equal(off.json.guestHelp, undefined);
  assert.equal(off.json.idOnlyHelp, undefined);
  assert.equal(Object.hasOwn(off.json, 'idOnlyHelp'), false);
  assert.equal(off.json.passwordAutoApprove, true);

  const locked = await startServer(t, { guestHelpDisabled: true });
  const lockedHealth = await api(locked.base, 'GET', '/health');
  assert.equal(lockedHealth.status, 200);
  assert.equal(lockedHealth.json.guestHelp, undefined);
  assert.equal(lockedHealth.json.idOnlyHelp, undefined);
});

test('POST /guest/claim-id requires password (403 without), auto-approves when host sets autoApprovePassword: true, and keeps consent on legacy hosts', async (t) => {
  const { base, port } = await startServer(t, { leaseMs: 15_000 });
  const fixedHostId = '777888999';
  const { sessionId, password, host } = await startHost(base, port, { hostId: fixedHostId, autoApprovePassword: true });

  // Bare ID without password -> 403 password_required (ADR 0042)
  const noPass = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: '777 888-999', callerName: 'Иван' },
  });
  assert.equal(noPass.status, 403);
  assert.equal(noPass.json.error.code, 'password_required');

  // Wrong password -> 400 bad_request
  const wrongPass = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: '777 888-999', password: 'WrongPassword123', callerName: 'Иван' },
  });
  assert.equal(wrongPass.status, 400);
  assert.equal(wrongPass.json.error.code, 'bad_request');

  // Valid formatted 9-digit ID + password -> HTTP 201 reports pending-consent + autoApproved: true,
  // and immediately transitions to approved on WS auth (no /decision!)
  const claim = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: '777 888-999', password, callerName: 'Иван' },
  });
  assert.equal(claim.status, 201);
  assert.equal(claim.json.sessionId, sessionId);
  assert.equal(claim.json.mode, 'password');
  assert.equal(claim.json.state, 'pending-consent');
  assert.equal(claim.json.autoApproved, true);
  assert.ok(claim.json.claimId);
  assert.ok(claim.json.token.startsWith(`g.${sessionId}.`));
  assert.deepEqual(claim.json.operator, {
    id: `guest:${claim.json.claimId}`,
    name: 'Иван',
    guest: true,
    callerName: 'Иван',
  });

  const guest = wsConnect(port);
  const hostClaimP = host.wait((m) => m.type === 'claim');
  const hostApprovedP = host.wait((m) => m.type === 'approved');
  const ready = await wsAuth(guest, {
    type: 'auth',
    role: 'operator',
    sessionId,
    claimId: claim.json.claimId,
    token: claim.json.token,
  });
  assert.equal(ready.state, 'approved');
  await guest.wait((m) => m.type === 'approved');

  const claimMsg = await hostClaimP;
  assert.equal(claimMsg.claimId, claim.json.claimId);
  assert.equal(claimMsg.mode, 'password');
  assert.equal(claimMsg.autoApproved, true);
  assert.deepEqual(claimMsg.operator, {
    id: `guest:${claim.json.claimId}`,
    name: 'Иван',
    guest: true,
    callerName: 'Иван',
  });
  await hostApprovedP;

  const rtc = await api(base, 'GET', '/rtc-config', { token: claim.json.token });
  assert.equal(rtc.status, 200);

  // Legacy host (autoApprovePassword omitted / false): password still waits for host decision
  const legacyHost = await startHost(base, port);
  const sidFormatted = `${legacyHost.sessionId.slice(0, 3)}-${legacyHost.sessionId.slice(3, 6)} ${legacyHost.sessionId.slice(6, 9)}`;
  const legacyClaim = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: sidFormatted, password: legacyHost.password },
  });
  assert.equal(legacyClaim.status, 201);
  assert.equal(legacyClaim.json.sessionId, legacyHost.sessionId);
  assert.equal(legacyClaim.json.mode, 'password');
  assert.equal(legacyClaim.json.state, 'pending-consent');
  assert.equal(legacyClaim.json.autoApproved, false);
  assert.equal(legacyClaim.json.operator.name, 'Guest');
  assert.equal(legacyClaim.json.operator.callerName, undefined);
});

test('POST /guest/claim (invite link) ALWAYS requires host consent even when autoApprovePassword: true, and allow: false keeps host waiting', async (t) => {
  const { base, port, inst } = await startServer(t, { leaseMs: 15_000 });
  const { sessionId, hostToken, host } = await startHost(base, port, { autoApprovePassword: true });

  const invite = await makeGuestInvite(base, sessionId, hostToken);
  const claim = await api(base, 'POST', '/guest/claim', {
    body: { invite, callerName: 'Незнакомец' },
  });
  assert.equal(claim.status, 201);
  assert.equal(claim.json.state, 'pending-consent');
  assert.equal(claim.json.autoApproved, undefined);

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
  assert.equal(claimMsg.mode, 'link');
  assert.equal(claimMsg.autoApproved, undefined);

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
  const first = await startHost(base, port, { hostId: '111222333', autoApprovePassword: false });
  const second = await startHost(base, port, { hostId: '444555666', autoApprovePassword: false });

  const claim1 = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: '111 222 333', password: first.password, callerName: 'А' },
  });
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
  const retryByHostId = await api(base, 'POST', '/guest/claim-id', { body: { hostId: '111-222-333', password: first.password } });
  assert.equal(retryByHostId.status, 429);
  assert.equal(retryByHostId.json.error.code, 'rate_limited');

  const retryBySessionId = await api(base, 'POST', '/guest/claim-id', { body: { hostId: first.sessionId, password: first.password } });
  assert.equal(retryBySessionId.status, 429);
  assert.equal(retryBySessionId.json.error.code, 'rate_limited');

  // Another target/session from the same IP succeeds
  const otherTarget = await api(base, 'POST', '/guest/claim-id', { body: { hostId: '444 555 666', password: second.password } });
  assert.equal(otherTarget.status, 201);
  assert.equal(otherTarget.json.sessionId, second.sessionId);

  // Advancing past 60s expires cooldown
  now += 60_001;
  const afterCooldown = await api(base, 'POST', '/guest/claim-id', { body: { hostId: '111 222 333', password: first.password } });
  assert.equal(afterCooldown.status, 201);

  // Server with rejectCooldownMs: 0 allows immediate retry after allow: false
  const noCd = await startServer(t, { leaseMs: 15_000, rejectCooldownMs: 0 });
  const hNoCd = await startHost(noCd.base, noCd.port, { autoApprovePassword: false });
  const cNoCd1 = await api(noCd.base, 'POST', '/guest/claim-id', { body: { hostId: hNoCd.sessionId, password: hNoCd.password } });
  assert.equal(cNoCd1.status, 201);
  const gNoCd = wsConnect(noCd.port);
  await wsAuth(gNoCd, { type: 'auth', role: 'operator', sessionId: hNoCd.sessionId, claimId: cNoCd1.json.claimId, token: cNoCd1.json.token });
  await hNoCd.host.wait((m) => m.type === 'claim');
  assert.equal((await api(noCd.base, 'POST', `/sessions/${hNoCd.sessionId}/decision`, {
    token: hNoCd.hostToken,
    body: { claimId: cNoCd1.json.claimId, allow: false },
  })).status, 200);
  await hNoCd.host.wait((m) => m.type === 'claim-cleared');

  const cNoCd2 = await api(noCd.base, 'POST', '/guest/claim-id', { body: { hostId: hNoCd.sessionId, password: hNoCd.password } });
  assert.equal(cNoCd2.status, 201);
});

test('PATCH /sessions/:id/policy rejects allowIdOnly: true (400 id_only_unsupported), rotates password, and enforces hostToken auth', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const admin = await adminLogin(dbPath, base);
  const { sessionId, hostToken, password: initialPassword } = await startHost(base, port, { autoApprovePassword: true });
  const other = await startHost(base, port);

  // Authorization checks
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { body: { password: 'NewStrongPassword99' } })).status, 403);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: other.hostToken, body: { password: 'NewStrongPassword99' } })).status, 403);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: admin.token, body: { password: 'NewStrongPassword99' } })).status, 403);

  // Validation checks
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: hostToken, body: {} })).status, 400);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: hostToken, body: { allowIdOnly: 'false' } })).status, 400);
  assert.equal((await api(base, 'PATCH', `/sessions/${sessionId}/policy`, { token: hostToken, body: { password: 'short' } })).status, 400);

  // allowIdOnly: true is rejected with 400 id_only_unsupported (ADR 0042)
  const badAllow = await api(base, 'PATCH', `/sessions/${sessionId}/policy`, {
    token: hostToken,
    body: { allowIdOnly: true },
  });
  assert.equal(badAllow.status, 400);
  assert.equal(badAllow.json.error.code, 'id_only_unsupported');

  // allowIdOnly: false stays accepted as a no-op
  const noopAllow = await api(base, 'PATCH', `/sessions/${sessionId}/policy`, {
    token: hostToken,
    body: { allowIdOnly: false },
  });
  assert.equal(noopAllow.status, 200);
  assert.deepEqual(noopAllow.json, { ok: true, allowIdOnly: false, passwordChanged: false });

  // Rotate password
  const rotatedPassword = 'NewStrongPassword99';
  const rotated = await api(base, 'PATCH', `/sessions/${sessionId}/policy`, {
    token: hostToken,
    body: { password: rotatedPassword },
  });
  assert.equal(rotated.status, 200);
  assert.deepEqual(rotated.json, { ok: true, allowIdOnly: false, passwordChanged: true });

  // Old password fails, new password succeeds with autoApproved: true
  const oldAttempt = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId, password: initialPassword } });
  assert.equal(oldAttempt.status, 400);
  assert.equal(oldAttempt.json.error.code, 'bad_request');

  const newAttempt = await api(base, 'POST', '/guest/claim-id', { body: { hostId: sessionId, password: rotatedPassword } });
  assert.equal(newAttempt.status, 201);
  assert.equal(newAttempt.json.mode, 'password');
  assert.equal(newAttempt.json.autoApproved, true);
});

test('authenticated operator claim: requires password (403 without), auto-approves on autoApprovePassword: true, GET /connect by hostId, and password required for multi-operator join', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const admin = await adminLogin(dbPath, base);
  const op2 = await createOperator(base, admin.token, 'second-op');

  const fixedHostId = '555666777';
  const { sessionId, password, host } = await startHost(base, port, { hostId: fixedHostId, autoApprovePassword: true });

  // Operator claim without password -> 403 password_required (ADR 0042)
  const blocked = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: admin.token,
    body: {},
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error.code, 'password_required');

  // Operator claim with valid password by formatted hostId -> instant state: 'approved', autoApproved: true!
  const hostClaimP = host.wait((m) => m.type === 'claim');
  const hostApprovedP = host.wait((m) => m.type === 'approved');
  const claimed = await api(base, 'POST', '/sessions/555-666-777/claim', {
    token: admin.token,
    body: { password },
  });
  assert.equal(claimed.status, 201);
  assert.equal(claimed.json.sessionId, sessionId);
  assert.equal(claimed.json.mode, 'password');
  assert.equal(claimed.json.state, 'approved');
  assert.equal(claimed.json.autoApproved, true);

  const hostClaim = await hostClaimP;
  assert.equal(hostClaim.claimId, claimed.json.claimId);
  assert.equal(hostClaim.mode, 'password');
  assert.equal(hostClaim.autoApproved, true);
  await hostApprovedP;

  // GET /sessions/:id/connect works by formatted hostId and reports approved
  const connectByHostId = await api(base, 'GET', '/sessions/555-666-777/connect', { token: admin.token });
  assert.equal(connectByHostId.status, 200);
  assert.deepEqual(connectByHostId.json, {
    sessionId,
    claimId: claimed.json.claimId,
    state: 'approved',
    machineId: null,
  });

  // Operator WS auth immediately receives approved without /decision
  const op1Ws = wsConnect(port);
  const op1Ready = await wsAuth(op1Ws, { type: 'auth', role: 'operator', sessionId, claimId: claimed.json.claimId, token: admin.token });
  assert.equal(op1Ready.state, 'approved');
  await op1Ws.wait((m) => m.type === 'approved');

  // Multi-operator join on already approved session strictly requires password (empty password -> 403 password_required)
  const joinNoPass = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: op2.token,
    body: { password: '' },
  });
  assert.equal(joinNoPass.status, 403);
  assert.equal(joinNoPass.json.error.code, 'password_required');

  const joinNoBodyPass = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: op2.token,
    body: {},
  });
  assert.equal(joinNoBodyPass.status, 403);
  assert.equal(joinNoBodyPass.json.error.code, 'password_required');

  const joinWrongPass = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: op2.token,
    body: { password: 'WrongPassword999' },
  });
  assert.equal(joinWrongPass.status, 400);
  assert.equal(joinWrongPass.json.error.code, 'bad_request');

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
  const { sessionId, password } = await startHost(base, port, { autoApprovePassword: true });

  const off = await api(base, 'POST', '/settings/security', {
    token: admin.token,
    body: { guestHelp: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.guestHelp, false);

  const blocked = await api(base, 'POST', '/guest/claim-id', {
    body: { hostId: sessionId, password, callerName: 'Иван' },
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
    body: { hostId: sessionId, password, callerName: 'Иван' },
  });
  assert.equal(allowed.status, 201);
  assert.equal(allowed.json.mode, 'password');
  assert.equal(allowed.json.autoApproved, true);
});

test('P1-1: guest POST /sessions/:id/end in pending-consent (link invite) does not kill host registration', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const { sessionId, hostToken, host } = await startHost(base, port, { autoApprovePassword: true });

  const inv1 = await makeGuestInvite(base, sessionId, hostToken);
  const claim = await api(base, 'POST', '/guest/claim', { body: { invite: inv1, callerName: 'Гость' } });
  assert.equal(claim.status, 201);
  const g = wsConnect(port);
  await wsAuth(g, { type: 'auth', role: 'operator', sessionId, claimId: claim.json.claimId, token: claim.json.token });
  await host.wait((m) => m.type === 'claim');

  const clearedP = host.wait((m) => m.type === 'claim-cleared');
  const endRes = await api(base, 'POST', `/sessions/${sessionId}/end`, { token: claim.json.token });
  assert.equal(endRes.status, 200);
  assert.equal((await clearedP).reason, 'operator-lost');

  // Host session stays online in waiting — next invite works without host recreating session
  const inv2 = await makeGuestInvite(base, sessionId, hostToken);
  const next = await api(base, 'POST', '/guest/claim', { body: { invite: inv2, callerName: 'Следующий' } });
  assert.equal(next.status, 201);
});

test('P1-2: rejectPendingClaim clears joined session_operators on legacy consent sessions', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000, rejectCooldownMs: 0 });
  const admin = await adminLogin(dbPath, base);
  const op2 = await createOperator(base, admin.token, 'joined-op');
  const { sessionId, password, hostToken, host } = await startHost(base, port, { autoApprovePassword: false });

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

test('P1-3: auto-approve while host WS not yet connected replays claim(autoApproved:true) before approved on host WS auth', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, leaseMs: 15_000 });
  const admin = await adminLogin(dbPath, base);

  // Host creates session with autoApprovePassword: true, BEFORE opening WS /signal
  const created = await api(base, 'POST', '/sessions', { body: { autoApprovePassword: true } });
  assert.equal(created.status, 201);
  const { sessionId, password, hostToken } = created.json;

  // Operator claims by password while host WS is still offline -> auto-approved in DB
  const claimed = await api(base, 'POST', `/sessions/${sessionId}/claim`, {
    token: admin.token,
    body: { password },
  });
  assert.equal(claimed.status, 201);
  assert.equal(claimed.json.state, 'approved');
  assert.equal(claimed.json.autoApproved, true);

  // Now host connects to WS /signal -> MUST receive claim(autoApproved:true) before approved
  const host = wsConnect(port);
  const claimP = host.wait((m) => m.type === 'claim');
  const approvedP = host.wait((m) => m.type === 'approved');
  const ready = await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  assert.equal(ready.state, 'approved');
  const claimMsg = await claimP;
  assert.equal(claimMsg.claimId, claimed.json.claimId);
  assert.equal(claimMsg.mode, 'password');
  assert.equal(claimMsg.autoApproved, true);
  assert.equal(claimMsg.operator?.id, admin.user.id);
  await approvedP;
});
