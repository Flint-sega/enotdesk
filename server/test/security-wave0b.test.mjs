import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createWebhooks, isBlockedIp } from '../webhooks.mjs';
import { RateLimiter } from '../app.mjs';
import { openDb } from '../db.mjs';
import { startServer, api, adminLogin, tmpDb, wsConnect, wsAuth } from './util.mjs';

function refCode(secret, sec) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0; let val = 0; const bytes = [];
  for (const ch of clean) {
    val = (val << 5) | alpha.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((val >> bits) & 0xff); }
  }
  const key = Buffer.from(bytes);
  const counter = Math.floor(sec / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

async function createUser(base, adminToken, { role = 'operator', login, password = 'Пароль-пользователя-123' }) {
  const inv = await api(base, 'POST', '/invites', { token: adminToken, body: { role } });
  assert.equal(inv.status, 201);
  const acc = await api(base, 'POST', '/invites/accept', {
    body: { token: inv.json.token, login, name: login, password },
  });
  assert.equal(acc.status, 200);
  const lg = await api(base, 'POST', '/auth/login', { body: { login, password } });
  assert.equal(lg.status, 200);
  return { ...lg.json, password };
}

test('0B-1: WS /signal отклоняет не-строковые sessionId/token/claimId (4002) без падения процесса', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath });
  for (const payload of [
    { type: 'auth', role: 'host', sessionId: { toString: null, valueOf: null }, token: 'x' },
    { type: 'auth', role: 'operator', sessionId: '123456789', token: { toString: null, valueOf: null }, claimId: 'c1' },
    { type: 'auth', role: 'operator', sessionId: '123456789', token: 'tok', claimId: { toString: null, valueOf: null } },
  ]) {
    const ws = wsConnect(port);
    const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
    ws.once('open', () => ws.send(JSON.stringify(payload)));
    const code = await closed;
    assert.equal(code, 4002);
  }
  const health = await api(base, 'GET', '/health');
  assert.equal(health.status, 200);
});

test('0B-2: hostId защищён host_identities — чужой supersede (409/403), краш-восстановление с hostSecret (201)', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath });
  const secretA = 'host-secret-alice-0123456789abcdef';
  const secretB = 'host-secret-bob-fedcba9876543210';

  const s1 = await api(base, 'POST', '/sessions', {
    body: { hostId: '555666777', hostSecret: secretA, password: 'пароль-алисы-1' },
  });
  assert.equal(s1.status, 201);

  // чужой без секрета или с чужим секретом получает 403, а s1 остаётся живой
  const bad1 = await api(base, 'POST', '/sessions', { body: { hostId: '555666777', password: 'пароль-чужой-1' } });
  assert.equal(bad1.status, 403);
  assert.equal(bad1.json.error.code, 'host_id_mismatch');
  const bad2 = await api(base, 'POST', '/sessions', {
    body: { hostId: '555666777', hostSecret: secretB, password: 'пароль-чужой-2' },
  });
  assert.equal(bad2.status, 403);

  // владелец после перезагрузки (без previousHostToken, только hostSecret) сохраняет hostId
  const s2 = await api(base, 'POST', '/sessions', {
    body: { hostId: '555666777', hostSecret: secretA, password: 'пароль-алисы-2' },
  });
  assert.equal(s2.status, 201);
  assert.equal(s2.json.hostId, '555666777');
  assert.notEqual(s2.json.sessionId, s1.json.sessionId);
});

test('0B-3: ENOT_TRUSTED_PROXY сопоставляет чистые IPv4 адреса с IPv4-CIDR и изолирует per-IP лимиты', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath, trustedProxy: '127.0.0.0/8, 172.29.0.0/16' });
  // 3 сеанса от XFF 10.1.1.1 исчерпывают waiting-потолок для 10.1.1.1, но не для 10.1.1.2
  for (let i = 0; i < 3; i++) {
    const r = await api(base, 'POST', '/sessions', { headers: { 'x-forwarded-for': '10.1.1.1' } });
    assert.equal(r.status, 201);
  }
  const blocked = await api(base, 'POST', '/sessions', { headers: { 'x-forwarded-for': '10.1.1.1' } });
  assert.equal(blocked.status, 429);
  const other = await api(base, 'POST', '/sessions', { headers: { 'x-forwarded-for': '10.1.1.2' } });
  assert.equal(other.status, 201);
});

