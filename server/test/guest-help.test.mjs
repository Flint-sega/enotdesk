import test from 'node:test';
import assert from 'node:assert/strict';
import { api, adminLogin, startServer, tmpDb, wsAuth, wsConnect } from './util.mjs';

// Помощь по ссылке без аккаунта: приглашение хоста → одноразовая ссылка →
// помощник без учётной записи → обязательное согласие хоста.
// Включена по умолчанию; выключатель — админ-панель (security.guestHelp, ADR 0039),
// ENOT_GUEST_HELP=0 — жёсткий запрет развёртывания.

async function startHelp(base) {
  const created = await api(base, 'POST', '/sessions', { body: {} });
  assert.equal(created.status, 201);
  return created.json;
}

// сеанс с хостом в /signal и уже обменянной на грант ссылкой (окно attach открыто)
async function invitedGuest(base, port) {
  const created = await startHelp(base);
  const { sessionId, hostToken } = created;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const invitation = await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  assert.equal(invitation.status, 201);
  const claim = await api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } });
  assert.equal(claim.status, 201);
  return { ...created, host, claim };
}

async function invitedUser(base, adminToken, role, login) {
  const inv = await api(base, 'POST', '/invites', { token: adminToken, body: { role } });
  assert.equal(inv.status, 201);
  const password = `pass-${login}-12345`;
  const acc = await api(base, 'POST', '/invites/accept', { body: { token: inv.json.token, login, name: login, password } });
  assert.equal(acc.status, 200);
  const li = await api(base, 'POST', '/auth/login', { body: { login, password } });
  assert.equal(li.status, 200);
  return li.json.token;
}

const isOff = (r) => r.status === 403 && r.json.error.code === 'guest_help_disabled';

test('помощь по ссылке включена по умолчанию: сеанс, health и страница оператора её объявляют', async (t) => {
  const { base } = await startServer(t);
  const created = await api(base, 'POST', '/sessions', { body: {} });
  assert.equal(created.status, 201);
  assert.equal(created.json.guestHelp, true);
  assert.equal((await api(base, 'GET', '/health')).json.guestHelp, true);
  assert.match(await (await fetch(`${base}/operator`)).text(), /data-guest-help="1"/);
  // один продукт: режима «только гости» больше нет — аккаунты и страницы на месте
  assert.equal((await api(base, 'POST', '/auth/login', { body: { login: 'nobody', password: 'whatever-123' } })).status, 401);
  assert.equal((await fetch(base, { redirect: 'manual' })).headers.get('location'), '/downloads');
});

test('the operator page advertises link help only while the server has it on', async (t) => {
  for (const disabled of [true, false]) {
    const { base } = await startServer(t, { guestHelpDisabled: disabled });
    const page = await fetch(`${base}/operator`);
    const html = await page.text();
    assert.match(html, new RegExp(`data-guest-help="${disabled ? '0' : '1'}"`));
    assert.match(html, /id="login-form"/);
    assert.match(html, /id="guest-form"/);
    assert.doesNotMatch(html, /data-guest-only/, 'режим «только гости» убран');
  }
});

test('a guest invitation is single-use and grants only the approved help session', async (t) => {
  const { base, port } = await startServer(t, { leaseMs: 15_000 });
  const { sessionId, hostToken, password } = await startHelp(base);
  const other = await startHelp(base);
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const invitePath = `/sessions/${sessionId}/guest-invite`;
  assert.equal((await api(base, 'POST', invitePath, { token: other.hostToken })).status, 403);
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/claim`, { body: { password } })).status, 401);
  const invitation = await api(base, 'POST', invitePath, { token: hostToken });
  assert.equal(invitation.status, 201);
  const redeem = () => api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } });
  const claims = (await Promise.all([redeem(), redeem()])).sort((a, b) => a.status - b.status);
  assert.deepEqual(claims.map(({ status }) => status), [201, 404]);
  const { claimId, token } = claims[0].json;
  await assert.rejects(host.wait((m) => m.type === 'claim', 80), /timeout/);
  assert.equal((await api(base, 'GET', '/auth/me', { token })).status, 401);
  assert.equal((await api(base, 'GET', '/machines', { token })).status, 401);
  assert.equal((await api(base, 'GET', '/rtc-config', { token })).status, 401);
  assert.equal((await api(base, 'POST', `/sessions/${other.sessionId}/end`, { token })).status, 403);
  const guest = wsConnect(port);
  const auth = { type: 'auth', role: 'operator', sessionId, claimId, token };
  assert.equal((await wsAuth(guest, auth)).state, 'pending-consent');
  assert.equal((await host.wait((m) => m.type === 'claim')).claimId, claimId);
  const signal = { type: 'signal', data: { description: { type: 'answer', sdp: 'v=0' } } };
  guest.send(JSON.stringify(signal));
  await assert.rejects(host.wait((m) => m.type === 'signal', 80), /timeout/);
  const decision = await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  assert.equal(decision.status, 200);
  await guest.wait((m) => m.type === 'approved');
  assert.equal((await api(base, 'GET', '/rtc-config', { token })).status, 200);
  guest.send(JSON.stringify(signal));
  assert.equal((await host.wait((m) => m.type === 'signal')).from, claimId);
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/end`, { token })).status, 200);
  await guest.wait((m) => m.type === 'ended');
  assert.equal((await api(base, 'GET', '/rtc-config', { token })).status, 401);
});

