import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { openHubDb, runHubRetention, SCHEMA_VERSION } from '../db.mjs';
import { createThreadsStore } from '../threads.mjs';
import { createEmailChannel, readTextStream, messageFromImap, EMAIL_LIMITS } from '../email.mjs';
import { createSettingsStore } from '../settings.mjs';
import { createHub } from '../app.mjs';

const STRONG_V1 = 'v-' + 'A'.repeat(32);
const STRONG_V2 = 'v-' + 'B'.repeat(32);
const PLAIN = { type: 'text/plain', parameters: { charset: 'utf-8' }, encoding: '8bit', size: 50 };
const CREDS = {
  imap: { host: 'imap.test', port: 993, tls: true, user: 'support', pass: 'p4ssw0rd' },
  smtp: { host: 'smtp.test', port: 465, tls: true, user: 'support', pass: 'smtp-pw', from: 'support@test.example' },
};

function fakeEnotDesk(overrides = {}) {
  const state = { role: 'admin', meStatus: 200, ...overrides };
  const calls = [];
  const user = () => ({ id: 'u1', login: 'op', name: 'Оператор', role: state.role, active: true });
  const enotFetch = async (url) => {
    const p = new URL(url).pathname;
    calls.push(p);
    if (p === '/api/v1/auth/login') return Response.json({ token: 'tok-1', user: user(), expiresAt: '2030-01-01T00:00:00.000Z' });
    if (p === '/api/v1/auth/me') {
      if (state.meStatus !== 200) return new Response(null, { status: state.meStatus });
      return Response.json({ user: user() });
    }
    if (p === '/api/v1/auth/logout') return Response.json({ ok: true });
    if (p === '/api/v1/health') return Response.json({ ok: true });
    return new Response(null, { status: 404 });
  };
  return { enotFetch, state, calls };
}

