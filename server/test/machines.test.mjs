import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA_VERSION } from '../db.mjs';
import { createMachinesStore, sanitizeInventory } from '../machines.mjs';
import { sha256 } from '../crypto.mjs';

// ---- миграция A01: версионированная схема ----
// База старой схемы (до schema_version) должна подниматься без потери данных,
// машины и связь сеансов с машинами — появиться.

function createLegacyDb(file) {
  // Схема «до A01»: те же таблицы, что были в проде, плюс ad-hoc колонка created_ip.
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      login TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','operator','auditor')),
      active INTEGER NOT NULL DEFAULT 1,
      password TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE auth_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE invites (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('admin','operator','auditor')),
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      revoked_at TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE contacts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      host_token_hash TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'waiting',
      contact_id TEXT,
      operator_id TEXT,
      claim_id TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      end_reason TEXT,
      lease_expires_at TEXT NOT NULL,
      created_ip TEXT
    );
    CREATE TABLE audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT,
      action TEXT NOT NULL,
      target_id TEXT,
      detail TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  `);
  db.prepare(`INSERT INTO users (id, login, name, role, active, password, created_at)
              VALUES ('u1','ops','Опс','admin',1,'хеш-пароля','2020-01-01')`).run();
  db.prepare(`INSERT INTO sessions (id, password_hash, host_token_hash, state, created_at, lease_expires_at, created_ip)
              VALUES ('s1','х','х','ended','2020-01-01','2020-01-01','127.0.0.1')`).run();
  db.close();
}

test('миграция A01: база старой схемы → новая, данные целы, машины работают', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enot-mig-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'old.db');
  createLegacyDb(file);

  const db = openDb(file);
  assert.ok(db.prepare('SELECT version FROM schema_version').get().version >= 2, 'версия поднята минимум до A01');
  assert.equal(db.prepare('SELECT version FROM schema_version').get().version, SCHEMA_VERSION);
  // пользовательские данные пережили миграцию
  assert.equal(db.prepare("SELECT login FROM users WHERE id='u1'").get().login, 'ops');
  const s = db.prepare("SELECT * FROM sessions WHERE id='s1'").get();
  assert.equal(s.created_ip, '127.0.0.1');
  assert.equal(s.state, 'ended');
  // машины живут в мигрировавшей базе, сеанс можно привязать к машине
  db.prepare(`INSERT INTO machines (id, name, group_name, onboarding_expires_at, created_at)
              VALUES ('m1','Касса-1','филиал','2026-01-01','2020-01-01')`).run();
  db.prepare(`UPDATE sessions SET machine_id='m1' WHERE id='s1'`).run();
  assert.equal(db.prepare("SELECT machine_id FROM sessions WHERE id='s1'").get().machine_id, 'm1');
  db.close();

  // повторное открытие мигрировавшей базы не ломается и не дублирует шаги
  const again = openDb(file);
  assert.equal(again.prepare('SELECT version FROM schema_version').get().version, SCHEMA_VERSION);
  assert.equal(again.prepare('SELECT count(*) c FROM machines').get().c, 1);
  again.close();
});

test('миграция A01: свежая база сразу на последней версии', () => {
  const db = openDb(':memory:');
  assert.equal(db.prepare('SELECT version FROM schema_version').get().version, SCHEMA_VERSION);
  db.close();
});

// ---- createMachinesStore ----
// Ожидания заданы вручную: код/токен возвращаются открытым текстом один раз,
// в БД лежат только их sha256; PIN сверяется, но не хранится открыто.

test('store: onboarding-код одноразовый, токен машины — только хеш в БД', () => {
  const db = openDb(':memory:');
  const store = createMachinesStore(db);

  const { machine, code, expiresAt } = store.createOnboarding({ name: 'Касса-1', groupName: 'филиал', createdBy: 'u1' });
  assert.ok(code.length >= 30, 'код высокой энтропии');
  assert.ok(expiresAt > new Date().toISOString(), 'код не просрочен при выдаче');
  assert.equal(machine.hasPin, false);
  assert.equal(machine.registered, false);
  assert.equal(machine.groupName, 'филиал');
  // sanitized-объект не несёт хешей и секретов
  for (const secret of ['pinHash', 'pin_hash', 'agentTokenHash', 'agent_token_hash', 'onboardingCodeHash', 'onboarding_code_hash']) {
    assert.ok(!(secret in machine), `нет секрета ${secret} в наружном объекте`);
  }
  // в БД — только хеш кода, не сам код
  const raw = store.get(machine.id);
  assert.equal(raw.onboarding_code_hash, sha256(code));
  assert.ok(!raw.onboarding_code_hash.includes(code.slice(10, 20)));

  // регистрация: агент меняет код на токен, код гасится
  const r1 = store.register({ code, name: 'kassa-1.local', os: 'win32', version: '1.2.3' });
  assert.ok(r1.token.length >= 30);
  assert.equal(r1.machine.name, 'kassa-1.local');
  assert.equal(r1.machine.os, 'win32');
  assert.equal(r1.machine.registered, true);
  assert.equal(r1.machine.onboardingUsedAt !== null, true);
  const rawAfter = store.get(machine.id);
  assert.equal(rawAfter.agent_token_hash, sha256(r1.token));
  assert.equal(rawAfter.onboarding_code_hash, null, 'погашенный код не хранится');

  // повторное использование кода отклонено
  assert.equal(store.register({ code, name: 'злоумышленник', os: '', version: '' }), null);
  // неизвестный код отклонён
  assert.equal(store.register({ code: 'не-код', name: 'x', os: '', version: '' }), null);
  db.close();
});

test('store: просроченный код не регистрируется', () => {
  const db = openDb(':memory:');
  const store = createMachinesStore(db);
  const { code } = store.createOnboarding({ name: 'старая', groupName: '' }, { ttlMs: -1000 });
  assert.equal(store.register({ code, name: 'x', os: '', version: '' }), null);
  db.close();
});

test('store: PIN задаётся и проверяется, снимается; revoke гасит токен, delete удаляет', () => {
  const db = openDb(':memory:');
  const store = createMachinesStore(db);
  const { machine, code } = store.createOnboarding({ name: 'СКУД', groupName: 'цех' });
  const { token } = store.register({ code, name: 'skud-1', os: 'linux', version: '9.9' });

  assert.equal(store.setPin(machine.id, '1357'), true);
  // PIN не хранится открытым текстом: в поле — scrypt-запись s1$<соль>$<хеш>.
  // Не includes('1357'): случайный hex содержит такую подстроку в ~0,25%
  // запусков (флейк CI windows 20.10).
  assert.match(store.get(machine.id).pin_hash, /^s1\$[0-9a-f]{32}\$[0-9a-f]{128}$/, 'PIN не хранится открытым текстом');
  assert.equal(store.verifyPin(machine.id, '1357'), true);
  assert.equal(store.verifyPin(machine.id, '0000'), false);
  assert.equal(store.verifyPin(machine.id, undefined), false);
  assert.equal(store.setPin(machine.id, null), true, 'PIN снимается');
  assert.equal(store.verifyPin(machine.id, '1357'), false);

  assert.equal(store.machineByToken(token).id, machine.id, 'живой токен находит машину');
  assert.equal(store.machineByToken('чужой-токен'), null);
  assert.equal(store.revoke(machine.id), true);
  assert.equal(store.machineByToken(token), null, 'после отзыва токен мёртв');
  assert.equal(store.register({ code, name: 'x', os: '', version: '' }), null, 'и отложенный код тоже');
  assert.equal(store.delete(machine.id), true);
  assert.equal(store.get(machine.id), null);
  assert.equal(store.delete(machine.id), false);
  db.close();
});

test('store: touch обновляет last_seen, list пагинирует и честно показывает online', () => {
  let t = 1_700_000_000_000;
  const db = openDb(':memory:');
  const store = createMachinesStore(db, { nowMs: () => t });

  for (const name of ['м-1', 'м-2', 'м-3']) {
    store.createOnboarding({ name, groupName: 'склад' });
    t += 1000; // машины создавались в разные моменты — порядок списка по created_at
  }
  const page1 = store.list({ limit: 2, offset: 0 });
  assert.equal(page1.total, 3);
  assert.deepEqual(page1.items.map((m) => m.name), ['м-1', 'м-2']);
  assert.deepEqual(store.list({ limit: 2, offset: 2 }).items.map((m) => m.name), ['м-3']);

  const reg = store.createOnboarding({ name: 'м-онлайн', groupName: '' });
  const { token } = store.register({ code: reg.code, name: 'онлайн', os: '', version: '' });
  const machine = store.machineByToken(token);
  assert.equal(machine.last_seen_at, null);
  assert.equal(store.list({ limit: 100 }).items.find((m) => m.id === machine.id).online, false, 'без heartbeat машины нет online');

  assert.equal(store.touch(machine.id), true);
  assert.equal(store.list({ limit: 100 }).items.find((m) => m.id === machine.id).online, true, 'свежий heartbeat → online');
  t += 120_000; // окно online ушло
  assert.equal(store.list({ limit: 100 }).items.find((m) => m.id === machine.id).online, false);
  assert.equal(store.touch('нет-такой'), false);

  // отзыв: машина не online сразу, хотя heartbeat был секунду назад (W-9 на стенде 24.10)
  assert.equal(store.touch(machine.id), true);
  t += 1000;
  assert.equal(store.revoke(machine.id), true);
  const revoked = store.list({ limit: 100 }).items.find((m) => m.id === machine.id);
  assert.equal(revoked.online, false, 'отозванная машина не показывается «в сети»');
  assert.ok(revoked.revokedAt);
  db.close();
});

// ---- инвентарь машин (R06): heartbeat агента → валидация → наружу ----
// Ожидания из таска: строки ограничены, числа числа, мусор отбрасывается;
// инвентарь ≤ 4 КБ; без инвентаря всё продолжает работать, прошлый не затирается.

test('sanitizeInventory: allowlist полей, строки ограничены, числа числа, мусор → null', () => {
  assert.deepEqual(
    sanitizeInventory({ os: 'linux', appVersion: '0.9.0', uptimeSec: 123.7, diskFreeGb: 42.567 }),
    { os: 'linux', appVersion: '0.9.0', uptimeSec: 123, diskFreeGb: 42.57 },
  );
  // неизвестные поля отбрасываются — наружу проходит только allowlist
  assert.deepEqual(sanitizeInventory({ os: 'win32', evil: '<script>', extra: { a: 1 } }), { os: 'win32' });
  // строки обрезаются до предела, пустые не хранятся
  assert.equal(sanitizeInventory({ os: 'о'.repeat(200) }).os.length, 60);
  assert.deepEqual(sanitizeInventory({ os: '   ' }), null);
  // не-строки и не-числа — поле отбрасывается
  assert.deepEqual(sanitizeInventory({ os: 42, uptimeSec: 'много' }), null);
  // отрицательные, NaN и нелепые величины — поле отбрасывается
  assert.deepEqual(sanitizeInventory({ uptimeSec: -5 }), null);
  assert.deepEqual(sanitizeInventory({ diskFreeGb: NaN }), null);
  assert.deepEqual(sanitizeInventory({ uptimeSec: 1e15 }), null);
  // переполнение 4 КБ — весь объект мусор
  assert.equal(sanitizeInventory({ junk: 'x'.repeat(5000) }), null);
  // вовсе не объект — мусор
  assert.equal(sanitizeInventory('строка'), null);
  assert.equal(sanitizeInventory(42), null);
  assert.equal(sanitizeInventory(null), null);
  assert.equal(sanitizeInventory(['linux']), null);
});

test('sanitizeInventory: macs/localIps — allowlist формата, лимит 8, мусор поэлементно', () => {
  // валидные элементы переживают мусорных соседей; формат строгий
  assert.deepEqual(
    sanitizeInventory({
      os: 'linux',
      macs: ['AA:BB:CC:DD:EE:FF', 'aa-bb-cc-dd-ee-ff', 'AA:BB:CC:DD:EE'],
      localIps: ['192.168.1.10', '10.0.0.256', '::1', '10.0.0.1'],
    }),
    { os: 'linux', macs: ['AA:BB:CC:DD:EE:FF'], localIps: ['192.168.1.10', '10.0.0.1'] },
  );
  // не-массив — поле отбрасывается целиком
  assert.deepEqual(sanitizeInventory({ macs: 'AA:BB:CC:DD:EE:FF', localIps: { a: 1 } }), null);
  // пустой массив и все-невалидные — поле отсутствует, остальные живут
  assert.deepEqual(sanitizeInventory({ os: 'linux', macs: [] }), { os: 'linux' });
  assert.deepEqual(sanitizeInventory({ os: 'linux', localIps: ['мусор'] }), { os: 'linux' });
  // потолок 8 элементов: только первые 8 валидных
  const many = Array.from({ length: 10 }, (_, i) => `AA:BB:CC:DD:EE:0${i}`);
  assert.equal(sanitizeInventory({ macs: many }).macs.length, 8);
  assert.deepEqual(
    sanitizeInventory({ macs: many }).macs.slice(-1),
    ['AA:BB:CC:DD:EE:07'],
    'девятый и дальше отброшены',
  );
  // общий бюджет 4 КБ учитывает массивы (проверка идёт по сырому JSON до разборки)
  assert.equal(
    sanitizeInventory({ macs: Array.from({ length: 250 }, () => 'AA:BB:CC:DD:EE:FF') }),
    null,
    'инвентарь с раздутым массивом — целиком мусор',
  );
});

test('store: heartbeat с инвентарём сохраняется и отдаётся; без — старый остаётся, мусор не затирает', () => {
  const db = openDb(':memory:');
  const store = createMachinesStore(db);
  const { machine, code } = store.createOnboarding({ name: 'м-инв' });
  const { token } = store.register({ code, name: 'inv-1', os: 'linux', version: '1.0' });
  const id = machine.id;
  void token;

  assert.equal(store.out(store.get(id)).inventory, null, 'у новой машины инвентаря нет');
  const inv = sanitizeInventory({ os: 'linux', appVersion: '1.0', uptimeSec: 3600, diskFreeGb: 12.5 });
  assert.equal(store.touch(id, { inventory: inv }), true);
  assert.deepEqual(store.out(store.get(id)).inventory, { os: 'linux', appVersion: '1.0', uptimeSec: 3600, diskFreeGb: 12.5 });

  // heartbeat без инвентаря не затирает сохранённый
  assert.equal(store.touch(id), true);
  assert.deepEqual(store.out(store.get(id)).inventory, { os: 'linux', appVersion: '1.0', uptimeSec: 3600, diskFreeGb: 12.5 });
  // мусор (валидация дала null) — прошлый инвентарь сохраняется
  assert.equal(store.touch(id, { inventory: null }), true);
  assert.deepEqual(store.out(store.get(id)).inventory, { os: 'linux', appVersion: '1.0', uptimeSec: 3600, diskFreeGb: 12.5 });

  // незарегистрированная машина (токена нет) не обновляется
  const other = store.createOnboarding({ name: 'м-2' });
  assert.equal(store.touch(other.machine.id, { inventory: sanitizeInventory({ os: 'x' }) }), false);
  db.close();
});

// ---- маршруты /machines*, /agent/* (шов createServer) ----

import { startServer, api, adminLogin, tmpDb, wsConnect, wsAuth } from './util.mjs';
import { RateLimiter } from '../app.mjs';

async function setup(t, extra = {}) {
  const dbPath = tmpDb(t);
  const { base, port, inst } = await startServer(t, { dbPath, ...extra });
  const admin = await adminLogin(dbPath, base);
  return { base, port, admin, dbPath, inst };
}

async function makeUser(base, admin, role, login) {
  const inv = await api(base, 'POST', '/invites', { token: admin.token, body: { role } });
  const password = `Пароль-${role}-123`;
  await api(base, 'POST', '/invites/accept', { body: { token: inv.json.token, login, name: `Тест ${role}`, password } });
  const res = await api(base, 'POST', '/auth/login', { body: { login, password } });
  return res.json;
}

async function onboardAndRegister(base, admin, { name = 'Касса-1', groupName = 'филиал' } = {}) {
  const created = await api(base, 'POST', '/machines', { token: admin.token, body: { name, group: groupName } });
  assert.equal(created.status, 201);
  const reg = await api(base, 'POST', '/agent/register', {
    body: { code: created.json.code, name: name.toLowerCase() + '.local', os: 'linux', version: '0.9.0' },
  });
  assert.equal(reg.status, 201);
  return { created: created.json, reg: reg.json };
}

test('machines API: RBAC — создание/удаление/PIN только админ; список оператору; пагинация', async (t) => {
  const { base, admin } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-rbac');
  const auditor = await makeUser(base, admin, 'auditor', 'aud-rbac');

  assert.equal((await api(base, 'GET', '/machines')).status, 401, 'без токена нельзя');
  assert.equal((await api(base, 'POST', '/machines', { token: operator.token, body: { name: 'х' } })).status, 403);
  assert.equal((await api(base, 'DELETE', '/machines/m1', { token: operator.token })).status, 403);
  assert.equal((await api(base, 'POST', '/machines/m1/pin', { token: operator.token, body: { pin: '1234' } })).status, 403);
  assert.equal((await api(base, 'POST', '/machines/m1/revoke', { token: operator.token })).status, 403);
  assert.equal((await api(base, 'GET', '/machines', { token: auditor.token })).status, 403, 'аудитор — только чтение своих зон');

  const created = await api(base, 'POST', '/machines', { token: admin.token, body: { name: 'Касса-1', group: 'филиал' } });
  assert.equal(created.status, 201);
  assert.ok(created.json.code);
  for (const k of ['pin_hash', 'agent_token_hash', 'onboarding_code_hash', 'pinHash', 'agentTokenHash', 'code']) {
    assert.ok(!(k in created.json.machine), `в наружной машине нет ${k}`);
  }

  // незарегистрированную машину claim не пускает — честная причина
  const early = await api(base, 'POST', `/machines/${created.json.machine.id}/claim`, { token: operator.token, body: { reason: 'рано' } });
  assert.equal(early.status, 409);
  assert.equal(early.json.error.code, 'not_registered');

  // пагинация как у members
  await api(base, 'POST', '/machines', { token: admin.token, body: { name: 'м-2', group: '' } });
  await api(base, 'POST', '/machines', { token: admin.token, body: { name: 'м-3' } });
  const page = await api(base, 'GET', '/machines?limit=2&offset=2', { token: operator.token });
  assert.equal(page.status, 200);
  assert.equal(page.json.total, 3);
  assert.equal(page.json.items.length, 1);

  // валидация входа
  assert.equal((await api(base, 'POST', '/machines', { token: admin.token, body: {} })).status, 400);
  assert.equal((await api(base, 'POST', '/machines', { token: admin.token, body: { name: ' '.repeat(121) } })).status, 400);
  assert.equal((await api(base, 'POST', '/machines', { token: admin.token, body: { name: 'ок', group: 'г'.repeat(61) } })).status, 400);
});

test('полный цикл: код → регистрация → claim с причиной → агент принимает claim', async (t) => {
  const { base, port, admin } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-cycle');
  const { created, reg } = await onboardAndRegister(base, admin);

  // повторное использование кода отклонено
  const reuse = await api(base, 'POST', '/agent/register', { body: { code: created.code, name: 'двойник', os: '', version: '' } });
  assert.equal(reuse.status, 400);

  // claim без причины — отказ
  const noReason = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: {} });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.json.error.code, 'reason_required');

  // несуществующая машина — 404
  assert.equal((await api(base, 'POST', '/machines/no-such-machine/claim', { token: operator.token, body: { reason: 'х' } })).status, 404);

  const claimed = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: { reason: 'Плановое обслуживание СКУД' } });
  assert.equal(claimed.status, 201);
  const { sessionId, claimId } = claimed.json;

  // аудит: actor=machine-id, unattended=true, причина записана без PIN-ов
  const audit = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
  const entry = audit.json.items.find((a) => a.action === 'machine.claim' && a.targetId === sessionId);
  assert.ok(entry, 'успешный claim в аудите');
  assert.equal(entry.actorId, created.machine.id);
  assert.equal(entry.detail.unattended, true);
  assert.equal(entry.detail.reason, 'Плановое обслуживание СКУД');
  const denyEntry = audit.json.items.find((a) => a.action === 'machine.claim.deny');
  assert.ok(denyEntry, 'отказ в аудите');
  assert.equal(denyEntry.detail.unattended, true);
  assert.equal(denyEntry.actorId, created.machine.id);

  // агент обнаруживает сеанс по своему токену
  const sess = await api(base, 'GET', '/agent/session', { token: reg.token });
  assert.equal(sess.status, 200);
  assert.equal(sess.json.sessionId, sessionId);
  assert.equal(sess.json.claimId, claimId);

  // агент подключается как host со своим машинным токеном и получает claim
  const host = wsConnect(port);
  const ready = await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: reg.token });
  assert.equal(ready.state, 'pending-consent');
  const claimMsg = await host.wait((m) => m.type === 'claim');
  assert.equal(claimMsg.claimId, claimId);
  assert.equal(claimMsg.reason, 'Плановое обслуживание СКУД', 'ADR 0037 Р5: машина получает причину — для сообщения человеку за компьютером');

  const op = wsConnect(port);
  await wsAuth(op, { type: 'auth', role: 'operator', sessionId, token: operator.token, claimId });
  await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: reg.token, body: { claimId, allow: true } });
  assert.equal((await host.wait((m) => m.type === 'approved')).claimId, claimId);
  assert.equal((await op.wait((m) => m.type === 'approved')).claimId, claimId);

  // второй live-сеанс машины невозможен
  const busy = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: { reason: 'ещё раз' } });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error.code, 'machine_busy');

  // heartbeat агента отмечается; админ видит online
  assert.equal((await api(base, 'POST', '/agent/heartbeat', { token: reg.token })).status, 200);
  const list = await api(base, 'GET', '/machines', { token: admin.token });
  const m = list.json.items.find((x) => x.id === created.machine.id);
  assert.equal(m.online, true);
  assert.equal(m.registered, true);
  assert.equal(m.os, 'linux');
});

// G1 (волна G, 16.10): машинный claim отдаёт пароль сеанса один раз — коллега
// подключается СУЩЕСТВУЮЩИМ join-путём attended (POST /sessions/:id/claim
// {password}); пароль не попадает в аудит (в БД — только хеш).
test('G1: машинный claim отдаёт password; второй оператор подключается по ID+паролю; пароля нет в аудите', async (t) => {
  const { base, port, admin } = await setup(t);
  const op1 = await makeUser(base, admin, 'operator', 'op-g1-first');
  const op2 = await makeUser(base, admin, 'operator', 'op-g1-second');
  const { created, reg } = await onboardAndRegister(base, admin);

  const claimed = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: op1.token, body: { reason: 'Обслуживание кассы' } });
  assert.equal(claimed.status, 201);
  const { sessionId, claimId, password } = claimed.json;
  assert.ok(typeof password === 'string' && password.length >= 8, 'claim-ответ несёт пароль сеанса для передачи коллеге');

  // пароль не утекает в аудит: ни в detail machine.claim, ни куда-либо в журнал
  const audit = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
  const claimEntry = audit.json.items.find((a) => a.action === 'machine.claim' && a.targetId === sessionId);
  assert.ok(claimEntry, 'успешный claim в аудите');
  assert.equal(claimEntry.detail.password, undefined, 'в detail записи machine.claim нет пароля');
  assert.ok(!JSON.stringify(audit.json).includes(password), 'пароля нет нигде в ответе аудита');

  // агент-хост на связи: получит claim, approve, а после join — operator-joined
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: reg.token });
  await host.wait((m) => m.type === 'claim');
  const op1ws = wsConnect(port);
  await wsAuth(op1ws, { type: 'auth', role: 'operator', sessionId, token: op1.token, claimId });
  await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: reg.token, body: { claimId, allow: true } });
  await host.wait((m) => m.type === 'approved');

  // неверный пароль — честный отказ 403 bad_password
  const badJoin = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: op2.token, body: { password: 'не-тот-пароль' } });
  assert.equal(badJoin.status, 403);
  assert.equal(badJoin.json.error.code, 'bad_password');

  // коллега подключается существующим join-путём по паролю из claim-ответа
  const joined = await api(base, 'POST', `/sessions/${sessionId}/claim`, { token: op2.token, body: { password } });
  assert.equal(joined.status, 201);
  assert.equal(joined.json.joined, true, 'это присоединение к живому сеансу, не новый claim');
  assert.equal(joined.json.sessionId, sessionId);
  assert.ok(joined.json.claimId && joined.json.claimId !== claimId, 'у коллеги свой claimId');
  assert.equal(joined.json.machineId, created.machine.id, 'join-ответ знает machineId (офферит оператор)');

  // хост узнаёт о втором операторе с его именем (G2: подпись автора чата);
  // operator-joined приходит и на WS-auth op1, поэтому ждём именно claimId коллеги
  const joinedMsg = await host.wait((m) => m.type === 'operator-joined' && m.claimId === joined.json.claimId);
  assert.equal(joinedMsg.operator.name, op2.user.name);

  // join второго оператора — в аудите; пароль и туда не попал
  const audit2 = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
  const joinEntry = audit2.json.items.find((a) => a.action === 'session.join' && a.targetId === sessionId);
  assert.ok(joinEntry, 'session.join коллеги в аудите');
  assert.equal(joinEntry.actorId, op2.user.id);
  assert.ok(!JSON.stringify(audit2.json).includes(password), 'пароля нет в аудите и после join');
});

test('политика PIN: без PIN не войти, неверный — отказ, верный — впускает; PIN не утекает в аудит', async (t) => {
  const { base, admin } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-pin');
  const { created, reg } = await onboardAndRegister(base, admin);
  void reg;

  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/pin`, { token: admin.token, body: { pin: '12' } })).status, 400, 'слишком короткий PIN');
  // новый PIN — от 6 символов (решение владельца 24.10, ревью 1.13 P2-10)
  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/pin`, { token: admin.token, body: { pin: '12345' } })).status, 400, '5 символов — мало');
  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/pin`, { token: admin.token, body: { pin: '13-57-ПИН' } })).status, 200);

  const need = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: { reason: 'Диагностика' } });
  assert.equal(need.status, 400);
  assert.equal(need.json.error.code, 'pin_required');

  const wrong = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: { reason: 'Диагностика', pin: '0000' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.error.code, 'bad_pin');

  const good = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: { reason: 'Диагностика', pin: '13-57-ПИН' } });
  assert.equal(good.status, 201);

  const audit = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
  const denies = JSON.stringify(audit.json.items.filter((a) => a.action === 'machine.claim.deny'));
  assert.ok(!denies.includes('13-57-ПИН'), 'настоящий PIN не пишется в журнал');
  assert.ok(!denies.includes('0000'), 'подбираемый PIN тоже не пишется');

  // снятие PIN возвращает машину в политику без PIN
  await api(base, 'POST', `/machines/${created.machine.id}/pin`, { token: admin.token, body: {} });
  const list = await api(base, 'GET', '/machines', { token: admin.token });
  assert.equal(list.json.items.find((x) => x.id === created.machine.id).hasPin, false);
});