test('the admin switch turns link help off and on without a restart and is audited', async (t) => {
  const dbPath = tmpDb(t);
  const { base, inst } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);
  const A = { token: admin.token };
  assert.deepEqual((await api(base, 'GET', '/settings/security', A)).json, { adminTotpRequired: false, guestHelp: true, guestHelpLocked: false });

  // выданная, но ещё не использованная ссылка перестаёт работать
  const { sessionId, hostToken } = await startHelp(base);
  const invitation = await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  assert.equal(invitation.status, 201);

  const off = await api(base, 'POST', '/settings/security', { ...A, body: { guestHelp: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.json, { adminTotpRequired: false, guestHelp: false, guestHelpLocked: false });
  assert.ok(await isOff(await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken })));
  assert.ok(await isOff(await api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } })));
  assert.equal((await api(base, 'POST', '/sessions', { body: {} })).json.guestHelp, undefined, 'клиент не показывает кнопку ссылки');
  assert.equal((await api(base, 'GET', '/health')).json.guestHelp, undefined);
  assert.match(await (await fetch(`${base}/operator`)).text(), /data-guest-help="0"/, 'страница прячет форму помощи по ссылке');
  const entry = inst.db.prepare("SELECT detail FROM audit WHERE action = 'security.config' ORDER BY id DESC LIMIT 1").get().detail;
  assert.deepEqual(JSON.parse(entry).guestHelp, { before: true, after: false });

  const on = await api(base, 'POST', '/settings/security', { ...A, body: { guestHelp: true } });
  assert.equal(on.json.guestHelp, true);
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken })).status, 201, 'сеанс хоста пережил выключение');
});

test('the switch survives a server restart', async (t) => {
  const dbPath = tmpDb(t);
  const first = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, first.base);
  assert.equal((await api(first.base, 'POST', '/settings/security', { token: admin.token, body: { guestHelp: false } })).status, 200);
  await first.inst.close();
  const second = await startServer(t, { dbPath });
  assert.equal((await api(second.base, 'POST', '/sessions', { body: {} })).json.guestHelp, undefined);
});

test('turning link help off ends the session of a helper who is waiting for consent', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);
  const g = await invitedGuest(base, port);
  const guest = wsConnect(port);
  await wsAuth(guest, { type: 'auth', role: 'operator', sessionId: g.sessionId, token: g.claim.json.token, claimId: g.claim.json.claimId });
  assert.equal((await g.host.wait((m) => m.type === 'claim')).claimId, g.claim.json.claimId);

  const endedHost = g.host.wait((m) => m.type === 'ended');
  const endedGuest = guest.wait((m) => m.type === 'ended');
  assert.equal((await api(base, 'POST', '/settings/security', { token: admin.token, body: { guestHelp: false } })).status, 200);
  assert.equal((await endedHost).reason, 'guest-disabled');
  assert.equal((await endedGuest).reason, 'guest-disabled');
  assert.equal((await api(base, 'GET', '/rtc-config', { token: g.claim.json.token })).status, 401);
});

test('turning link help off ends an approved helper session', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);
  const g = await invitedGuest(base, port);
  const guest = wsConnect(port);
  const auth = { type: 'auth', role: 'operator', sessionId: g.sessionId, token: g.claim.json.token, claimId: g.claim.json.claimId };
  await wsAuth(guest, auth);
  await g.host.wait((m) => m.type === 'claim');
  assert.equal((await api(base, 'POST', `/sessions/${g.sessionId}/decision`, { token: g.hostToken, body: { claimId: g.claim.json.claimId, allow: true } })).status, 200);
  await guest.wait((m) => m.type === 'approved');

  const endedHost = g.host.wait((m) => m.type === 'ended');
  const endedGuest = guest.wait((m) => m.type === 'ended');
  assert.equal((await api(base, 'POST', '/settings/security', { token: admin.token, body: { guestHelp: false } })).status, 200);
  assert.equal((await endedHost).reason, 'guest-disabled');
  assert.equal((await endedGuest).reason, 'guest-disabled');
});

