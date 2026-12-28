import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// 0E-11 + 0B-7 UI: полная очистка DOM и кэшей при выходе оператора + код 2FA при отключении.

const webDir = path.join(import.meta.dirname, '..', '..', 'web');
const operatorJs = readFileSync(path.join(webDir, 'operator.mjs'), 'utf8').replace(/\r\n/g, '\n');
const operatorHtml = readFileSync(path.join(webDir, 'operator.html'), 'utf8').replace(/\r\n/g, '\n');

function makeFakeDom() {
  const els = new Map();
  const mk = (id) => {
    const classes = new Set();
    const handlers = {};
    return {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      checked: false,
      disabled: false,
      children: [],
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      appendChild(n) { this.children.push(n); return n; },
      append(...ns) { this.children.push(...ns); },
      focus() {},
      addEventListener(type, fn) { (handlers[type] ??= []).push(fn); },
      dispatch(type) { return Promise.all((handlers[type] ?? []).map((fn) => fn({ target: this, preventDefault() {} }))); },
    };
  };
  const get = (id) => {
    if (!els.has(id)) els.set(id, mk(id));
    return els.get(id);
  };
  return { els, get };
}

test('0E-11 + 0B-7: resetTeam / account.reset / records.reset очищают DOM, account шлёт code при отключении 2FA', async () => {
  const dom = makeFakeDom();
  globalThis.document = {
    getElementById: (id) => dom.get(id),
    createElement: (tag) => ({ tag, className: '', textContent: '', dataset: {}, append() {}, appendChild() {}, addEventListener() {} }),
  };

  const { resetTeam, renderTeam } = await import('../../web/team.js');
  const { bindAccount } = await import('../../web/account.js');
  const { bindRecords } = await import('../../web/records.js');

  const calls = [];
  const api = async (method, p, body) => {
    calls.push({ method, p, body });
    if (p.startsWith('/members')) return { status: 200, body: { items: [{ id: 'm1', name: 'Alice', login: 'alice', role: 'admin', active: true }] } };
    if (p.startsWith('/invites')) return { status: 200, body: { items: [], total: 0 } };
    if (p === '/settings/security') return { status: 200, body: { adminTotpRequired: false, guestHelp: true } };
    if (p === '/auth/totp/disable') return { status: 200, body: { ok: true } };
    return { status: 200, body: { items: [], total: 0 } };
  };
  const t = (k) => k;

  // Populate Team, Account, Records as User A
  await renderTeam({ api, t, force: true });
  dom.get('team-invite-link').textContent = 'https://srv/invite#secret-token';
  dom.get('team-invite-link').classList.remove('hidden');
  assert.ok(dom.get('team-members').innerHTML.includes('Alice'));

  const acct = bindAccount({ api, t, showOnly: () => {}, $: (id) => dom.get(id), onBack: () => {} });
  acct.setUser({ totpEnabled: true });
  dom.get('totp-secret').value = 'JBSWY3DPEHPK3PXP';
  dom.get('totp-uri').value = 'otpauth://totp/EnotDesk:a';
  dom.get('totp-backup-codes').textContent = '1111-2222 · 3333-4444';
  dom.get('totp-disable-password').value = 'my-pass';
  dom.get('totp-disable-code').value = ' 123456 ';
  await dom.get('form-totp-disable').dispatch('submit');
  const disableCall = calls.find((c) => c.p === '/auth/totp/disable');
  assert.deepEqual(disableCall.body, { password: 'my-pass', code: '123456' }, '0B-7: disable sends TOTP code');

  dom.get('totp-secret').value = 'LEAKED-SECRET';
  dom.get('totp-backup-codes').textContent = 'LEAKED-BACKUP';

  const recs = bindRecords({ api, t, getLocale: () => 'ru', showOnly: () => {}, $: (id) => dom.get(id) });
  dom.get('contacts-list').textContent = 'User A Contact';
  dom.get('history-list').textContent = 'User A History';
  dom.get('audit-list').textContent = 'User A Audit';
  dom.get('conn-contact').textContent = 'User A Contact Option';

  // Logout reset
  resetTeam();
  acct.reset();
  recs.reset();

  assert.equal(dom.get('team-invite-link').textContent, '');
  assert.equal(dom.get('team-invite-link').classList.contains('hidden'), true);
  assert.equal(dom.get('team-members').innerHTML, '');
  assert.equal(dom.get('team-invites').innerHTML, '');
  assert.equal(dom.get('team-archive-list').innerHTML, '');
  assert.equal(dom.get('totp-secret').value, '');
  assert.equal(dom.get('totp-backup-codes').textContent, '');
  assert.equal(dom.get('totp-disable-code').value, '');
  assert.equal(dom.get('contacts-list').textContent, '');
  assert.equal(dom.get('history-list').textContent, '');
  assert.equal(dom.get('audit-list').textContent, '');
  assert.equal(dom.get('conn-contact').textContent, '');

  // After resetTeam, teamLoaded is false so next renderTeam fetches fresh data for User B
  const beforeCalls = calls.length;
  await renderTeam({ api, t });
  assert.ok(calls.length > beforeCalls, 'teamLoaded reset forces fresh fetch for next user');
});

test('0E-11 + 0B-7: web/operator.mjs forgetSession & btn-logout очищают DOM/кэши и закрывают WS', () => {
  assert.match(operatorHtml, /id="totp-disable-code"/, '0B-7: totp-disable-code input exists');
  const forgetFn = /function forgetSession\(\) \{[\s\S]*?\n\}/.exec(operatorJs)?.[0] ?? '';
  assert.match(forgetFn, /currentUserId = null;/);
  assert.match(forgetFn, /machinesCache = \[\];/);
  assert.match(forgetFn, /text\(\$\('machines-list'\), ''\)/);
  assert.match(forgetFn, /text\(\$\('op-file-list'\), ''\)/);
  assert.match(forgetFn, /resetTeam\(\)/);
  assert.match(forgetFn, /account\?\.reset\?\.\(\)/);
  assert.match(forgetFn, /records\?\.reset\?\.\(\)/);

  const logoutIdx = operatorJs.indexOf("$('btn-logout')?.addEventListener");
  const logoutChunk = operatorJs.slice(logoutIdx, logoutIdx + 1000);
  assert.match(logoutChunk, /stopMedia\(\)/, 'btn-logout stops active media/session');
  assert.match(logoutChunk, /sock\?\.close\(1000, 'logout'\)/, 'btn-logout closes waiting/active WS');
});