test('PIN: 10 неверных подряд блокируют PIN до снятия админом; верный PIN обнуляет счётчик (P2-10)', async (t) => {
  // лимит попыток на машину подняли, чтобы дойти до порога блокировки в одном тесте
  const { base, admin } = await setup(t, { limits: { machineClaimId: new RateLimiter(100, 60_000), machineClaim: new RateLimiter(100, 60_000) } });
  const operator = await makeUser(base, admin, 'operator', 'op-lock');
  const { created } = await onboardAndRegister(base, admin);
  const id = created.machine.id;
  const claimUrl = `/machines/${id}/claim`;
  const claim = (pin) => api(base, 'POST', claimUrl, { token: operator.token, body: { reason: 'Подбор', pin } });
  assert.equal((await api(base, 'POST', `/machines/${id}/pin`, { token: admin.token, body: { pin: '482915' } })).status, 200);

  // 9 промахов, затем верный — счётчик «подряд» обнуляется, блокировки нет
  for (let i = 0; i < 9; i++) assert.equal((await claim(`00000${i}`)).json.error.code, 'bad_pin');
  const good = await claim('482915');
  assert.equal(good.status, 201);
  await api(base, 'POST', `/sessions/${good.json.sessionId}/end`, { token: operator.token });

  for (let i = 0; i < 9; i++) assert.equal((await claim(`11111${i}`)).status, 403);
  const tenth = await claim('1111119');
  assert.equal(tenth.status, 423, 'десятый промах подряд — PIN заблокирован');
  assert.equal(tenth.json.error.code, 'pin_locked');
  const right = await claim('482915');
  assert.equal(right.status, 423, 'и верный PIN больше не принимается — подбор остановлен');
  const list = await api(base, 'GET', '/machines', { token: admin.token });
  const m = list.json.items.find((x) => x.id === id);
  assert.equal(m.pinLocked, true);
  assert.equal(m.hasPin, true);

  // снять блокировку может только админ; запись в журнале безопасности
  assert.equal((await api(base, 'POST', `/machines/${id}/pin/unlock`, { token: operator.token })).status, 403);
  const unlock = await api(base, 'POST', `/machines/${id}/pin/unlock`, { token: admin.token });
  assert.equal(unlock.status, 200);
  assert.equal(unlock.json.unlocked, true);
  assert.equal((await api(base, 'POST', `/machines/${id}/pin/unlock`, { token: admin.token })).json.unlocked, false, 'повторно снимать нечего');
  assert.equal((await claim('482915')).status, 201, 'после снятия верный PIN снова впускает');

  const audit = await api(base, 'GET', '/audit?limit=200', { token: admin.token });
  const actions = audit.json.items.map((a) => a.action);
  assert.equal(actions.filter((a) => a === 'machine.pin.locked').length, 1, 'блокировка записана один раз');
  assert.ok(actions.includes('machine.pin.unlock'));
  assert.ok(!JSON.stringify(audit.json).includes('482915'), 'PIN в журнал не попадает');
});