test('turning link help off silently releases a helper who never connected: the session is free for an operator', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port, inst } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);
  const { sessionId, password, hostToken } = await startHelp(base);
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const invitation = await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  assert.equal((await api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } })).status, 201);
  // грант гостя жив: оператор с аккаунтом мимо него не проходит
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } })).status, 400);

  assert.equal((await api(base, 'POST', '/settings/security', { token: admin.token, body: { guestHelp: false } })).status, 200);
  await assert.rejects(host.wait((m) => m.type === 'ended', 80), /timeout/, 'хост ничего не заметил: сеанс не завершался');
  assert.equal(inst.db.prepare('SELECT state FROM sessions WHERE id = ?').get(sessionId).state, 'waiting');
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } })).status, 201);
});

test('ENOT_GUEST_HELP=0 is a hard prohibition: the switch is locked and nothing is audited', async (t) => {
  const dbPath = tmpDb(t);
  const { base, inst } = await startServer(t, { dbPath, guestHelpDisabled: true });
  const admin = await adminLogin(dbPath, base);
  const A = { token: admin.token };
  assert.deepEqual((await api(base, 'GET', '/settings/security', A)).json, { adminTotpRequired: false, guestHelp: false, guestHelpLocked: true });
  const on = await api(base, 'POST', '/settings/security', { ...A, body: { guestHelp: true } });
  assert.equal(on.status, 409);
  assert.equal(on.json.error.code, 'guest_help_forbidden');
  assert.equal(inst.db.prepare("SELECT count(*) c FROM audit WHERE action = 'security.config'").get().c, 0);
  const created = await startHelp(base);
  assert.ok(await isOff(await api(base, 'POST', `/sessions/${created.sessionId}/guest-invite`, { token: created.hostToken })));
});

test('only an admin changes the switch; junk and an empty body are 400; both settings in one request', async (t) => {
  const dbPath = tmpDb(t);
  const { base, inst } = await startServer(t, { dbPath, secretKey: 'a'.repeat(64) });
  const admin = await adminLogin(dbPath, base);
  const aud = await invitedUser(base, admin.token, 'auditor', 'aud-guest');
  const oper = await invitedUser(base, admin.token, 'operator', 'oper-guest');
  assert.equal((await api(base, 'GET', '/settings/security', { token: aud })).status, 200, 'аудитор видит настройку');
  assert.equal((await api(base, 'POST', '/settings/security', { token: aud, body: { guestHelp: false } })).status, 403);
  assert.equal((await api(base, 'POST', '/settings/security', { token: oper, body: { guestHelp: false } })).status, 403);
  for (const junk of ['yes', 1, null]) {
    const r = await api(base, 'POST', '/settings/security', { token: admin.token, body: { guestHelp: junk } });
    assert.equal(r.status, 400, String(junk));
  }
  assert.equal((await api(base, 'POST', '/settings/security', { token: admin.token, body: {} })).status, 400);
  assert.equal(inst.db.prepare("SELECT count(*) c FROM audit WHERE action = 'security.config'").get().c, 0, 'отказы ничего не меняют');

  // 2FA-требование и помощь по ссылке в одном запросе: применены оба, аудит один
  inst.db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').run(admin.user.id);
  const both = await api(base, 'POST', '/settings/security', { token: admin.token, body: { adminTotpRequired: true, guestHelp: false } });
  assert.equal(both.status, 200);
  assert.deepEqual(both.json, { adminTotpRequired: true, guestHelp: false, guestHelpLocked: false });
  const detail = JSON.parse(inst.db.prepare("SELECT detail FROM audit WHERE action = 'security.config' ORDER BY id DESC LIMIT 1").get().detail);
  assert.deepEqual(detail.adminTotpRequired, { before: false, after: true });
  assert.deepEqual(detail.guestHelp, { before: true, after: false });
});