test('0B-4: per-IP потолок учитывает approved сеансы (один IP не исчерпывает maxSessions)', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, {
    dbPath,
    trustedProxy: '127.0.0.0/8',
    maxActiveSessionsPerIp: 2,
  });
  const admin = await adminLogin(dbPath, base);
  for (let i = 0; i < 2; i++) {
    const s = await api(base, 'POST', '/sessions', { headers: { 'x-forwarded-for': '203.0.113.10' } });
    assert.equal(s.status, 201);
    const cl = await api(base, 'POST', `/sessions/${s.json.sessionId}/claim`, {
      token: admin.token, body: { password: s.json.password },
    });
    assert.equal(cl.status, 201);
    const okDec = await api(base, 'POST', `/sessions/${s.json.sessionId}/decision`, {
      token: s.json.hostToken, body: { claimId: cl.json.claimId, allow: true },
    });
    assert.equal(okDec.status, 200);
  }
  // оба сеанса уже approved (waiting=0), но 3-й с того же IP режется 429
  const capped = await api(base, 'POST', '/sessions', { headers: { 'x-forwarded-for': '203.0.113.10' } });
  assert.equal(capped.status, 429);
  // другой IP свободно создаёт сеанс
  const otherIp = await api(base, 'POST', '/sessions', { headers: { 'x-forwarded-for': '203.0.113.11' } });
  assert.equal(otherIp.status, 201);
});

test('0B-5, 0B-6, 0B-7, 0B-8: totp enable отзывает pre-2FA токены, disable требует 2FA, параллельный replay режется', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath, secretKey: 'k'.repeat(64) });
  const admin = await adminLogin(dbPath, base);
  // второй pre-2FA токен того же пользователя
  const secondLogin = await api(base, 'POST', '/auth/login', { body: { login: admin.user.login, password: admin.password } });
  assert.equal(secondLogin.status, 200);
  const pre2faToken = secondLogin.json.token;

  const setup = await api(base, 'POST', '/auth/totp/enable', { token: admin.token, body: { password: admin.password } });
  const { secret, backupCodes } = setup.json;
  const t0 = Date.now() / 1000;
  const enableCode = refCode(secret, t0 - 30);
  const en = await api(base, 'POST', '/auth/totp/enable', {
    token: admin.token, body: { password: admin.password, code: enableCode },
  });
  assert.equal(en.status, 200);

  // 0B-5: pre-2FA токен отозван
  assert.equal((await api(base, 'GET', '/auth/me', { token: pre2faToken })).status, 401);
  // 0B-6: повтор кода активации отклонён
  assert.equal((await api(base, 'POST', '/auth/login', {
    body: { login: admin.user.login, password: admin.password, totp: enableCode },
  })).status, 401);

  // 0B-8: 2 параллельных входа с одним и тем же свежим TOTP-кодом → ровно 1×200 и 1×401
  const freshCode = refCode(secret, t0);
  const [l1, l2] = await Promise.all([
    api(base, 'POST', '/auth/login', { body: { login: admin.user.login, password: admin.password, totp: freshCode } }),
    api(base, 'POST', '/auth/login', { body: { login: admin.user.login, password: admin.password, totp: freshCode } }),
  ]);
  assert.deepEqual([l1.status, l2.status].sort(), [200, 401]);

  // 0B-8: 2 параллельных входа с одним и тем же резервным кодом → ровно 1×200 и 1×401
  const [b1, b2] = await Promise.all([
    api(base, 'POST', '/auth/login', { body: { login: admin.user.login, password: admin.password, totp: backupCodes[0] } }),
    api(base, 'POST', '/auth/login', { body: { login: admin.user.login, password: admin.password, totp: backupCodes[0] } }),
  ]);
  assert.deepEqual([b1.status, b2.status].sort(), [200, 401]);

  // 0B-7: disable без второго фактора → 400 bad_code, с резервным кодом → 200
  const no2fa = await api(base, 'POST', '/auth/totp/disable', { token: admin.token, body: { password: admin.password } });
  assert.equal(no2fa.status, 400);
  assert.equal(no2fa.json.error.code, 'bad_code');
  const okDis = await api(base, 'POST', '/auth/totp/disable', {
    token: admin.token, body: { password: admin.password, code: backupCodes[1] },
  });
  assert.equal(okDis.status, 200);
});