test('PIN: новый PIN снимает блокировку; журнал выключен — блокировка всё равно пишется', async (t) => {
  const { base, admin, inst } = await setup(t, { limits: { machineClaimId: new RateLimiter(100, 60_000), machineClaim: new RateLimiter(100, 60_000) } });
  const operator = await makeUser(base, admin, 'operator', 'op-lock2');
  const { created } = await onboardAndRegister(base, admin);
  const id = created.machine.id;
  assert.equal((await api(base, 'POST', '/settings/retention', { token: admin.token, body: { auditEnabled: false } })).status, 200);
  await api(base, 'POST', `/machines/${id}/pin`, { token: admin.token, body: { pin: '135790' } });
  for (let i = 0; i < 10; i++) await api(base, 'POST', `/machines/${id}/claim`, { token: operator.token, body: { reason: 'x', pin: `24680${i}` } });
  assert.ok(inst.db.prepare("SELECT count(*) c FROM audit WHERE action = 'machine.pin.locked'").get().c === 1, 'событие безопасности');
  assert.equal((await api(base, 'POST', `/machines/${id}/pin`, { token: admin.token, body: { pin: '864200' } })).status, 200);
  const m = (await api(base, 'GET', '/machines', { token: admin.token })).json.items.find((x) => x.id === id);
  assert.equal(m.pinLocked, false, 'новый PIN снимает блокировку');
  assert.equal((await api(base, 'POST', `/machines/${id}/claim`, { token: operator.token, body: { reason: 'x', pin: '864200' } })).status, 201);
});

