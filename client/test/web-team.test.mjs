import test from 'node:test';
import assert from 'node:assert/strict';

// Исполнимый прогон web/team.js (ревью GLM-5.3: контракт-тест читал файл только
// текстом, и TypeError/ReferenceError дожили до ревью). Зависимости (api/t)
// приходят параметрами — модуль исполняется в node с фейковым document.

const els = new Map();
function fakeEl(id) {
  return {
    id,
    textContent: '',
    innerHTML: '',
    value: 'operator',
    checked: false,
    disabled: false,
    classList: { add() {}, remove() {}, toggle() {} },
    handlers: {},
    addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); },
    dispatch(type) { return Promise.all((this.handlers[type] ?? []).map((fn) => fn({ target: this, preventDefault() {} }))); },
  };
}
globalThis.document = { getElementById: (id) => els.get(id) ?? null };

const { renderTeam, bindTeam, teamRoute } = await import('../../web/team.js');

const t = (key) => key;
function stubApi({ members, invites, archive = { status: 200, body: { items: [], total: 0 } } }) {
  return async (method, path) => {
    if (path.startsWith('/members')) return members;
    if (path.startsWith('/invites?status=archive')) return archive;
    if (path.startsWith('/invites')) return invites;
    return { status: 404, body: {} };
  };
}

test('renderTeam исполняется и рендерит участников с select роли (без ReferenceError)', async () => {
  els.set('team-error', fakeEl('team-error'));
  els.set('team-members', fakeEl('team-members'));
  els.set('team-invites', fakeEl('team-invites'));
  const api = stubApi({
    members: { status: 200, body: { items: [{ id: 'm1', name: 'A <b>', login: 'a', role: 'operator', active: true }] } },
    invites: { status: 200, body: { items: [{ id: 'i1', role: 'auditor', expiresAt: '2026-10-05T00:00:00Z' }] } },
  });
  await renderTeam({ api, t, force: true });
  const html = els.get('team-members').innerHTML;
  assert.match(html, /<select/);
  assert.match(html, /<option value="operator" selected>/);
  assert.match(html, /data-role="operator"/); // esc(m.role) — дисциплина файла
  assert.ok(!html.includes('<b>'), 'имя экранируется');
  assert.match(els.get('team-invites').innerHTML, /roleAuditor/);
});

test('renderTeam: своя строка без «Отключить/Удалить», архив приглашений считается отдельно', async () => {
  for (const id of ['team-error', 'team-members', 'team-invites', 'team-archive-list', 'team-archive-count', 'team-archive-purge']) els.set(id, fakeEl(id));
  const api = stubApi({
    members: { status: 200, body: { items: [
      { id: 'me', name: 'Я', login: 'me', role: 'admin', active: true },
      { id: 'm2', name: 'Коллега', login: 'c', role: 'operator', active: true },
    ] } },
    invites: { status: 200, body: { items: [] } },
    archive: { status: 200, body: { items: [{ id: 'old', role: 'operator', expiresAt: '2026-10-01T00:00:00Z', usedAt: '2026-10-01T00:00:00Z' }], total: 7 } },
  });
  await renderTeam({ api, t, getMe: () => 'me', force: true });
  const rows = els.get('team-members').innerHTML.split('data-member=').slice(1);
  assert.ok(!/data-act="del"/.test(rows[0]) && /web\.team\.youTag/.test(rows[0]), 'своя строка — без удаления');
  assert.match(rows[1], /data-act="del"/);
  assert.equal(els.get('team-archive-count').textContent, '7');
  assert.equal(els.get('team-archive-purge').disabled, false);
  assert.match(els.get('team-archive-list').innerHTML, /web\.team\.statusUsed/);
});

test('renderTeam: 403 — честное «только админ», не ошибка', async () => {
  els.set('team-error', fakeEl('team-error'));
  els.set('team-members', fakeEl('team-members'));
  els.set('team-invites', fakeEl('team-invites'));
  const api = stubApi({
    members: { status: 403, body: { error: { message: 'forbidden' } } },
    invites: { status: 403, body: { error: { message: 'forbidden' } } },
  });
  await renderTeam({ api, t, force: true });
  assert.match(els.get('team-members').innerHTML, /web\.team\.adminOnly/);
  assert.equal(els.get('team-error').textContent, '');
});

test('teamRoute/bindTeam вызываются без исключений (панель может отсутствовать)', () => {
  assert.doesNotThrow(() => teamRoute({ api: stubApi({}), t }));
  assert.doesNotThrow(() => bindTeam({ api: stubApi({}), t, showOnly: () => {} }));
});

// ADR 0039: выключатель помощи по ссылке. Сервер применяет смену сразу — открытая
// страница обязана узнать о ней от панели (onGuestHelpChange), а не после перезагрузки.
test('выключатель помощи по ссылке: успех сервера вызывает onGuestHelpChange, отказ — возвращает галочку и молчит', async () => {
  const posts = [];
  const securityApi = (status) => async (method, path, body) => {
    if (path === '/settings/security' && method === 'POST') { posts.push(body); return { status, body: status === 200 ? { ok: true } : { error: { message: 'nope' } } }; }
    return { status: 404, body: {} };
  };
  for (const id of ['view-team', 'team-error', 'team-allow-guest-help', 'team-security', 'team-require-admin-totp', 'team-guest-help-locked']) els.set(id, fakeEl(id));
  const seen = [];
  const api = securityApi(200);
  bindTeam({ api, t, showOnly: () => {}, onGuestHelpChange: (enabled) => seen.push(enabled) });
  const box = els.get('team-allow-guest-help');

  box.checked = false;
  await box.dispatch('change');
  assert.deepEqual(posts, [{ guestHelp: false }], 'серверу ушла смена выключателя');
  assert.deepEqual(seen, [false], 'страница узнала о выключении сразу');
  assert.equal(box.disabled, false);

  els.set('team-allow-guest-help', fakeEl('team-allow-guest-help'));
  const before = seen.length;
  bindTeam({ api: securityApi(500), t, showOnly: () => {}, onGuestHelpChange: (enabled) => seen.push(enabled) });
  const box2 = els.get('team-allow-guest-help');
  box2.checked = true;
  await box2.dispatch('change');
  assert.equal(box2.checked, false, 'отказ сервера — галочка вернулась');
  assert.equal(seen.length, before, 'отказ сервера страницу не меняет');
  assert.equal(els.get('team-error').textContent, 'nope');
});