async function startHub(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'enotdesk-hub-0e-'));
  const inst = createHub({
    dbPath: join(dir, 'hub.db'),
    port: 0,
    enotdeskUrl: 'http://enot.test',
    publicUrl: 'http://hub.example',
    secretKey: 'k'.repeat(32),
    widgetHelloMs: 500,
    ...opts,
  });
  const port = await inst.start();
  t.after(async () => {
    await inst.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { inst, port, base: `http://127.0.0.1:${port}`, db: inst.db };
}

async function loginCookie(base) {
  const r = await fetch(`${base}/api/hub/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'op', password: 'pw' }),
  });
  assert.equal(r.status, 200);
  return r.headers.getSetCookie().find((c) => c.startsWith('enot_hub_sid=')).split(';')[0];
}

function wsOpen(port, path, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  ws.log = [];
  ws.on('message', (raw) => { try { ws.log.push(JSON.parse(raw.toString())); } catch { ws.log.push(null); } });
  ws.opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
    ws.once('unexpected-response', (_q, res) => reject(new Error(`upgrade ${res.statusCode}`)));
  });
  ws.closed = new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) resolve(0);
    else ws.once('close', (code) => resolve(code));
  });
  ws.wait = (pred, ms = 2000) => new Promise((resolve, reject) => {
    const hit = ws.log.find((m) => m && pred(m));
    if (hit) return resolve(hit);
    const timer = setTimeout(() => { ws.off('message', on); reject(new Error('ws wait timeout')); }, ms);
    const on = (raw) => {
      try { const m = JSON.parse(raw.toString()); if (m && pred(m)) { clearTimeout(timer); ws.off('message', on); resolve(m); } } catch { /* */ }
    };
    ws.on('message', on);
  });
  return ws;
}

// ---- 0E-1: ImapFlow error event & lock failure logout ----

test('0E-1: ImapFlow error event is handled without crash and lock error still logs out', async () => {
  const db = openHubDb(':memory:');
  const store = createThreadsStore(db);
  const logs = [];
  let logouts = 0;
  let errorListeners = 0;

  class EmittingImap extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; }
    async connect() {
      errorListeners = this.listenerCount('error');
      this.emit('error', new Error('ECONNRESET'));
    }
    async getMailboxLock() { throw new Error('mailbox locked'); }
    async logout() { logouts++; }
  }

  const ch = createEmailChannel({ db, store, config: () => CREDS, ImapClient: EmittingImap, log: (m) => logs.push(m) });
  await ch.pollOnce();
  assert.equal(errorListeners, 1, 'error listener attached before connect');
  assert.equal(logouts, 1, 'logout called even when getMailboxLock throws');
  assert.match(logs.join('\n'), /ECONNRESET/);

  logouts = 0;
  const res = await ch.testConnection();
  assert.equal(res.imap.ok, false);
  assert.equal(logouts, 1, 'testConnection logs out after getMailboxLock failure');
});

// ---- 0E-2: readTextStream early destroy, search+UID slice, poll timeout, poison quarantine ----

test('0E-2: readTextStream destroys oversized stream early', async () => {
  let produced = 0;
  const stream = new Readable({
    read() {
      produced++;
      if (produced > 100) { this.push(null); return; }
      this.push(Buffer.alloc(1024, 0x61));
    },
  });
  const out = await readTextStream(stream, 2048);
  assert.equal(out.length, 2048);
  assert.equal(stream.destroyed, true, 'stream destroyed at maxBytes');
  assert.ok(produced <= 4, `stopped reading early (produced=${produced})`);
});

test('0E-2: search+UID FETCH slices first 50, poison message quarantined so #51 is processed, timeout resets latch', async () => {
  const db = openHubDb(':memory:');
  const store = createThreadsStore(db);
  const unseen = new Set(Array.from({ length: EMAIL_LIMITS.perPoll + 2 }, (_, i) => i + 1));
  const fetchedRanges = [];
  const marked = [];

  class SearchImap extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; }
    async connect() {}
    async getMailboxLock() { return { release() {} }; }
    async search() { return [...unseen]; }
    async *fetch(range) {
      fetchedRanges.push(range);
      const list = Array.isArray(range) ? range : [...unseen];
      for (const uid of list) {
        yield {
          uid,
          envelope: { messageId: `<m${uid}@t.test>`, subject: `Sub ${uid}`, from: { value: [{ address: `u${uid}@t.test` }] } },
          headers: Buffer.from(`Message-ID: <m${uid}@t.test>\r\n\r\n`),
          bodyStructure: PLAIN,
        };
      }
    }
    async download(uid) {
      if (uid === 1) throw new Error('corrupt MIME');
      return { content: Readable.from([Buffer.from(`body ${uid}`)]) };
    }
    async messageFlagsAdd(range) {
      const uid = range?.uid ?? range;
      marked.push(uid);
      unseen.delete(uid);
    }
    async logout() {}
  }

  const logs = [];
  const ch = createEmailChannel({
    db, store, config: () => CREDS, ImapClient: SearchImap, log: (m) => logs.push(m), poisonLimit: 3,
  });

  await ch.pollOnce();
  assert.equal(fetchedRanges[0].length, EMAIL_LIMITS.perPoll, 'UID FETCH capped to perPoll=50');
  assert.ok(!marked.includes(1), 'poison msg #1 deferred on attempt 1');
  await ch.pollOnce();
  assert.ok(!marked.includes(1), 'poison msg #1 deferred on attempt 2');
  await ch.pollOnce();
  assert.ok(marked.includes(1), 'poison msg #1 quarantined (\\Seen) on attempt 3');
  assert.ok(marked.includes(EMAIL_LIMITS.perPoll + 1), 'message #51 processed without HoL starvation');
  assert.ok(marked.includes(EMAIL_LIMITS.perPoll + 2), 'message #52 processed');

  // Wall-clock deadline resets polling latch
  let connects = 0;
  class HangingImap extends EventEmitter {
    async connect() {
      connects++;
      if (connects === 1) await new Promise(() => {}); // hangs forever
    }
    async getMailboxLock() { return { release() {} }; }
    async search() { return []; }
    async logout() {}
    close() {}
  }
  const ch2 = createEmailChannel({
    db, store, config: () => CREDS, ImapClient: HangingImap, log: () => {}, pollTimeoutMs: 40,
  });
  await ch2.pollOnce();
  await ch2.pollOnce();
  assert.equal(connects, 2, 'polling latch was reset after deadline timeout');
});

// ---- 0E-3: Schema v7 indexes, pagination, offline consent, WS caps, thread retention ----

test('0E-3: SCHEMA_VERSION=7 indexes avoid SCAN contacts & runHubRetention prunes old resolved/chat threads', () => {
  assert.equal(SCHEMA_VERSION, 7);
  const db = openHubDb(':memory:');
  const plan1 = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM contacts WHERE visitor_id = ?').all('v1').map((r) => r.detail).join(' ');
  const plan2 = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM contacts WHERE email = ?').all('a@b.test').map((r) => r.detail).join(' ');
  const plan3 = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM threads WHERE contact_id = ? AND channel = ? ORDER BY last_activity_at DESC LIMIT 1')
    .all('c1', 'chat').map((r) => r.detail).join(' ');
  assert.match(plan1, /idx_contacts_visitor/);
  assert.match(plan2, /idx_contacts_email/);
  assert.match(plan3, /idx_threads_contact/);

  let nowMs = Date.parse('2026-01-01T00:00:00Z');
  const store = createThreadsStore(db, { nowMs: () => nowMs });
  const oldChat = store.createThread({ channel: 'chat', subject: 'old chat', contact: { visitorId: STRONG_V1 }, firstMessage: { author: 'contact', body: 'hi' } });
  const oldResolved = store.createThread({ channel: 'email', subject: 'old email', contact: { email: 'old@e.test' }, firstMessage: { author: 'contact', body: 'old' } });
  store.updateThread(oldResolved.id, { status: 'resolved' });
  const oldOpenEmail = store.createThread({ channel: 'email', subject: 'open email', contact: { email: 'open@e.test' }, firstMessage: { author: 'contact', body: 'open' } });

  nowMs = Date.parse('2026-06-01T00:00:00Z'); // +151 days
  const freshChat = store.createThread({ channel: 'chat', subject: 'fresh', contact: { visitorId: STRONG_V2 }, firstMessage: { author: 'contact', body: 'new' } });

  const pruned = runHubRetention(db, { nowMs, threadDays: 90 });
  assert.equal(pruned.threads, 2, 'pruned old chat and old resolved email threads');
  assert.equal(pruned.contacts, 2, 'pruned 2 orphaned old contacts');
  assert.equal(store.getThreadMeta(oldChat.id), null);
  assert.equal(store.getThreadMeta(oldResolved.id), null);
  assert.ok(store.getThreadMeta(oldOpenEmail.id), 'open email thread kept');
  assert.ok(store.getThreadMeta(freshChat.id), 'fresh chat kept');
});

test('0E-3: offline requires consent when consentRequired=true, WS enforces per-IP cap, GET /threads/:id paginates', async (t) => {
  const f = fakeEnotDesk({ role: 'admin' });
  const h = await startHub(t, { enotFetch: f.enotFetch, maxGuestSocketsPerIp: 2 });
  const cookie = await loginCookie(h.base);

  // Enable consentRequired
  const cfgRes = await fetch(`${h.base}/api/hub/settings/widget`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ consentRequired: true }),
  });
  assert.equal(cfgRes.status, 200);

  // Offline without consent -> 400 consent_required
  const noConsent = await fetch(`${h.base}/api/hub/widget/offline`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ email: 'g@e.test', subject: 'Help', text: 'Body' }),
  });
  assert.equal(noConsent.status, 400);
  assert.equal((await noConsent.json()).error.code, 'consent_required');

  // Offline with consent:true -> 201
  const withConsent = await fetch(`${h.base}/api/hub/widget/offline`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ email: 'g@e.test', subject: 'Help', text: 'Body', consent: true }),
  });
  assert.equal(withConsent.status, 201);

  // Paginated GET /api/hub/threads/:id
  const thId = (await withConsent.json()).thread.id;
  for (let i = 0; i < 4; i++) {
    await fetch(`${h.base}/api/hub/threads/${thId}/messages`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ text: `msg ${i}` }),
    });
  }
  const page = await fetch(`${h.base}/api/hub/threads/${thId}?limit=2&offset=1`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const pageJson = await page.json();
  assert.equal(pageJson.messages.length, 2);
  assert.equal(pageJson.messages[0].body, 'msg 0');

  // Per-IP WS widget connection cap (maxGuestSocketsPerIp=2)
  const w1 = wsOpen(h.port, '/ws/widget');
  const w2 = wsOpen(h.port, '/ws/widget');
  await Promise.all([w1.opened, w2.opened]);
  const w3 = wsOpen(h.port, '/ws/widget');
  await assert.rejects(w3.opened, /upgrade 429/);
  w1.close(); w2.close();
});

// ---- 0E-4: Trusted proxy CIDR plain IPv4 ----

test('0E-4: ENOT_TRUSTED_PROXY CIDR works with plain IPv4 socket addresses', async (t) => {
  const f = fakeEnotDesk();
  const h = await startHub(t, { enotFetch: f.enotFetch, trustedProxy: '127.0.0.0/8', loginLimit: 2 });
  const req = (clientIp) => fetch(`${h.base}/api/hub/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': clientIp },
    body: JSON.stringify({ login: 'op', password: 'pw' }),
  });
  assert.equal((await req('198.51.100.1')).status, 200);
  assert.equal((await req('198.51.100.1')).status, 200);
  assert.equal((await req('198.51.100.1')).status, 429, 'same client IP hits limit');
  assert.equal((await req('198.51.100.2')).status, 200, 'different client IP gets independent bucket');
});