test('лимиты: подбор PIN и подбор кода регистрации ограничены', async (t) => {
  const { base, admin } = await setup(t, {
    limits: { machineClaimId: new RateLimiter(2, 60_000), agentRegister: new RateLimiter(3, 60_000) },
  });
  const operator = await makeUser(base, admin, 'operator', 'op-limit');
  const { created } = await onboardAndRegister(base, admin);
  await api(base, 'POST', `/machines/${created.machine.id}/pin`, { token: admin.token, body: { pin: '999999' } });

  for (let i = 0; i < 2; i++) {
    const r = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: { reason: 'Подбор', pin: `000${i}` } });
    assert.equal(r.status, 403, `попытка ${i + 1} — честный отказ`);
  }
  const third = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: operator.token, body: { reason: 'Подбор', pin: '0002' } });
  assert.equal(third.status, 429, 'третья неудачная попытка — порог исчерпан');

  for (let i = 0; i < 2; i++) {
    const r = await api(base, 'POST', '/agent/register', { body: { code: `не-код-${i}`, name: 'x', os: '', version: '' } });
    assert.equal(r.status, 400);
  }
  assert.equal((await api(base, 'POST', '/agent/register', { body: { code: 'не-код-3', name: 'x', os: '', version: '' } })).status, 429,
    'после успеха и двух промахов подбор кода заперт');
});

test('revoke завершает живой сеанс машины и гасит токен; delete удаляет', async (t) => {
  const { base, admin } = await setup(t);
  const { created, reg } = await onboardAndRegister(base, admin);
  const claimed = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: admin.token, body: { reason: 'Обслуживание' } });
  const { sessionId } = claimed.json;

  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/revoke`, { token: admin.token })).status, 200);
  const history = await api(base, 'GET', '/history', { token: admin.token });
  const row = history.json.items.find((it) => it.id === sessionId);
  assert.equal(row.endReason, 'machine-revoked', 'живой сеанс завершён отзывом');
  assert.equal(row.machineId, created.machine.id, 'история помечает машину');

  assert.equal((await api(base, 'GET', '/agent/session', { token: reg.token })).status, 401, 'токен отозванной машины мёртв');
  const recl = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: admin.token, body: { reason: 'снова' } });
  assert.equal(recl.status, 409);
  assert.equal(recl.json.error.code, 'machine_revoked');

  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/revoke`, { token: admin.token })).status, 404, 'повторный отзыв — не найдено');
  assert.equal((await api(base, 'DELETE', `/machines/${created.machine.id}`, { token: admin.token })).status, 200);
  assert.equal((await api(base, 'GET', '/machines', { token: admin.token })).json.total, 0);
  assert.equal((await api(base, 'DELETE', `/machines/${created.machine.id}`, { token: admin.token })).status, 404);
});

// F4 (ревью 11.12): удаление машины завершает её живой сеанс (как revoke),
// а не оставляет висеть до истечения лизинга
test('delete машины завершает живой сеанс', async (t) => {
  const { base, admin } = await setup(t);
  const { created } = await onboardAndRegister(base, admin);
  const claimed = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: admin.token, body: { reason: 'Перед удалением' } });
  assert.equal(claimed.status, 201);
  const { sessionId } = claimed.json;

  assert.equal((await api(base, 'DELETE', `/machines/${created.machine.id}`, { token: admin.token })).status, 200);
  const history = await api(base, 'GET', '/history', { token: admin.token });
  const row = history.json.items.find((it) => it.id === sessionId);
  assert.equal(row.endReason, 'machine-revoked', 'живой сеанс завершён удалением машины');
});

// Ревью безопасности 1.13 (24.10): проверка PIN асинхронная (scrypt), и machine_busy /
// отзыв проверялись до неё — два параллельных claim'а оба получали сеанс.
test('claim с PIN: параллельные запросы — один сеанс, второй machine_busy; claim во время отзыва — 409', async (t) => {
  const { base, admin } = await setup(t);
  const { created } = await onboardAndRegister(base, admin);
  const id = created.machine.id;
  assert.equal((await api(base, 'POST', `/machines/${id}/pin`, { token: admin.token, body: { pin: '246813' } })).status, 200);
  const claim = () => api(base, 'POST', `/machines/${id}/claim`, { token: admin.token, body: { reason: 'Параллельно', pin: '246813' } });
  const both = await Promise.all([claim(), claim()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], 'ровно один сеанс на машину');
  assert.equal(both.find((r) => r.status === 409).json.error.code, 'machine_busy');

  const second = await onboardAndRegister(base, admin, { name: 'Касса-2' });
  const id2 = second.created.machine.id;
  assert.equal((await api(base, 'POST', `/machines/${id2}/pin`, { token: admin.token, body: { pin: '975310' } })).status, 200);
  const pending = api(base, 'POST', `/machines/${id2}/claim`, { token: admin.token, body: { reason: 'Во время отзыва', pin: '975310' } });
  assert.equal((await api(base, 'POST', `/machines/${id2}/revoke`, { token: admin.token })).status, 200);
  const late = await pending;
  assert.equal(late.status, 409, 'отозванная машина сеанса не получает');
  assert.equal(late.json.error.code, 'machine_revoked');
  const live = (await api(base, 'GET', '/history', { token: admin.token })).json.items.filter((it) => it.machineId === id2 && !it.endedAt);
  assert.equal(live.length, 0, 'живого сеанса отозванной машины нет');
});

test('инвентарь по API: heartbeat с inventory сохранён и виден в GET /machines и /machines/:id; мусор отброшен; без inventory не падает', async (t) => {
  const { base, admin } = await setup(t);
  const auditor = await makeUser(base, admin, 'auditor', 'aud-inv');
  const { created, reg } = await onboardAndRegister(base, admin);
  const machineUrl = `/machines/${created.machine.id}`;

  // heartbeat без inventory — 200, у машины честно null
  assert.equal((await api(base, 'POST', '/agent/heartbeat', { token: reg.token })).status, 200);
  assert.equal((await api(base, 'GET', machineUrl, { token: admin.token })).json.inventory, null);

  // валидный инвентарь: сохранён и отдаётся и в одиночной машине, и в списке
  const good = { os: 'linux', appVersion: '0.9.0', uptimeSec: 3600, diskFreeGb: 12.5 };
  assert.equal((await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: { inventory: good } })).status, 200);
  assert.deepEqual((await api(base, 'GET', machineUrl, { token: admin.token })).json.inventory, good);
  assert.deepEqual(
    (await api(base, 'GET', '/machines', { token: admin.token })).json.items.find((x) => x.id === created.machine.id).inventory,
    good,
  );

  // мусор (не-объект, не-те типы, переполнение 4 КБ) — heartbeat всё равно 200, прошлый инвентарь жив
  for (const junk of ['строка', { os: 42, uptimeSec: 'много' }, { junk: 'x'.repeat(5000) }]) {
    assert.equal((await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: { inventory: junk } })).status, 200);
  }
  assert.deepEqual((await api(base, 'GET', machineUrl, { token: admin.token })).json.inventory, good);

  // RBAC одиночной машины: аноним 401, аудитор 403, неизвестная 404
  assert.equal((await api(base, 'GET', machineUrl)).status, 401);
  assert.equal((await api(base, 'GET', machineUrl, { token: auditor.token })).status, 403);
  assert.equal((await api(base, 'GET', '/machines/no-such-machine', { token: admin.token })).status, 404);
});