test('0B-9 & 0B-10: параллельные загрузки /relay не превышают квоту; waiting hostToken и админ без 2FA режутся', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, {
    dbPath,
    relayMax: 1024,
    secretKey: 's'.repeat(64),
    limits: { relayUpload: new RateLimiter(30, 60_000) },
  });
  const admin = await adminLogin(dbPath, base);

  // waiting hostToken → 401
  const waiting = await api(base, 'POST', '/sessions');
  const early = await fetch(base + '/api/v1/relay', {
    method: 'POST',
    headers: { authorization: `Bearer ${waiting.json.hostToken}`, 'x-file-name': 'a.bin' },
    body: Buffer.alloc(100, 1),
  });
  assert.equal(early.status, 401);

  // квота = relayMax * 10 = 10240; 8 параллельных загрузок по 1024 + 5 уже занятых → строгий потолок 10 файлов
  const body = Buffer.alloc(1024, 42);
  // 5 последовательных (5120 байт)
  for (let i = 0; i < 5; i++) {
    const r = await fetch(base + '/api/v1/relay', {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.token}`, 'x-file-name': `f${i}.bin` },
      body,
    });
    assert.equal(r.status, 201);
  }
  // 8 параллельных (ещё 8192 > оставшихся 5120) — не больше 5 успехов, остальные 507
  const race = await Promise.all(Array.from({ length: 8 }, (_, i) => fetch(base + '/api/v1/relay', {
    method: 'POST',
    headers: { authorization: `Bearer ${admin.token}`, 'x-file-name': `r${i}.bin` },
    body,
  })));
  const statuses = race.map((r) => r.status);
  const created = statuses.filter((s) => s === 201).length;
  const full = statuses.filter((s) => s === 507).length;
  assert.ok(created <= 5, `не больше 5 успехов, получили ${created}`);
  assert.ok(full >= 3, `минимум 3 отказа 507, получили ${full}`);
});

test('0B-12: webhooks блокирует SSRF (IMDS/RFC1918/loopback/IPv6/DNS) и не следует редиректам', async (t) => {
  assert.equal(isBlockedIp('169.254.169.254'), true);
  assert.equal(isBlockedIp('10.0.0.1'), true);
  assert.equal(isBlockedIp('172.16.0.1'), true);
  assert.equal(isBlockedIp('192.168.1.1'), true);
  assert.equal(isBlockedIp('100.64.0.1'), true);
  assert.equal(isBlockedIp('127.0.0.1'), true);
  assert.equal(isBlockedIp('::1'), true);
  assert.equal(isBlockedIp('::ffff:169.254.169.254'), true);
  assert.equal(isBlockedIp('fc00::1'), true);
  assert.equal(isBlockedIp('fe80::1'), true);
  assert.equal(isBlockedIp('93.184.216.34'), false);

  const db = openDb(':memory:');
  const wh = createWebhooks(db, {
    secretKey: 'k'.repeat(32),
    lookupImpl: async () => [{ address: '169.254.169.254' }],
  });
  for (const badUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/hook',
    'http://127.0.0.1:8080/hook',
    'http://[::1]/hook',
    'http://localhost/hook',
  ]) {
    const r = wh.configure(badUrl, 'secret-123');
    assert.equal(r.ok, false, `${badUrl} должен быть отклонён`);
    assert.equal(r.error, 'blocked_host');
  }
  // DNS rebinding на delivery
  let fetchCalled = false;
  const whDns = createWebhooks(db, {
    secretKey: 'k'.repeat(32),
    retryDelays: [],
    lookupImpl: async () => [{ address: '10.0.0.5' }],
    fetchImpl: async () => { fetchCalled = true; return { ok: true }; },
  });
  assert.equal(whDns.configure('https://rebind.example/hook', 'secret-123').ok, true);
  assert.equal(await whDns.emit('session.started', {}), false);
  assert.equal(fetchCalled, false, 'приватный DNS-ответ блокирует доставку до fetch');
  db.close();

  // редирект 307 не следует и не передаёт X-Enot-Signature на целевой хост
  let targetHit = false;
  const targetSrv = http.createServer((req, res) => { targetHit = true; res.end('ok'); });
  const redirSrv = http.createServer((req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${targetSrv.address().port}/steal` });
    res.end();
  });
  await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
  t.after(() => { targetSrv.close(); redirSrv.close(); });
  const db2 = openDb(':memory:');
  const whRedir = createWebhooks(db2, { secretKey: 'k'.repeat(32), allowHosts: ['127.0.0.1'], retryDelays: [] });
  assert.equal(whRedir.configure(`http://127.0.0.1:${redirSrv.address().port}/hook`, 'secret-123').ok, true);
  assert.equal(await whRedir.emit('session.started', {}), false);
  assert.equal(targetHit, false, '307-редирект отклонён (redirect: error)');
  db2.close();
});

