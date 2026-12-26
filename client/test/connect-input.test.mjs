import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHostId,
  formatHostId,
  sanitizeCallerName,
  parseConnectInput,
} from '../lib/connect-input.mjs';

const INVITE = `123456789.${'a'.repeat(43)}`;
const OWN = 'https://s.example';
const FOREIGN = 'https://other.example';

test('normalizeHostId & formatHostId: handles digits, spaces, dashes, and invalid inputs', () => {
  assert.equal(normalizeHostId('123456789'), '123456789');
  assert.equal(normalizeHostId('123 456 789'), '123456789');
  assert.equal(normalizeHostId('123-456-789'), '123456789');
  assert.equal(normalizeHostId('  12 3-45 6-789  '), '123456789');
  assert.equal(normalizeHostId('12345678'), '');
  assert.equal(normalizeHostId('1234567890'), '');
  assert.equal(normalizeHostId('123abc789'), '');
  assert.equal(normalizeHostId(123456789), '');
  assert.equal(normalizeHostId(null), '');

  assert.equal(formatHostId('123456789'), '123 456 789');
  assert.equal(formatHostId('123-456-789'), '123 456 789');
  assert.equal(formatHostId(123456789), '123 456 789');
  assert.equal(formatHostId('not-an-id'), 'not-an-id');
  assert.equal(formatHostId(null), '');
});

test('sanitizeCallerName: strips control characters, trims, and caps at 60 characters', () => {
  assert.equal(sanitizeCallerName('  Иван Петров  '), 'Иван Петров');
  assert.equal(sanitizeCallerName('Иван\x00\x07\n\r\t\x1b\x7fПетров'), 'ИванПетров');
  assert.equal(sanitizeCallerName('  \x01\x1f  '), '');
  assert.equal(sanitizeCallerName(null), '');
  assert.equal(sanitizeCallerName(42), '');

  const long = 'А'.repeat(80);
  const sanitized = sanitizeCallerName(`  ${long}  `);
  assert.equal(sanitized.length, 60);
  assert.equal(sanitized, 'А'.repeat(60));
});

test('parseConnectInput: invite URLs (same vs foreign), raw invite tokens, and insecure HTTP foreign links', () => {
  const sameUrl = `${OWN}/operator#guest=${INVITE}`;
  assert.deepEqual(parseConnectInput(sameUrl, OWN), {
    kind: 'guest-link',
    invite: INVITE,
    target: { ok: true, kind: 'app', invite: INVITE, url: sameUrl },
  });

  const foreignUrl = `${FOREIGN}/operator#guest=${INVITE}`;
  assert.deepEqual(parseConnectInput(foreignUrl, OWN), {
    kind: 'guest-link',
    invite: INVITE,
    target: { ok: true, kind: 'browser', invite: INVITE, url: foreignUrl },
  });

  // When serverUrl is omitted (web operator), a valid /operator#guest=... URL is still parsed
  const noServerUrl = parseConnectInput(sameUrl);
  assert.equal(noServerUrl.kind, 'guest-link');
  assert.equal(noServerUrl.invite, INVITE);
  assert.equal(noServerUrl.target.ok, true);

  // Raw invite token with configured serverUrl -> kind 'app'
  assert.deepEqual(parseConnectInput(`  ${INVITE}  `, OWN), {
    kind: 'guest-link',
    invite: INVITE,
    target: { ok: true, kind: 'app', invite: INVITE, url: sameUrl },
  });

  // Raw invite token without serverUrl -> invalid
  assert.deepEqual(parseConnectInput(INVITE, ''), {
    kind: 'invalid',
    reason: 'invalid',
  });

  // Insecure HTTP foreign link -> invalid with reason 'insecure'
  assert.deepEqual(parseConnectInput(`http://foreign.example/operator#guest=${INVITE}`, OWN), {
    kind: 'invalid',
    reason: 'insecure',
  });

  // Bad invite URL path/query -> invalid
  assert.deepEqual(parseConnectInput(`${OWN}/downloads#guest=${INVITE}`, OWN), {
    kind: 'invalid',
    reason: 'invalid',
  });
  assert.deepEqual(parseConnectInput(`${OWN}/operator?evil=1#guest=${INVITE}`, OWN), {
    kind: 'invalid',
    reason: 'invalid',
  });
});

test('parseConnectInput: 9-digit IDs in plain, spaced, and dashed forms', () => {
  assert.deepEqual(parseConnectInput('123456789'), { kind: 'id', hostId: '123456789' });
  assert.deepEqual(parseConnectInput('123 456 789'), { kind: 'id', hostId: '123456789' });
  assert.deepEqual(parseConnectInput('123-456-789'), { kind: 'id', hostId: '123456789' });
  assert.deepEqual(parseConnectInput('  123 - 456  789  '), { kind: 'id', hostId: '123456789' });
});

test('parseConnectInput: RU and EN clipboard blocks and 2-line ID+password', () => {
  assert.deepEqual(parseConnectInput('ID: 123 456 789\nПароль: AbCd1234'), {
    kind: 'id-password',
    hostId: '123456789',
    password: 'AbCd1234',
  });

  assert.deepEqual(parseConnectInput('ID: 123456789\nPassword: secret99'), {
    kind: 'id-password',
    hostId: '123456789',
    password: 'secret99',
  });

  assert.deepEqual(parseConnectInput('Идентификатор: 123-456-789\r\nПароль=myPass42'), {
    kind: 'id-password',
    hostId: '123456789',
    password: 'myPass42',
  });

  assert.deepEqual(parseConnectInput('ID: 123 456 789'), {
    kind: 'id',
    hostId: '123456789',
  });

  assert.deepEqual(parseConnectInput('123 456 789\nAbCd1234'), {
    kind: 'id-password',
    hostId: '123456789',
    password: 'AbCd1234',
  });

  // P2-3: single-line <input type="text"> strips \n on paste, gluing password directly after digits
  assert.deepEqual(parseConnectInput('ID: 123 456 789Пароль: AbCd1234'), {
    kind: 'id-password',
    hostId: '123456789',
    password: 'AbCd1234',
  });
  assert.deepEqual(parseConnectInput('ID: 123 456 789 Password: secret99'), {
    kind: 'id-password',
    hostId: '123456789',
    password: 'secret99',
  });

  // P3-7: foreign plain HTTP link without serverUrl is rejected
  assert.deepEqual(parseConnectInput(`http://foreign.example/operator#guest=${INVITE}`), {
    kind: 'invalid',
    reason: 'insecure',
  });
});

test('parseConnectInput: empty and invalid inputs', () => {
  for (const empty of ['', '   ', '\n\t  ', null, undefined, 123456789]) {
    assert.deepEqual(parseConnectInput(empty), { kind: 'empty' });
  }

  for (const bad of ['12345678', '1234567890', 'hello world', '123 456 789\nshort', '123 456 789\nline2\nline3']) {
    assert.deepEqual(parseConnectInput(bad, OWN), { kind: 'invalid', reason: 'invalid' }, bad);
  }
});