test('отказы машинных маршрутов локализуются по Accept-Language (ru/en)', async (t) => {
  const { base, admin } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-i18n');
  const { created } = await onboardAndRegister(base, admin);
  await api(base, 'POST', `/machines/${created.machine.id}/pin`, { token: admin.token, body: { pin: '777777' } });
  const claimUrl = `/machines/${created.machine.id}/claim`;

  const call = async (p, extra = {}) => {
    const res = await fetch(base + '/api/v1' + p, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operator.token}`,
        ...(extra.language ? { 'Accept-Language': extra.language } : {}),
      },
      body: JSON.stringify(extra.body ?? {}),
    });
    return { status: res.status, json: await res.json() };
  };

  // без заголовка — русский (исторический язык продукта)
  const ru = await call(claimUrl, { body: {} });
  assert.equal(ru.status, 400);
  assert.equal(ru.json.error.code, 'reason_required');
  assert.equal(ru.json.error.message, 'Укажите причину подключения (до 500 символов)');

  // Accept-Language: en — английский текст, без кириллицы
  const en = await call(claimUrl, { body: {}, language: 'en' });
  assert.equal(en.json.error.code, 'reason_required');
  assert.equal(en.json.error.message, 'State the reason for connecting (up to 500 characters)');
  assert.ok(!/[А-Яа-яЁё]/.test(en.json.error.message), 'в английском тексте отказа нет кириллицы');

  const pinNeedEn = await call(claimUrl, { body: { reason: 'Diagnostics' }, language: 'en' });
  assert.equal(pinNeedEn.json.error.code, 'pin_required');
  assert.equal(pinNeedEn.json.error.message, 'This machine requires a PIN');

  const badPinEn = await call(claimUrl, { body: { reason: 'Diagnostics', pin: '0000' }, language: 'en' });
  assert.equal(badPinEn.json.error.code, 'bad_pin');
  assert.equal(badPinEn.json.error.message, 'Incorrect PIN');
  assert.ok(!JSON.stringify(badPinEn.json).includes('0000'), 'значение PIN не подставляется в текст');

  // операционные отказы тоже локализуются
  const missing = await call('/machines/no-such-machine/claim', { body: { reason: 'x' }, language: 'en' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.message, 'Machine not found');

  // верный PIN впускает независимо от языка
  const okEn = await call(claimUrl, { body: { reason: 'Diagnostics', pin: '777777' }, language: 'en' });
  assert.equal(okEn.status, 201);
});

// ---- сообщение на экран машины (R08): POST /machines/:id/toast ----
// Выбранный путь: toast живёт в ПАМЯТИ сервера (TTL 60с), агент забирает его
// следующим машинным heartbeat (поле toast в ответе) и отвечает результатом
// (toastResult в следующем heartbeat). WS-реле не расширяется. Ожидания:
// честные отказы (нет машины/агента/сети), лимит текста 500, RBAC claim-уровня.

test('toast API: RBAC и честные отказы — не-текст, чужая/отозванная/безагентная/офлайн машина', async (t) => {
  const { base, admin } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-toast');
  const auditor = await makeUser(base, admin, 'auditor', 'aud-toast');

  const { created } = await onboardAndRegister(base, admin);

  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/toast`)).status, 401, 'без токена нельзя');
  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: auditor.token, body: { text: 'х' } })).status, 403, 'аудитор — только чтение');
  // оператору можно (как claim): сообщение — операция поддержки, не админская
  const badText = await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: '   ' } });
  assert.equal(badText.status, 400, 'пустой текст отклонён');
  const longText = await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'х'.repeat(501) } });
  assert.equal(longText.status, 400, 'лимит 500 символов честный');
  assert.match(longText.json.error.message, /500/);

  const unknown = await api(base, 'POST', '/machines/no-such/toast', { token: operator.token, body: { text: 'х' } });
  assert.equal(unknown.status, 404);

  const offline = await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'х' } });
  assert.equal(offline.status, 409, 'зарегистрированная, но не отвечающая машина — офлайн');
  assert.equal(offline.json.error.code, 'machine_offline');

  // отозванная машина — свой честный код
  const second = await onboardAndRegister(base, admin, { name: 'Касса-2', groupName: '' });
  await api(base, 'POST', `/machines/${second.created.machine.id}/revoke`, { token: admin.token });
  const revoked = await api(base, 'POST', `/machines/${second.created.machine.id}/toast`, { token: operator.token, body: { text: 'х' } });
  assert.equal(revoked.status, 409);
  assert.equal(revoked.json.error.code, 'machine_revoked');

  // незарегистрированная (код выдан, агент не приходил) — «нет агента»
  const third = await api(base, 'POST', '/machines', { token: admin.token, body: { name: 'Касса-3', group: '' } });
  const noAgent = await api(base, 'POST', `/machines/${third.json.machine.id}/toast`, { token: operator.token, body: { text: 'х' } });
  assert.equal(noAgent.status, 409);
  assert.equal(noAgent.json.error.code, 'not_registered');
});

// Детерминированная синхронизация «toast дошёл до агента»: в проде агент сам
// ходит heartbeat-ом, поэтому и тест опрашивает, пока toast не появится —
// порядок обработки параллельных запросов на медленном CI не влияет.
// null — toast так и не появился за отведённое время (тогда ассерты красные).
async function pickupToast(base, token, { deadlineMs = 3000 } = {}) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const beat = await api(base, 'POST', '/agent/heartbeat', { token, body: {} });
    assert.equal(beat.status, 200);
    if (beat.json.toast) return beat.json.toast;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('toast API: агент забирает toast машинным heartbeat-ом и отвечает результатом — оператор получает статус', async (t) => {
  const { base, admin } = await setup(t, { toastWaitMs: 5000 });
  const operator = await makeUser(base, admin, 'operator', 'op-toast2');
  const { created, reg } = await onboardAndRegister(base, admin);

  // машины «нет в сети» → агент сначала делает heartbeat (touch), затем оператор шлёт toast
  const beat = await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });
  assert.equal(beat.status, 200);
  assert.deepEqual(beat.json, { ok: true }, 'без ожидающего toast ответ прежний');

  // ожидание оператора и выдача toast агенту идут параллельно; порядок обработки
  // запросов не важен — агент опрашивает, пока toast не появится (окно 5000 мс)
  const pending = api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'Перезагрузите кассу' } });

  // агент забирает toast следующим heartbeat-ом
  const pickup = await pickupToast(base, reg.token);
  assert.ok(pickup, 'агент получил toast, пока окно ожидания открыто');
  assert.equal(typeof pickup.id, 'string', 'агент получил id запроса');
  assert.equal(pickup.text, 'Перезагрузите кассу', 'текст дошёл без изменений');

  // повторный heartbeat без результата: toast уже забран, повторно не выдаётся
  const again = await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });
  assert.equal(again.json.toast, undefined, 'ожидающий toast выдаётся один раз');

  // агент отчитывается результатом — запрос оператора завершается честным статусом
  const answer = await api(base, 'POST', '/agent/heartbeat', {
    token: reg.token,
    body: { toastResult: { id: pickup.id, ok: true } },
  });
  assert.equal(answer.status, 200);
  const done = await pending;
  assert.equal(done.status, 200);
  assert.deepEqual(done.json, { ok: true, result: { ok: true } }, 'оператору пришло подтверждение машины');
});

test('toast API: отказ агента доходит с причиной (ok:false, reason)', async (t) => {
  const { base, admin } = await setup(t, { toastWaitMs: 5000 });
  const operator = await makeUser(base, admin, 'operator', 'op-toast3');
  const { created, reg } = await onboardAndRegister(base, admin);
  await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });

  // агент честно не смог показать (например, нет консольного пользователя)
  const pending = api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'х' } });
  const pickup = await pickupToast(base, reg.token);
  assert.ok(pickup, 'агент забрал toast');
  await api(base, 'POST', '/agent/heartbeat', {
    token: reg.token,
    body: { toastResult: { id: pickup.id, ok: false, reason: 'no-console-user' } },
  });
  const done = await pending;
  assert.deepEqual(done.json, { ok: true, result: { ok: false, reason: 'no-console-user' } }, 'отказ агента честен');

  // мусорный toastResult не роняет heartbeat
  const junk = await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: { toastResult: 'мусор' } });
  assert.equal(junk.status, 200);
});

test('toast API: агент молчит — result null ровно за toastWaitMs', async (t) => {
  const { base, admin } = await setup(t, { toastWaitMs: 50 });
  const operator = await makeUser(base, admin, 'operator', 'op-toast3b');
  const { created, reg } = await onboardAndRegister(base, admin);
  await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });

  // агент не отвечает вовсе: единственный путь разрешить ожидание — истечение
  // toastWaitMs; короткое окно делает сценарий детерминированным, никаких
  // гонок «успеть ответить до срока» здесь нет по построению
  const started = Date.now();
  const silent = await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'х' } });
  const waited = Date.now() - started;
  assert.equal(silent.status, 200);
  assert.deepEqual(silent.json, { ok: true, result: null }, 'нет подтверждения — честный null');
  assert.ok(waited >= 40, `ожидание не разрешается мгновением (${waited}мс)`);
  assert.ok(waited < 5000, `ожидание ограничено toastWaitMs (${waited}мс)`);
});

test('toast API: результат по чужому id не разрешает ожидание оператора', async (t) => {
  const { base, admin } = await setup(t, { toastWaitMs: 5000 });
  const operator = await makeUser(base, admin, 'operator', 'op-toast3c');
  const { created, reg } = await onboardAndRegister(base, admin);
  await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });

  const pending = api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'х' } });
  const pickup = await pickupToast(base, reg.token);
  assert.ok(pickup, 'агент забрал toast');
  // результат по чужому/устаревшему id — ожидание продолжается...
  await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: { toastResult: { id: 'чужой', ok: true } } });
  // ...и разрешается только верным id
  await api(base, 'POST', '/agent/heartbeat', {
    token: reg.token,
    body: { toastResult: { id: pickup.id, ok: false, reason: 'позже' } },
  });
  const done = await pending;
  assert.deepEqual(done.json, { ok: true, result: { ok: false, reason: 'позже' } },
    'чужой id не разрешает ожидание, свой — разрешает');
});

