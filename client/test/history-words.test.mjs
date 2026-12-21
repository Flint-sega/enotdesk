import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { t, setLocale } from '../lib/i18n.mjs';
import ru from '../locales/ru.mjs';
import en from '../locales/en.mjs';
import { journalWord } from '../../web/records.js';

const DICTS = { ru, en };

// История сеансов в /operator читается людьми: состояние и причина завершения —
// словами, а не кодами сервера («consent-timeout»). Словарь обязан знать каждый
// код, который сервер вообще может записать, — список собирается из его исходников.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');

// endSession(id, 'код'), endOperatorSessions(id, 'код'), endLiveSessions(db, 'код');
// причина выражением в той же строке — только тернарник «код : код»
function serverReasons() {
  const reasons = new Set(['ended', 'idle']); // /end: причина считается строкой выше вызова
  for (const f of ['app.mjs', 'db.mjs', 'main.mjs', 'machines.mjs']) {
    let src;
    try { src = read(`server/${f}`); } catch { continue; }
    for (const line of src.split('\n')) {
      if (!/\b(endSession|endOperatorSessions|endLiveSessions)\(/.test(line)) continue;
      const branches = [...line.matchAll(/\? '([a-z-]+)' : '([a-z-]+)'/g)].flatMap((m) => [m[1], m[2]]);
      if (branches.length) { branches.forEach((r) => reasons.add(r)); continue; }
      const m = line.match(/,\s*'([a-z-]+)'\s*[);]/);
      if (m) reasons.add(m[1]);
    }
  }
  return reasons;
}

const STATES = ['waiting', 'pending-consent', 'approved', 'ended'];

test('история: каждая причина, которую записывает сервер, переведена в обоих словарях', () => {
  const reasons = serverReasons();
  assert.ok(reasons.size >= 12, `собрано мало причин (${reasons.size}) — разбор исходников сломался`);
  for (const reason of reasons) {
    for (const loc of ['ru', 'en']) {
      assert.ok(DICTS[loc][`history.end.${reason}`], `${loc}: нет строки для причины «${reason}»`);
    }
  }
});

test('история: каждое состояние сеанса переведено в обоих словарях', () => {
  const server = read('server/app.mjs');
  for (const state of STATES) {
    assert.ok(server.includes(`'${state}'`), `состояние «${state}» больше не встречается в сервере — список устарел`);
    for (const loc of ['ru', 'en']) {
      assert.ok(DICTS[loc][`history.state.${state}`], `${loc}: нет строки для состояния «${state}»`);
    }
  }
});

test('история: код даёт строку словаря, неизвестный показывается как есть, пустой — прочерк', () => {
  for (const loc of ['ru', 'en']) {
    setLocale(loc);
    assert.equal(journalWord(t, 'history.end', 'consent-timeout'), DICTS[loc]['history.end.consent-timeout']);
    assert.equal(journalWord(t, 'history.state', 'pending-consent'), DICTS[loc]['history.state.pending-consent']);
  }
  assert.equal(journalWord(t, 'history.end', 'code-from-the-future'), 'code-from-the-future');
  assert.equal(journalWord(t, 'history.end', null), '—');
  assert.equal(journalWord(t, 'history.end', undefined), '—');
});

test('история: строки истории берутся через словарь, а не кодом из ответа сервера', () => {
  const js = read('web/records.js');
  assert.match(js, /state: journalWord\(t, 'history\.state', it\.state\)/);
  assert.match(js, /reason: journalWord\(t, 'history\.end', it\.endReason\)/);
  assert.doesNotMatch(js, /state: it\.state[,}]/);
  assert.doesNotMatch(js, /it\.endReason \?\? '—'/);
});