test('a guest who never opens signaling does not strand the host session', async (t) => {
  let now = Date.now();
  const { base, port } = await startServer(t, { leaseMs: 15_000, sweeperMs: 15, nowMs: () => now });
  const { sessionId, hostToken } = await startHelp(base);
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });
  const issue = () => api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  const invitation = await issue();
  const claim = await api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } });
  assert.equal(claim.status, 201);
  now += 10_001;
  await assert.rejects(host.wait((m) => m.type === 'claim', 80), /timeout/);
  assert.equal((await issue()).status, 201);
  assert.equal((await api(base, 'POST', `/sessions/${sessionId}/end`, { token: claim.json.token })).status, 403);
});

test('replacing an invitation invalidates the old link and the new one expires', async (t) => {
  let now = Date.now();
  const { base } = await startServer(t, { leaseMs: 15_000, nowMs: () => now });
  const { sessionId, hostToken } = await startHelp(base);
  const issue = () => api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  const first = await issue();
  const second = await issue();
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const redeem = (invite) => api(base, 'POST', '/guest/claim', { body: { invite } });
  assert.equal((await redeem(first.json.invite)).status, 404);
  now += 5 * 60 * 1000 + 1;
  assert.equal((await redeem(second.json.invite)).status, 404);
});

test('guest claim is rate limited per IP: 12 attempts, then 429', async (t) => {
  const { base } = await startServer(t, { leaseMs: 15_000 });
  // Формат приглашения верный, а самого приглашения нет: лимитер стоит ДО
  // проверки, значит 12 попыток дают 404, тринадцатая — 429.
  const absent = { invite: `123456789.${'a'.repeat(43)}` };
  const attempt = () => api(base, 'POST', '/guest/claim', { body: absent });
  const attempts = await Promise.all(Array.from({ length: 12 }, attempt));
  assert.deepEqual(attempts.map((r) => r.status), Array(12).fill(404));
  const limited = await attempt();
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, 'rate_limited');
});

test('the host decision before the guest signaling is 409 guest_connecting', async (t) => {
  const { base, port } = await startServer(t, { leaseMs: 15_000 });
  const { sessionId, hostToken } = await startHelp(base);
  const invitation = await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  assert.equal(invitation.status, 201);
  const claim = await api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } });
  assert.equal(claim.status, 201);
  const { claimId, token } = claim.json;
  // Гость ещё не в /signal: allow хоста не одобряет сеанс втихую, а честно 409.
  const early = await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  assert.equal(early.status, 409);
  assert.equal(early.json.error.code, 'guest_connecting');
  const guest = wsConnect(port);
  const ready = await wsAuth(guest, { type: 'auth', role: 'operator', sessionId, claimId, token });
  assert.equal(ready.state, 'pending-consent', 'ранний allow не одобрил сеанс');
  // После WS-attach гостя то же решение проходит — 409 был именно про attach.
  const late = await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: hostToken, body: { claimId, allow: true } });
  assert.equal(late.status, 200);
  await guest.wait((m) => m.type === 'approved');
});

test('a live guest grant blocks regular operator claims', async (t) => {
  const { base, dbPath } = await startServer(t, { leaseMs: 15_000 });
  const { sessionId, hostToken, password } = await startHelp(base);
  const invitation = await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  assert.equal(invitation.status, 201);
  const claim = await api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } });
  assert.equal(claim.status, 201);
  // ID+пароль сеанса верные, но грант гостя жив: обычный оператор не пролезает
  // мимо единственного одобренного зрителя (даже с анонсом pending-consent).
  const admin = await adminLogin(dbPath, base);
  const blocked = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: admin.token, body: { password } });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.json.error.code, 'bad_request');
});

test('an expired or malformed guest invitation is 404 guest_invite_unavailable', async (t) => {
  let now = Date.now();
  const { base } = await startServer(t, { leaseMs: 15_000, nowMs: () => now });
  const { sessionId, hostToken } = await startHelp(base);
  const invitation = await api(base, 'POST', `/sessions/${sessionId}/guest-invite`, { token: hostToken });
  assert.equal(invitation.status, 201);
  now += 5 * 60 * 1000 + 1; // за TTL приглашения (5 минут)
  const expired = await api(base, 'POST', '/guest/claim', { body: { invite: invitation.json.invite } });
  assert.equal(expired.status, 404);
  assert.equal(expired.json.error.code, 'guest_invite_unavailable');
  const malformed = await api(base, 'POST', '/guest/claim', { body: { invite: 'это не приглашение' } });
  assert.equal(malformed.status, 404);
  assert.equal(malformed.json.error.code, 'guest_invite_unavailable');
});