// ---- 0E-5: /ws/widget hello flood & visitorId immutability ----

test('0E-5: /ws/widget hello flood is throttled and cannot switch visitorId', async (t) => {
  const f = fakeEnotDesk();
  const h = await startHub(t, { enotFetch: f.enotFetch });
  const ws = wsOpen(h.port, '/ws/widget');
  await ws.opened;
  ws.send(JSON.stringify({ type: 'hello', visitorId: STRONG_V1 }));
  const r1 = await ws.wait((m) => m.type === 'ready');
  assert.equal(r1.visitorId, STRONG_V1);

  // Attempt to switch visitorId on second hello -> must stay STRONG_V1
  ws.send(JSON.stringify({ type: 'hello', visitorId: STRONG_V2 }));
  await new Promise((r) => setTimeout(r, 40));
  const readies = ws.log.filter((m) => m?.type === 'ready');
  assert.equal(readies.at(-1).visitorId, STRONG_V1, 'visitorId locked after first hello');

  // Flood hello frames -> closed with 1008
  for (let i = 0; i < 25; i++) ws.send(JSON.stringify({ type: 'hello', visitorId: `v-${'X'.repeat(30)}${String(i).padStart(2, '0')}` }));
  assert.equal(await ws.closed, 1008, 'hello flood closed with 1008');
});