test('toast API: TTL просроченного toast — агенту не выдаётся (инъекция nowMs)', async (t) => {
  let clock = 0;
  const { base, admin } = await setup(t, { toastWaitMs: 10, toastTtlMs: 150, nowMs: () => clock });
  const operator = await makeUser(base, admin, 'operator', 'op-toast4');
  const { created, reg } = await onboardAndRegister(base, admin);
  await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });

  // ответ POST приходит только по истечении toastWaitMs — значит, к этому
  // моменту обработчик уже прочитал nowMs() в at; часы двигаем только после
  // await, поэтому «at» и «now» на heartbeat известны точно, без гонок
  clock = 10_000;
  const stale = await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'устарело' } });
  assert.deepEqual(stale.json, { ok: true, result: null });
  clock = 11_000; // at=10_000, окно TTL 150мс давно истекло
  const expired = await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });
  assert.equal(expired.json.toast, undefined, 'просроченный toast не выдаётся (TTL 60с в проде)');
  const after = await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });
  assert.equal(after.json.toast, undefined, 'просроченный toast из очереди удалён');

  // свежий toast в окне TTL выдаётся — инъекция времени работает и в плюс
  clock = 20_000;
  await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'свежий' } });
  clock = 20_100; // 100мс ≤ TTL 150мс
  const fresh = await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });
  assert.equal(fresh.json.toast?.text, 'свежий', 'свежий toast в окне TTL выдаётся');
});

test('toast API: новый toast заменяет ожидающий — уезжает последний, чужие ожидания не разрешаются', async (t) => {
  const { base, admin } = await setup(t, { toastWaitMs: 1000 });
  const operator = await makeUser(base, admin, 'operator', 'op-toast5');
  const { created, reg } = await onboardAndRegister(base, admin);
  await api(base, 'POST', '/agent/heartbeat', { token: reg.token, body: {} });

  // первый toast выдан агенту, но ещё не отвечен
  const first = api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'первый' } });
  const pickup1 = await pickupToast(base, reg.token);
  assert.equal(pickup1?.text, 'первый', 'первый дошёл до агента');

  // новый toast заменяет не отвеченный — агент видит только последний
  const second = api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: admin.token, body: { text: 'второй' } });
  const pickup2 = await pickupToast(base, reg.token);
  assert.equal(pickup2?.text, 'второй', 'уехал последний');

  await api(base, 'POST', '/agent/heartbeat', {
    token: reg.token,
    body: { toastResult: { id: pickup2.id, ok: true } },
  });
  const firstDone = await first;
  const secondDone = await second;
  assert.deepEqual(firstDone.json, { ok: true, result: null }, 'первый оператор — честное «нет подтверждения»');
  assert.deepEqual(secondDone.json, { ok: true, result: { ok: true } }, 'второй получил результат');
});

// ---- Wake-on-LAN (R10): POST /machines/:id/wol ----
// Выбранный путь — тот же одноразовый паттерн в памяти, что у toast, но с
// курьером: цель офлайн, поэтому wake выдаётся ОНЛАЙН-машине-соседу в той же
// подсети /24 (её heartbeat, поле wake), подтверждение — wakeResult'ом.
// Инвертированный онлайн-гейт: online-цель — честный 409 machine_online.

// Фикстура «агент сообщил инвентарь и замолчал»: инвентарь приходит честным
// heartbeat-ом, затем last_seen гасится напрямую в БД — ждать реального окна
// online (60с) тест не может, а инвентарь при этом должен остаться.
function makeTargetOffline(dbPath, machineId) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE machines SET last_seen_at = NULL WHERE id = ?').run(machineId);
  } finally {
    db.close();
  }
}

async function heartbeat(base, token, body) {
  return api(base, 'POST', '/agent/heartbeat', { token, body });
}

// Детерминированная синхронизация «wake дошёл до курьера»: как pickupToast —
// агент в проде сам ходит heartbeat-ом, тест опрашивает, пока wake не появится.
async function pickupWake(base, token, { deadlineMs = 3000 } = {}) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const beat = await heartbeat(base, token, {});
    assert.equal(beat.status, 200);
    if (beat.json.wake) return beat.json.wake;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Курс «цель офлайн с MAC + курьер онлайн в той же подсети» для успешных сценариев
async function wolFixture(base, adminToken, dbPath, { targetIps = ['192.168.1.10'], courierIps = ['192.168.1.50'] } = {}) {
  const admin = { token: adminToken }; // onboardAndRegister использует только .token
  const target = await onboardAndRegister(base, admin, { name: 'цель-wol', groupName: '' });
  const courier = await onboardAndRegister(base, admin, { name: 'курьер-wol', groupName: '' });
  await heartbeat(base, courier.reg.token, { inventory: { localIps: courierIps } });
  await heartbeat(base, target.reg.token, { inventory: { macs: ['AA:BB:CC:DD:EE:FF'], localIps: targetIps } });
  makeTargetOffline(dbPath, target.created.machine.id);
  return { target: target.created.machine.id, courier: courier.created.machine.id, courierToken: courier.reg.token };
}

test('sanitizeInventory по API: macs/localIps доезжают heartbeat-ом и видны в GET /machines/:id', async (t) => {
  const { base, admin } = await setup(t);
  const { created, reg } = await onboardAndRegister(base, admin);
  const inv = { os: 'linux', macs: ['AA:BB:CC:DD:EE:FF'], localIps: ['192.168.1.10'] };
  assert.equal((await heartbeat(base, reg.token, { inventory: inv })).status, 200);
  assert.deepEqual(
    (await api(base, 'GET', `/machines/${created.machine.id}`, { token: admin.token })).json.inventory,
    inv,
    'массивы инвентаря сохранены без изменений',
  );
});

test('wol API: RBAC и лимитер после auth — аноним/аудитор не сжигают слоты оператора', async (t) => {
  const { base, admin } = await setup(t, { limits: { wol: new RateLimiter(1, 60_000) } });
  const operator = await makeUser(base, admin, 'operator', 'op-wol');
  const auditor = await makeUser(base, admin, 'auditor', 'aud-wol');
  const { created } = await onboardAndRegister(base, admin);

  // лимитер ПОСЛЕ auth (P1-1, как claim): если бы он стоял до, 401 и 403
  // выжгли бы единственный слот окна, и первый операторский запрос получил бы 429
  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/wol`)).status, 401, 'аноним');
  assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/wol`, { token: auditor.token })).status, 403, 'аудитор');
  const first = await api(base, 'POST', '/machines/no-such/wol', { token: operator.token });
  assert.equal(first.status, 404, 'первая попытка оператора проходит лимитер');
  const second = await api(base, 'POST', `/machines/${created.machine.id}/wol`, { token: operator.token });
  assert.equal(second.status, 429, 'вторая в том же окне — порог исчерпан');
});

test('wol API: честные отказы — не зарегистрирована / online-цель / офлайн без MAC / нет соседа', async (t) => {
  const { base, admin, dbPath } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-wol2');
  const { created, reg } = await onboardAndRegister(base, admin);

  // код выдан, агент не приходил — «нет агента»
  const fresh = await api(base, 'POST', '/machines', { token: admin.token, body: { name: 'свежая', group: '' } });
  const noAgent = await api(base, 'POST', `/machines/${fresh.json.machine.id}/wol`, { token: operator.token });
  assert.equal(noAgent.status, 409);
  assert.equal(noAgent.json.error.code, 'not_registered');

  // онлайн-машина будить не нуждается — инвертированный гейт
  await heartbeat(base, reg.token, {});
  const online = await api(base, 'POST', `/machines/${created.machine.id}/wol`, { token: operator.token });
  assert.equal(online.status, 409);
  assert.equal(online.json.error.code, 'machine_online');

  // инвентарь есть, MAC-ов нет (и цель офлайн)
  await heartbeat(base, reg.token, { inventory: { os: 'linux', localIps: ['192.168.1.10'] } });
  makeTargetOffline(dbPath, created.machine.id);
  const noMac = await api(base, 'POST', `/machines/${created.machine.id}/wol`, { token: operator.token });
  assert.equal(noMac.status, 409);
  assert.equal(noMac.json.error.code, 'wol_no_mac');

  // MAC есть, но ни одной онлайн-машины вообще
  await heartbeat(base, reg.token, { inventory: { macs: ['AA:BB:CC:DD:EE:FF'], localIps: ['192.168.1.10'] } });
  makeTargetOffline(dbPath, created.machine.id);
  const alone = await api(base, 'POST', `/machines/${created.machine.id}/wol`, { token: operator.token });
  assert.equal(alone.status, 409);
  assert.equal(alone.json.error.code, 'wol_no_neighbor');

  // сосед есть и онлайн, но в ДРУГОЙ подсети — сервер сам в чужой L2 не шлёт
  const stranger = await onboardAndRegister(base, admin, { name: 'чужая-сеть', groupName: '' });
  await heartbeat(base, stranger.reg.token, { inventory: { localIps: ['10.0.0.5'] } });
  const noNeighbor = await api(base, 'POST', `/machines/${created.machine.id}/wol`, { token: operator.token });
  assert.equal(noNeighbor.status, 409);
  assert.equal(noNeighbor.json.error.code, 'wol_no_neighbor');
});

