import test from 'node:test';
import assert from 'node:assert/strict';
import {
  maskDiagnosticsText,
  sanitizeUrlForReport,
  tailLogLines,
  formatDiagnosticsReport,
} from '../lib/diagnostics.mjs';

test('diagnostics: маскируются все виды токенов, паролей, заголовков и ссылок', () => {
  const dirty = [
    'argv=["enotdesk://join?s=https://h&t=SUPER_JOIN_SECRET"]',
    'url=https://support.example.com/operator#guest=GUEST_SECRET_999&pin=4321',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig',
    'Cookie: enot_op=admin; session=COOKIE_SECRET',
    '{"hostToken":"HOST_TOK_123","claimToken":"CLAIM_TOK_456","password":"my\\"Password!","totp":"123456","inviteToken":"INV_999","api_key":"APIK_888"}',
    'https://alice:SuperProxyPass@proxy.example.com:8443/signal',
    'ENOT_TURN_SECRET=turn_secret_value CUSTOM_API_KEY=custom_key_777 EDESK_AGENT_CODE=agent_code_777',
  ].join('\n');

  const clean = maskDiagnosticsText(dirty);
  for (const leak of [
    'SUPER_JOIN_SECRET',
    'GUEST_SECRET_999',
    '4321',
    'eyJhbGciOiJIUzI1NiJ9',
    'COOKIE_SECRET',
    'HOST_TOK_123',
    'CLAIM_TOK_456',
    'my\\"Password!',
    '123456',
    'INV_999',
    'APIK_888',
    'SuperProxyPass',
    'turn_secret_value',
    'custom_key_777',
    'agent_code_777',
  ]) {
    assert.ok(!clean.includes(leak), `в отчёте утёк секрет: ${leak}`);
  }
  assert.match(clean, /<masked>/);
});

test('diagnostics: sanitizeUrlForReport убирает query и hash', () => {
  assert.equal(
    sanitizeUrlForReport('https://support.example.com:8443/api?token=abc#guest=xyz'),
    'https://support.example.com:8443/api',
  );
  assert.equal(sanitizeUrlForReport('https://support.example.com/'), 'https://support.example.com');
});

test('diagnostics: tailLogLines обрезает по числу строк и маскирует хвост', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line-${i} Bearer tok_${i}_abcdef1234`);
  const out = tailLogLines(lines.join('\n'), { maxLines: 3 });
  assert.equal(out.split('\n').length, 3);
  assert.ok(out.includes('line-9'));
  assert.ok(!out.includes('tok_9_abcdef1234'));
});

test('diagnostics: formatDiagnosticsReport формирует структурированный отчёт RU и EN без утечек', () => {
  const snap = {
    generatedAt: '2026-12-27T10:00:00.000Z',
    version: '1.1.0',
    electron: '44.9.3',
    node: '24.22.1',
    locale: 'ru',
    theme: 'dark',
    platform: 'darwin',
    arch: 'arm64',
    osRelease: '24.0.0',
    displaysCount: 2,
    serverUrl: 'https://support.example.com/?token=secret123',
    checks: [
      { id: 'health', label: 'Сервер', status: 'ok', latencyMs: 42.3, detail: 'v1.1.0' },
      { id: 'ws', label: 'WS', status: 'fail', latencyMs: 4000, detail: 'Bearer abcdef12345678' },
    ],
    permissions: {
      platform: 'darwin',
      wayland: false,
      screenCapture: 'granted',
      accessibility: true,
      nativeInput: { available: true, checked: true, platform: 'darwin' },
    },
    bootLogTail: '2026-12-27 [main] {"hostToken":"LEAK_ME"}',
  };

  const ru = formatDiagnosticsReport(snap, 'ru');
  assert.match(ru, /Отчёт диагностики EnotDesk/);
  assert.match(ru, /\[OK\] Сервер \(42 ms\) — v1\.1\.0/);
  assert.match(ru, /\[ОШИБКА\] WS \(4000 ms\)/);
  assert.ok(!ru.includes('secret123'));
  assert.ok(!ru.includes('abcdef12345678'));
  assert.ok(!ru.includes('LEAK_ME'));

  const en = formatDiagnosticsReport(snap, 'en');
  assert.match(en, /EnotDesk Diagnostics Report/);
  assert.match(en, /\[FAIL\] WS/);
});