// ---- 0E-6: Console CSRF & email password clear on host change ----

test('0E-6: console mutating routes block cross-origin Origin, bad Sec-Fetch-Site, and non-JSON Content-Type', async (t) => {
  const f = fakeEnotDesk({ role: 'admin' });
  const h = await startHub(t, { enotFetch: f.enotFetch });
  const cookie = await loginCookie(h.base);

  const badOrigin = await fetch(`${h.base}/api/hub/settings/widget`, {
    method: 'POST',
    headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ consentRequired: true }),
  });
  assert.equal(badOrigin.status, 403);
  assert.equal((await badOrigin.json()).error.code, 'csrf_denied');

  const badSite = await fetch(`${h.base}/api/hub/settings/widget`, {
    method: 'POST',
    headers: { cookie, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    body: JSON.stringify({ consentRequired: true }),
  });
  assert.equal(badSite.status, 403);

  const badCt = await fetch(`${h.base}/api/hub/settings/widget`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'text/plain' },
    body: JSON.stringify({ consentRequired: true }),
  });
  assert.equal(badCt.status, 403);

  const goodOrigin = await fetch(`${h.base}/api/hub/settings/widget`, {
    method: 'POST',
    headers: { cookie, origin: h.base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({ consentRequired: true }),
  });
  assert.equal(goodOrigin.status, 200);

  // Settings: changing port/user/tls also blocks password reuse
  const s = createSettingsStore(openHubDb(':memory:'), { secretKey: 'k'.repeat(32) });
  assert.equal(s.setEmail(CREDS), true);
  assert.equal(s.setEmail({ imap: { ...CREDS.imap, port: 143, pass: '' }, smtp: { ...CREDS.smtp, pass: '' } }), 'invalid');
  assert.equal(s.setEmail({ imap: { ...CREDS.imap, tls: false, pass: '' }, smtp: { ...CREDS.smtp, pass: '' } }), 'invalid');
  assert.equal(s.setEmail({ imap: { ...CREDS.imap, user: 'other', pass: '' }, smtp: { ...CREDS.smtp, pass: '' } }), 'invalid');
});