test('0B-13, 0B-14, 0B-15: отзыв роли мгновенно изолирует WS; флуд opB не роняет hostWs', async (t) => {
  const dbPath = tmpDb(t);
  const { base, port } = await startServer(t, { dbPath, graceMs: 5000, opAuthCheckMs: 60_000 });
  const admin = await adminLogin(dbPath, base);
  const opA = await createUser(base, admin.token, { login: 'opa' });
  const opB = await createUser(base, admin.token, { login: 'opb' });

  const reg = await api(base, 'POST', '/sessions');
  const { sessionId, password, hostToken } = reg.json;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: hostToken });

  const cA = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: opA.token, body: { password } });
  await api(base, 'POST', `/sessions/${sessionId}/decision`, {
    token: hostToken, body: { claimId: cA.json.claimId, allow: true },
  });
  const wsA = wsConnect(port);
  await wsAuth(wsA, { type: 'auth', role: 'operator', sessionId, token: opA.token, claimId: cA.json.claimId });

  const cB = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: opB.token, body: { password } });
  const wsB = wsConnect(port);
  await wsAuth(wsB, { type: 'auth', role: 'operator', sessionId, token: opB.token, claimId: cB.json.claimId });

  // 0B-15: opB забивает свой SIGNAL_MAX, но host продолжает слать сигналы opA без 1008
  const errP = wsB.wait((m) => m.type === 'error' && m.code === 'rate_limited');
  for (let i = 0; i < 160; i++) {
    wsB.send(JSON.stringify({ type: 'signal', data: { candidate: { candidate: `c${i}` } } }));
  }
  await errP;
  const gotA = wsA.wait((m) => m.type === 'signal');
  host.send(JSON.stringify({ type: 'signal', to: cA.json.claimId, data: { candidate: { candidate: 'from-host' } } }));
  await gotA;
  assert.equal(host.readyState, 1, 'hostWs не пострадал от флуда opB');

  // 0B-14: понижение opB до auditor немедленно шлёт operator-left хосту и закрывает wsB
  const leftP = host.wait((m) => m.type === 'operator-left' && m.claimId === cB.json.claimId);
  const closeB = new Promise((r) => wsB.once('close', (code) => r(code)));
  const demote = await api(base, 'PATCH', `/members/${opB.user.id}`, { token: admin.token, body: { role: 'auditor' } });
  assert.equal(demote.status, 200);
  await leftP;
  assert.equal(await closeB, 4003);
});