test('wol API: успех — курьер забирает wake heartbeat-ом и подтверждает, оператор получает delivered', async (t) => {
  const { base, admin, dbPath } = await setup(t, { toastWaitMs: 5000 });
  const operator = await makeUser(base, admin, 'operator', 'op-wol3');
  const { target, courierToken } = await wolFixture(base, admin.token, dbPath);

  const pending = api(base, 'POST', `/machines/${target}/wol`, { token: operator.token });

  // курьер (онлайн-сосед) забирает wake своим машинным heartbeat-ом
  const pickup = await pickupWake(base, courierToken);
  assert.ok(pickup, 'курьер получил wake, пока окно ожидания открыто');
  assert.equal(typeof pickup.id, 'string');
  assert.equal(pickup.targetMachineId, target, 'в wake видна цель');
  assert.deepEqual(pickup.macs, ['AA:BB:CC:DD:EE:FF'], 'MAC цели доезжают без изменений');

  // повторный heartbeat без результата: wake уже забран, повторно не выдаётся
  const again = await heartbeat(base, courierToken, {});
  assert.equal(again.json.wake, undefined, 'wake выдаётся один раз');

  // курьер подтверждает отправку — запрос оператора разрешается
  const answer = await heartbeat(base, courierToken, { wakeResult: { id: pickup.id, ok: true } });
  assert.equal(answer.status, 200);
  const done = await pending;
  assert.equal(done.status, 200);
  assert.deepEqual(done.json, { delivered: true });

  // аудит операции
  const audit = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
  const entry = audit.json.items.find((a) => a.action === 'machine.wol' && a.targetId === target);
  assert.ok(entry, 'machine.wol в аудите');
  assert.deepEqual(entry.detail.macs, ['AA:BB:CC:DD:EE:FF']);
});

test('wol API: курьер не смог отправить — честный delivered:false с его причиной', async (t) => {
  const { base, admin, dbPath } = await setup(t, { toastWaitMs: 5000 });
  const operator = await makeUser(base, admin, 'operator', 'op-wol4');
  const { target, courierToken } = await wolFixture(base, admin.token, dbPath);

  const pending = api(base, 'POST', `/machines/${target}/wol`, { token: operator.token });
  const pickup = await pickupWake(base, courierToken);
  assert.ok(pickup, 'курьер забрал wake');
  await heartbeat(base, courierToken, { wakeResult: { id: pickup.id, ok: false, reason: 'send_failed' } });
  const done = await pending;
  assert.equal(done.status, 200);
  assert.deepEqual(done.json, { delivered: false, reason: 'send_failed' }, 'отказ курьера доносится честно');

  // мусорный wakeResult не роняет heartbeat и не разрешает ожидание по чужому id
  const junk = await heartbeat(base, courierToken, { wakeResult: 'мусор' });
  assert.equal(junk.status, 200);
});

test('wol API: курьер молчит — 504 {delivered:false, reason:no_confirm} за toastWaitMs', async (t) => {
  const { base, admin, dbPath } = await setup(t, { toastWaitMs: 50 });
  const operator = await makeUser(base, admin, 'operator', 'op-wol5');
  const { target, courierToken } = await wolFixture(base, admin.token, dbPath);
  void courierToken;

  const started = Date.now();
  const silent = await api(base, 'POST', `/machines/${target}/wol`, { token: operator.token });
  const waited = Date.now() - started;
  assert.equal(silent.status, 504);
  assert.deepEqual(silent.json, { delivered: false, reason: 'no_confirm' }, 'нет подтверждения — честное 504');
  assert.ok(waited >= 40, `ожидание не разрешается мгновением (${waited}мс)`);
  assert.ok(waited < 5000, `ожидание ограничено toastWaitMs (${waited}мс)`);
});

test('wol API: лимитер — исчерпанные попытки оператора бьются 429 (порог 1 для детерминизма)', async (t) => {
  const { base, admin, dbPath } = await setup(t, { limits: { wol: new RateLimiter(1, 60_000) }, toastWaitMs: 50 });
  const operator = await makeUser(base, admin, 'operator', 'op-wol6');
  const { target } = await wolFixture(base, admin.token, dbPath);

  // первая проходит лимитер и честно падает в 504 (курьер молчит — окно 50мс)
  const first = await api(base, 'POST', `/machines/${target}/wol`, { token: operator.token });
  assert.equal(first.status, 504, `первая попытка прошла лимитер (${first.status})`);
  const second = await api(base, 'POST', `/machines/${target}/wol`, { token: operator.token });
  assert.equal(second.status, 429, 'вторая в том же окне — порог исчерпан');
});

// ---- W1 (0.6.8): «недавние сверху» + избранные per-оператора ----

test('миграция v9: last_claim_at/last_claim_by у машин, таблица machine_favorites', () => {
  const db = openDb(':memory:');
  const cols = db.prepare("PRAGMA table_info(machines)").all().map((c) => c.name);
  assert.ok(cols.includes('last_claim_at'), 'колонка last_claim_at добавлена');
  assert.ok(cols.includes('last_claim_by'), 'колонка last_claim_by добавлена');
  const favs = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='machine_favorites'").get();
  assert.ok(favs, 'таблица machine_favorites создана');
  db.close();
});

test('store: markClaimed ставит водяной знак, favorite тумблерится и изолирован по оператору', () => {
  const db = openDb(':memory:');
  const store = createMachinesStore(db);
  const { machine } = store.createOnboarding({ name: 'Касса-9' });
  assert.equal(machine.lastClaimAt, null);
  store.markClaimed(machine.id, 'op-1');
  const after = store.get(machine.id);
  assert.ok(after.last_claim_at, 'watermark записан');
  assert.equal(after.last_claim_by, 'op-1');
  assert.equal(store.out(after).lastClaimAt, after.last_claim_at);
  // избранное — per-оператор: op-1 добавил, op-2 не видит
  store.favorite('op-1', machine.id, true);
  assert.ok(store.favoritesOf('op-1').has(machine.id));
  assert.ok(!store.favoritesOf('op-2').has(machine.id));
  store.favorite('op-1', machine.id, false);
  assert.ok(!store.favoritesOf('op-1').has(machine.id));
  // повторный remove и повторный add не падают (INSERT OR IGNORE / DELETE)
  store.favorite('op-1', machine.id, false);
  store.favorite('op-1', machine.id, true);
  store.favorite('op-1', machine.id, true);
  assert.ok(store.favoritesOf('op-1').has(machine.id));
  db.close();
});

test('machines API: favorite POST/DELETE за RBAC; claim ставит lastClaimAt; sort=recent — избранные и недавние сверху', async (t) => {
  const { base, admin } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-w1');
  const auditor = await makeUser(base, admin, 'auditor', 'aud-w1');
  const a = await onboardAndRegister(base, admin, { name: 'Машина-А' });
  const b = await onboardAndRegister(base, admin, { name: 'Машина-Б' });

  // избранные: оператор может, аудитор — нет (403), аноним — нет (401)
  const favA = await api(base, 'POST', `/machines/${a.created.machine.id}/favorite`, { token: operator.token });
  assert.equal(favA.status, 200);
  assert.equal(favA.json.favorite, true);
  const favAnon = await api(base, 'POST', `/machines/${a.created.machine.id}/favorite`, { body: {} });
  assert.equal(favAnon.status, 401);
  const favAud = await api(base, 'POST', `/machines/${a.created.machine.id}/favorite`, { token: auditor.token });
  assert.equal(favAud.status, 403);

  // claim машины Б оператором (причина обязательна) — это и есть markClaimed
  const claim = await api(base, 'POST', `/machines/${b.created.machine.id}/claim`, {
    token: operator.token, body: { reason: 'W1: приёмка сортировки' },
  });
  assert.equal(claim.status, 201);

  // sort=recent: Б (свежий claim, не-избранная) после А? нет — А избранная, значит первой
  const list = await api(base, 'GET', '/machines?sort=recent&limit=10', { token: operator.token });
  assert.equal(list.status, 200);
  const items = list.json.items;
  assert.equal(items[0].id, a.created.machine.id, 'избранная машина первая');
  assert.equal(items[0].favorite, true);
  assert.equal(items[1].id, b.created.machine.id, 'недавно подключённая — вторая');
  assert.ok(items[1].lastClaimAt, 'у Б заполнен lastClaimAt');
  assert.equal(items[1].favorite, false);

  // снятие звезды DELETE — флаг уходит
  const unfav = await api(base, 'DELETE', `/machines/${a.created.machine.id}/favorite`, { token: operator.token });
  assert.equal(unfav.status, 200);
  assert.equal(unfav.json.favorite, false);
  const list2 = await api(base, 'GET', '/machines?sort=recent&limit=10', { token: operator.token });
  assert.equal(list2.json.items[0].id, b.created.machine.id, 'без звезды первой становится недавно подключённая');
  assert.equal(list2.json.items[0].favorite, false);
});

// F3 (ревью 11.12): «недавние сверху» по всей таблице, а не по текущей странице
test('machines: sort=recent ставит недавно клеймленную машину выше страницы created_at', async (t) => {
  const { base, admin, inst } = await setup(t);
  const ids = [];
  const baseTs = Date.now();
  for (const [idx, name] of ['А-первая', 'Б-вторая', 'В-третья'].entries()) {
    const { created } = await onboardAndRegister(base, admin, { name });
    ids.push(created.machine.id);
    // Явно разносим created_at: на Windows разрешение Date.now() ~15 мс, одинаковые метки сортируются по UUID.
    inst.db.prepare('UPDATE machines SET created_at = ? WHERE id = ?')
      .run(new Date(baseTs - (30 - idx * 10) * 1000).toISOString(), created.machine.id);
  }
  // клеймим только последнюю по created_at (В): при limit=2 она не входит
  // в первую страницу списка created_at, который раньше и сортировался
  const claim = await api(base, 'POST', `/machines/${ids[2]}/claim`, { token: admin.token, body: { reason: 'Проверка F3' } });
  assert.equal(claim.status, 201);
  const recent = await api(base, 'GET', '/machines?sort=recent&limit=2', { token: admin.token });
  assert.equal(recent.status, 200);
  assert.equal(recent.json.items[0].id, ids[2], 'недавно клеймленная — первая, хотя она вне страницы created_at');
  assert.equal(recent.json.items[1].id, ids[0], 'далее порядок регистрации');
  const page2 = await api(base, 'GET', '/machines?sort=recent&limit=2&offset=2', { token: admin.token });
  assert.deepEqual(page2.json.items.map((m) => m.id), [ids[1]], 'вторая страница recent — остаток по created_at');
  // без sort — прежний порядок по created_at
  const plain = await api(base, 'GET', '/machines?limit=2', { token: admin.token });
  assert.deepEqual(plain.json.items.map((m) => m.id), [ids[0], ids[1]]);
});

