import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseGuestDeepLink, buildGuestDeepLink } from '../lib/invite-link.mjs';
import { parseConnectInput } from '../lib/connect-input.mjs';
import { buildTrayState } from '../lib/tray-state.mjs';
import { api, adminLogin, startServer, tmpDb } from '../../server/test/util.mjs';

const VALID_INVITE = `123456789.${'A'.repeat(43)}`;

test('Волна 1: parseGuestDeepLink & buildGuestDeepLink + parseConnectInput распознают enotdesk://guest', () => {
  const link = buildGuestDeepLink('https://support.ruenot.site', VALID_INVITE);
  assert.equal(link, `enotdesk://guest?server=https%3A%2F%2Fsupport.ruenot.site&invite=${encodeURIComponent(VALID_INVITE)}`);

  const parsed = parseGuestDeepLink(link);
  assert.deepEqual(parsed, { server: 'https://support.ruenot.site', invite: VALID_INVITE });

  // Невалидные ссылки (чужой хост, userinfo, кривой invite, не http/https) → null
  assert.equal(parseGuestDeepLink('enotdesk://join?server=https://a.example&t=1234567890123456'), null);
  assert.equal(parseGuestDeepLink(`enotdesk://guest?server=javascript:alert(1)&invite=${VALID_INVITE}`), null);
  assert.equal(parseGuestDeepLink(`enotdesk://guest?server=https://user:pass@a.example&invite=${VALID_INVITE}`), null);
  assert.equal(parseGuestDeepLink('enotdesk://guest?server=https://a.example&invite=short'), null);
  assert.equal(buildGuestDeepLink('ftp://bad.example', VALID_INVITE), null);

  // parseConnectInput принимает enotdesk://guest и привязывает к серверу
  const ci = parseConnectInput(link, 'https://support.ruenot.site');
  assert.equal(ci.kind, 'guest-link');
  assert.equal(ci.invite, VALID_INVITE);
  assert.equal(ci.target.kind, 'app');
});

test('Волна 1: buildTrayState формирует честный живой статус и пункты меню в RU и EN', () => {
  const ready = buildTrayState({ hostState: 'waiting', hostId: '123456789', acceptEnabled: true, locale: 'ru' });
  assert.match(ready.tooltip, /123 456 789/);
  assert.equal(ready.items.find((i) => i.id === 'copy-id').enabled, true);
  assert.equal(ready.items.find((i) => i.id === 'toggle-accept').enabled, true);
  assert.equal(ready.items.find((i) => i.id === 'restart').enabled, true);

  const active = buildTrayState({ hostState: 'connected', hostId: '123456789', acceptEnabled: true, locale: 'en' });
  assert.match(active.statusLabel, /active/i);
  assert.equal(active.items.find((i) => i.id === 'toggle-accept').enabled, false);
  assert.equal(active.items.find((i) => i.id === 'restart').enabled, false);

  const paused = buildTrayState({ hostState: 'idle', hostId: '', acceptEnabled: false, locale: 'en' });
  assert.equal(paused.items.find((i) => i.id === 'copy-id').enabled, false);
  assert.match(paused.items.find((i) => i.id === 'toggle-accept').label, /Resume/i);
});

test('Волна 1: reasonOptional на личной машине позволяет 1-клик claim без причины, корпоративная машина требует reason', async (t) => {
  const dbPath = tmpDb(t);
  const { base } = await startServer(t, { dbPath });
  const admin = await adminLogin(dbPath, base);

  // 1) Личная машина с reasonOptional: true
  const home = await api(base, 'POST', '/machines', {
    token: admin.token,
    body: { name: 'Home-PC', reasonOptional: true },
  });
  assert.equal(home.status, 201);
  assert.equal(home.json.machine.reasonOptional, true);
  const regHome = await api(base, 'POST', '/agent/register', {
    body: { code: home.json.code, name: 'Home-PC', os: 'win32', version: '1.2.0' },
  });
  assert.equal(regHome.status, 201);
  const claimHome = await api(base, 'POST', `/machines/${home.json.machine.id}/claim`, {
    token: admin.token,
    body: {},
  });
  assert.equal(claimHome.status, 201, 'личная машина с reasonOptional: true позволяет 1-клик claim без reason');

  // 2) Обычная корпоративная машина (по умолчанию reasonOptional: false) требует reason
  const corp = await api(base, 'POST', '/machines', {
    token: admin.token,
    body: { name: 'Corp-PC' },
  });
  assert.equal(corp.status, 201);
  assert.equal(corp.json.machine.reasonOptional, false);
  const regCorp = await api(base, 'POST', '/agent/register', {
    body: { code: corp.json.code, name: 'Corp-PC', os: 'win32', version: '1.2.0' },
  });
  assert.equal(regCorp.status, 201);
  const claimCorpNoReason = await api(base, 'POST', `/machines/${corp.json.machine.id}/claim`, {
    token: admin.token,
    body: {},
  });
  assert.equal(claimCorpNoReason.status, 400);
  assert.equal(claimCorpNoReason.json.error.code, 'reason_required');
});

test('Волна 1: контракты web/operator.html, main.mjs и preload.cjs (enotdesk://guest, трей, 1-клик домашний агент)', () => {
  const opHtml = fs.readFileSync(new URL('../../web/operator.html', import.meta.url), 'utf8');
  const mainJs = fs.readFileSync(new URL('../main.mjs', import.meta.url), 'utf8');
  const preloadJs = fs.readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8');

  assert.match(opHtml, /id="btn-open-guest-app"/);
  assert.match(opHtml, /id="link-guest-downloads"/);
  assert.match(mainJs, /function applyGuestDeepLink\(/);
  assert.match(mainJs, /ipcMain\.handle\('enot:setupHomeAgent'/);
  assert.match(mainJs, /ipcMain\.handle\('enot:hostUiState'/);
  assert.match(mainJs, /function initTray\(\)/);
  assert.match(preloadJs, /onGuestLink:/);
  assert.match(preloadJs, /onTrayAction:/);
  assert.match(preloadJs, /setupHomeAgent:/);
  assert.match(preloadJs, /reportHostUiState:/);
});