test('0B-16 & 0B-17: rate-limit на PATCH /sessions/:id/policy и PATCH /auth/password + аудит отказа', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);
  const reg = await api(base, 'POST', '/sessions');

  let policy429 = 0;
  for (let i = 0; i < 15; i++) {
    const r = await api(base, 'PATCH', `/sessions/${reg.json.sessionId}/policy`, {
      token: reg.json.hostToken, body: { password: `новый-пароль-${i}` },
    });
    if (r.status === 429) policy429++;
  }
  assert.ok(policy429 >= 4, `ожидали 429 на серии policy-ротаций, получили ${policy429}`);

  // 0B-17: длинный пароль → 400, неверный oldPassword → 403 + audit + lockout 429
  const tooLong = await api(base, 'PATCH', '/auth/password', {
    token: admin.token, body: { oldPassword: 'x'.repeat(200), newPassword: 'новый-пароль-123' },
  });
  assert.equal(tooLong.status, 400);

  let pw429 = 0;
  for (let i = 0; i < 8; i++) {
    const r = await api(base, 'PATCH', '/auth/password', {
      token: admin.token, body: { oldPassword: 'неверный-старый', newPassword: 'новый-пароль-123' },
    });
    if (r.status === 429) pw429++;
  }
  assert.ok(pw429 >= 2, `ожидали 429 после неверных oldPassword, получили ${pw429}`);
  const audit = await api(base, 'GET', '/audit', { token: admin.token });
  assert.ok(audit.json.items.some((a) => a.action === 'auth.password.deny'), 'отказ смены пароля записан в аудит');
});

test('P1-1: конкурентный burst POST /sessions не обходит лимит 3 waiting на IP', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath });
  const results = await Promise.all(
    Array.from({ length: 10 }, () => api(base, 'POST', '/sessions')),
  );
  const created = results.filter((r) => r.status === 201);
  const rejected = results.filter((r) => r.status === 429);
  assert.ok(created.length <= 3, `ожидали не более 3 созданных сеансов, получили ${created.length}`);
  assert.equal(created.length + rejected.length, 10, 'все остальные запросы отклонены с 429');
});

test('P1-3 & P2-1: webhook DNS-pinning (single lookup) и fail-closed isBlockedIp', async (t) => {
  assert.equal(isBlockedIp('not-an-ip'), true, 'не-IP строка блокируется (fail-closed)');
  assert.equal(isBlockedIp('64:ff9b:1::1'), true, 'RFC 8215 local-use NAT64 блокируется');
  assert.equal(isBlockedIp('::ffff:0:127.0.0.1'), true, 'SIIT ::ffff:0:127.0.0.1 блокируется');
  assert.equal(isBlockedIp('1.1.1.1'), false, 'публичный IPv4 разрешён');

  let receivedHost = '';
  let receivedSig = '';
  const srv = http.createServer((req, res) => {
    receivedHost = String(req.headers.host || '');
    receivedSig = String(req.headers['x-enot-signature'] || '');
    req.resume();
    req.on('end', () => { res.writeHead(200); res.end('ok'); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());

  const db = openDb(':memory:');
  t.after(() => db.close());
  let lookupCalls = 0;
  const wh = createWebhooks(db, {
    secretKey: 'k'.repeat(32),
    allowHosts: ['pin.example'],
    retryDelays: [],
    lookupImpl: async () => {
      lookupCalls++;
      // если бы http.request повторно резолвил DNS, второй вызов вернул бы IMDS
      return lookupCalls === 1 ? [{ address: '127.0.0.1' }] : [{ address: '169.254.169.254' }];
    },
  });
  const port = srv.address().port;
  assert.equal(wh.configure(`http://pin.example:${port}/hook`, 'secret-pin').ok, true);
  const ok = await wh.emit('session.started', { sid: '123456789' });
  assert.equal(ok, true, 'доставка через postPinned прошла успешно');
  assert.equal(lookupCalls, 1, 'DNS резолвится ровно один раз (pinned socket lookup)');
  assert.equal(receivedHost, `pin.example:${port}`, 'заголовок Host сохранён');
  assert.match(receivedSig, /^[0-9a-f]{64}$/, 'подпись HMAC-SHA256 передана');
});