// Ревью 10.10: лимит toast списывался ДО проверки аутентификации — аноним
// выжигал IP-бакет (10/мин), общий с операторами за тем же egress. Как у
// claim/wol: лимит только после auth+RBAC.
test('toast API: анонимные запросы не выедают IP-бакет оператора', async (t) => {
  const { base, admin } = await setup(t);
  const operator = await makeUser(base, admin, 'operator', 'op-toast3');
  const { created } = await onboardAndRegister(base, admin);
  for (let i = 0; i < 10; i++) {
    assert.equal((await api(base, 'POST', `/machines/${created.machine.id}/toast`)).status, 401);
  }
  const op = await api(base, 'POST', `/machines/${created.machine.id}/toast`, { token: operator.token, body: { text: 'х' } });
  assert.notEqual(op.status, 429, 'бакет не тронут анонимными запросами');
  assert.equal(op.status, 409, 'оператор дошёл до машинной логики (машина офлайн)');
});

// P2-8 (ревью 22.10): защищённый рабочий стол машины в журнале — переход
// входа и выхода, первый ввод за период (не каждый), ввод между двумя
// heartbeat'ами без перехода; события security.* пишутся и при выключенном журнале.
test('heartbeat машины: экран входа/UAC и ввод на него — в журнале переходами', async (t) => {
  const { base, port, admin } = await setup(t);
  const { created, reg } = await onboardAndRegister(base, admin);
  const claimed = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: admin.token, body: { reason: 'Экран входа' } });
  const { sessionId, claimId } = claimed.json;
  // рутинный журнал выключен — события безопасности всё равно пишутся (ADR 0034)
  assert.equal((await api(base, 'POST', '/settings/retention', { token: admin.token, body: { auditEnabled: false, auditDays: 0, historyDays: 90 } })).status, 200);
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: reg.token });
  await host.wait((m) => m.type === 'claim');
  await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: reg.token, body: { claimId, allow: true } });
  await host.wait((m) => m.type === 'approved');
  // ответ сервера на каждый heartbeat — по одному; ждём N-й, а не первый из буфера
  let beats = 0;
  const replies = () => host.log.filter((m) => m?.type === 'heartbeat').length;
  const beat = async (extra) => {
    beats += 1;
    const want = beats;
    host.send(JSON.stringify({ type: 'heartbeat', ...extra }));
    if (replies() < want) await host.wait(() => replies() >= want);
  };
  await beat({ secureDesktop: false, secureInputs: 0 });
  await beat({ secureDesktop: true, secureInputs: 0 }); // экран блокировки
  await beat({ secureDesktop: true, secureInputs: 3 }); // ввод пароля
  await beat({ secureDesktop: true, secureInputs: 5 }); // ещё ввод — без новой записи
  await beat({ secureDesktop: false, secureInputs: 6 }); // вошли
  await beat({ secureDesktop: false, secureInputs: 8 }); // короткое окно UAC между heartbeat'ами
  await beat({ secureDesktop: 'да', secureInputs: -1 }); // мусор не меняет состояние
  const audit = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
  const sec = audit.json.items.filter((a) => a.action.startsWith('security.') && a.targetId === sessionId).reverse();
  assert.deepEqual(sec.map((a) => a.action), ['security.desktop.enter', 'security.input', 'security.desktop.leave', 'security.input']);
  assert.equal(sec[1].detail.inputs, 3);
  assert.equal(sec[2].detail.inputs, 6, 'выход: весь ввод за период');
  assert.equal(sec[3].detail.inputs, 2);
  for (const a of sec) {
    assert.equal(a.actorId, created.machine.id);
    assert.equal(a.detail.unattended, true);
  }
});

// Ревью 16.11: счётчик secureInputs у агента накопительный за весь процесс
// (client/lib/agent.mjs), а rt сервера пересоздаётся на каждый сеанс. Без
// базовой линии первый heartbeat нового сеанса видел count > prev(=0) и писал
// security.input со всей дельтой старых сеансов — фантомное событие о вводе,
// которого в этом сеансе не было.
test('heartbeat машины: второй сеанс подряд без ввода — базовая линия, фантомного security.input нет', async (t) => {
  const { base, port, admin } = await setup(t);
  const { created, reg } = await onboardAndRegister(base, admin);
  const mkBeat = (host) => {
    let beats = 0;
    const replies = () => host.log.filter((m) => m?.type === 'heartbeat').length;
    return async (extra) => {
      beats += 1;
      const want = beats;
      host.send(JSON.stringify({ type: 'heartbeat', ...extra }));
      if (replies() < want) await host.wait(() => replies() >= want);
    };
  };
  const openSession = async (reason) => {
    const claimed = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: admin.token, body: { reason } });
    const { sessionId, claimId } = claimed.json;
    const host = wsConnect(port);
    await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: reg.token });
    await host.wait((m) => m.type === 'claim');
    await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: reg.token, body: { claimId, allow: true } });
    await host.wait((m) => m.type === 'approved');
    return { sessionId, beat: mkBeat(host) };
  };
  const secFor = async (sessionId) => {
    const audit = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
    return audit.json.items.filter((a) => a.action.startsWith('security.') && a.targetId === sessionId).reverse();
  };

  // сеанс 1: реальный ввод на экране входа — счётчик агента накопился до 5
  const s1 = await openSession('Сеанс 1: ввод на экране входа');
  await s1.beat({ secureDesktop: true, secureInputs: 0 });
  await s1.beat({ secureDesktop: true, secureInputs: 4 });
  await s1.beat({ secureDesktop: false, secureInputs: 5 });
  assert.deepEqual((await secFor(s1.sessionId)).map((a) => a.action),
    ['security.desktop.enter', 'security.input', 'security.desktop.leave']);
  assert.equal((await api(base, 'POST', `/sessions/${s1.sessionId}/end`, { token: admin.token })).status, 200);

  // сеанс 2: ввода на защищённом столе не было, но первый heartbeat несёт
  // накопленную величину 5 — сервер фиксирует базовую линию БЕЗ записи
  const s2 = await openSession('Сеанс 2: без ввода');
  await s2.beat({ secureDesktop: false, secureInputs: 5 });
  await s2.beat({ secureDesktop: false, secureInputs: 5 });
  assert.deepEqual((await secFor(s2.sessionId)).map((a) => a.action), [],
    'в новом сеансе без ввода нет ни одной записи security.input');

  // ввод в новом сеансе считается от базовой линии, а не от нуля
  await s2.beat({ secureDesktop: true, secureInputs: 5 });
  await s2.beat({ secureDesktop: true, secureInputs: 6 });
  await s2.beat({ secureDesktop: false, secureInputs: 7 });
  const sec2 = await secFor(s2.sessionId);
  assert.deepEqual(sec2.map((a) => a.action),
    ['security.desktop.enter', 'security.input', 'security.desktop.leave']);
  assert.equal(sec2[1].detail.inputs, 1, 'дельта от базовой линии');
  assert.equal(sec2[2].detail.inputs, 2, 'выход: ввод за период нового сеанса');
});

// F1 (ревью 11.12): счётчик агента накопительный за весь процесс; в живом
// сеансе (грейс-переподключение) процесс агента мог перезапуститься — счётчик
// пошёл назад. Math.max оставлял prev застрявшим на старом максимуме: ввод в
// ВСЕХ следующих периодах не превышал prev и в журнал не попадал вовсе.
// Теперь счётчик перебазируется (падение само по себе не пишется).
test('heartbeat машины: счётчик пошёл назад (рестарт агента) — перебазировка, ввод в новых периодах считается', async (t) => {
  const { base, port, admin } = await setup(t);
  const { created, reg } = await onboardAndRegister(base, admin);
  const claimed = await api(base, 'POST', `/machines/${created.machine.id}/claim`, { token: admin.token, body: { reason: 'Рестарт агента' } });
  const { sessionId, claimId } = claimed.json;
  const host = wsConnect(port);
  await wsAuth(host, { type: 'auth', role: 'host', sessionId, token: reg.token });
  await host.wait((m) => m.type === 'claim');
  await api(base, 'POST', `/sessions/${sessionId}/decision`, { token: reg.token, body: { claimId, allow: true } });
  await host.wait((m) => m.type === 'approved');
  let beats = 0;
  const replies = () => host.log.filter((m) => m?.type === 'heartbeat').length;
  const beat = async (extra) => {
    beats += 1;
    const want = beats;
    host.send(JSON.stringify({ type: 'heartbeat', ...extra }));
    if (replies() < want) await host.wait(() => replies() >= want);
  };
  const sec = async () => {
    const audit = await api(base, 'GET', '/audit?limit=100', { token: admin.token });
    return audit.json.items.filter((a) => a.action.startsWith('security.') && a.targetId === sessionId).reverse();
  };

  await beat({ secureDesktop: true, secureInputs: 0 }); // базовая линия + вход
  await beat({ secureDesktop: true, secureInputs: 4 }); // ввод 4
  await beat({ secureDesktop: false, secureInputs: 5 }); // выход: за период 5
  await beat({ secureDesktop: true, secureInputs: 1 }); // рестарт агента: счётчик назад + новый вход
  await beat({ secureDesktop: true, secureInputs: 3 }); // ввод 2 в новом периоде
  const rows = await sec();
  assert.deepEqual(rows.map((a) => a.action),
    ['security.desktop.enter', 'security.input', 'security.desktop.leave', 'security.desktop.enter', 'security.input'],
    'падение счётчика не пишется, ввод в новом периоде после рестарта считается');
  assert.equal(rows[4].detail.inputs, 2, 'дельта от базовой линии после рестарта');
});