// ---- 0E-7: Email thread sender verification ----

test('0E-7: spoofed In-Reply-To from different sender does not inject into original contact thread', () => {
  const db = openHubDb(':memory:');
  const store = createThreadsStore(db);
  const ch = createEmailChannel({ db, store });
  const r1 = ch.processMessage(messageFromImap({
    uid: 1,
    envelope: { messageId: '<orig@victim.test>', subject: 'Billing', from: { value: [{ address: 'victim@corp.test' }] } },
  }, 'Legit message'));
  assert.equal(r1.status, 'created');

  const r2 = ch.processMessage(messageFromImap({
    uid: 2,
    envelope: { messageId: '<spoof@evil.test>', inReplyTo: '<orig@victim.test>', subject: 'Re: Billing', from: { value: [{ address: 'attacker@evil.test' }] } },
  }, 'Forged reply'));
  assert.equal(r2.status, 'created', 'creates a separate thread instead of appending as victim');
  assert.notEqual(r2.threadId, r1.threadId);
  assert.equal(store.getThread(r1.threadId).messages.length, 1, 'original victim thread untouched');
  assert.equal(store.getThread(r2.threadId).thread.contact.email, 'attacker@evil.test');
});

// ---- 0E-8: Widget email contact isolation & widgetCors Origin precedence ----

test('0E-8: widget cannot take over email/manual contact or list non-chat threads; widgetCors validates Origin even with Sec-Fetch-Site', async (t) => {
  const f = fakeEnotDesk({ role: 'admin' });
  const h = await startHub(t, { enotFetch: f.enotFetch });
  const cookie = await loginCookie(h.base);

  // Create existing manual ticket for victim@corp.test
  const manual = await fetch(`${h.base}/api/hub/threads`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ subject: 'Secret manual ticket', text: 'Private details', contact: { email: 'victim@corp.test', name: 'Victim' } }),
  });
  assert.equal(manual.status, 201);

  // Widget tries to claim victim@corp.test via create & offline
  const c1 = await fetch(`${h.base}/api/hub/widget/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ visitorId: STRONG_V1, email: 'victim@corp.test', name: 'Attacker' }),
  });
  assert.equal(c1.status, 201);

  const off = await fetch(`${h.base}/api/hub/widget/offline`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ visitorId: STRONG_V1, email: 'victim@corp.test', subject: 'Off', text: 'Hi' }),
  });
  assert.equal(off.status, 201);

  const list = await fetch(`${h.base}/api/hub/widget/list?visitorId=${STRONG_V1}`, {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(list.status, 200);
  const lj = await list.json();
  assert.equal(lj.threads.length, 0, 'neither manual nor email threads leak into widget/list');

  // Forged Origin with Sec-Fetch-Site: same-origin must be rejected
  const spoofCors = await fetch(`${h.base}/api/hub/widget/presence`, {
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(spoofCors.status, 403);

  // P1-10a: reverse contact squatting — widget guest pre-squats victim2@corp.test,
  // later real manual/email ticket MUST NOT merge onto the attacker's widget contact
  const squat = await fetch(`${h.base}/api/hub/widget/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ visitorId: STRONG_V2, email: 'victim2@corp.test', name: 'Spoofed Name' }),
  });
  assert.equal(squat.status, 201);
  const realTicket = await fetch(`${h.base}/api/hub/threads`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ subject: 'Real ticket', text: 'Real body', contact: { email: 'victim2@corp.test', name: 'Real Victim' } }),
  });
  assert.equal(realTicket.status, 201);
  const realJson = await realTicket.json();
  assert.equal(realJson.thread.contact.visitorId, null, 'real ticket uses isolated contact with visitor_id IS NULL');
  assert.equal(realJson.thread.contact.name, 'Real Victim', 'contact name not poisoned by widget squatter');
});

// ---- 0E-9 & 0E-10: /ws/console session revocation & strict Origin separation ----

test('0E-9 & 0E-10: /ws/console rejects widget allowlist origin, closes on logout, and blocks reply when upstream revokes session', async (t) => {
  const f = fakeEnotDesk({ role: 'admin' });
  const h = await startHub(t, { enotFetch: f.enotFetch });
  const cookie = await loginCookie(h.base);

  // Add site.example to widget origins
  await fetch(`${h.base}/api/hub/settings/widget`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ origins: ['site.example'] }),
  });

  // 0E-10: widget origin allowed on /ws/widget, rejected 403 on /ws/console
  const wWidget = wsOpen(h.port, '/ws/widget', { origin: 'https://site.example' });
  await wWidget.opened;
  wWidget.close();
  const wConsoleBad = wsOpen(h.port, '/ws/console', { cookie, origin: 'https://site.example' });
  await assert.rejects(wConsoleBad.opened, /upgrade 403/);

  // 0E-9a: logout immediately closes open /ws/console with 4003
  const w1 = wsOpen(h.port, '/ws/console', { cookie });
  await w1.opened;
  await w1.wait((m) => m.type === 'ready');
  const lo = await fetch(`${h.base}/api/hub/auth/logout`, { method: 'POST', headers: { cookie } });
  assert.equal(lo.status, 200);
  assert.equal(await w1.closed, 4003, 'logout closes /ws/console with 4003');

  // 0E-9b: upstream revocation blocks reply on open /ws/console
  const cookie2 = await loginCookie(h.base);
  const thRes = await fetch(`${h.base}/api/hub/threads`, {
    method: 'POST',
    headers: { cookie: cookie2, 'content-type': 'application/json' },
    body: JSON.stringify({ subject: 'T', text: 'First' }),
  });
  const thId = (await thRes.json()).thread.id;
  const w2 = wsOpen(h.port, '/ws/console', { cookie: cookie2 });
  await w2.opened;
  await w2.wait((m) => m.type === 'ready');

  f.state.meStatus = 401; // revoked on EnotDesk
  w2.send(JSON.stringify({ type: 'reply', threadId: thId, text: 'Unauthorized reply' }));
  assert.equal(await w2.closed, 4003, 'revoked operator closed on reply attempt');
  const msgCount = h.db.prepare('SELECT count(*) c FROM messages WHERE thread_id = ?').get(thId).c;
  assert.equal(msgCount, 1, 'unauthorized reply was not persisted');
});
