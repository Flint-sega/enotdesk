// Ревью 20.12 (R7-01): блок quick-setup.sh, пишущий run.env для install-server.sh,
// исполняется настоящим bash под set -euo pipefail — последней командой сценария,
// где статус группы виден как код выхода. Необязательные TURN/TLS-значения не
// должны влиять на успех блока: «[ -n … ] && kv …» последней строкой вернуло бы
// группе 1 при пустом значении (под set -e — обрыв мастера).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'scripts', 'quick-setup.sh'), 'utf8').replace(/\r\n/g, '\n');
const skip = process.platform === 'win32' ? 'мастер установки — bash, Linux/macOS' : false;

// kv() и группа записи — от определения kv до закрытия группы с redirect'ом
const start = SCRIPT.indexOf('  kv() {');
const tail = '  } >> "$run_env"';
const end = SCRIPT.indexOf(tail, start);
const BLOCK = end > start ? SCRIPT.slice(start, end + tail.length) : '';

function runBlock(t, vars) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enotdesk-runenv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.env');
  fs.writeFileSync(file, '', { mode: 0o600 });
  const harness = ['set -euo pipefail', ...Object.entries(vars).map(([k, v]) => `${k}=${v}`), 'run_env="$1"', BLOCK].join('\n');
  const r = spawnSync('bash', ['-c', harness, 'runenv', file], { encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr, file, text: fs.readFileSync(file, 'utf8') };
}

const BASE = {
  PORT: '8080', PUBLIC_URL: "'https://desk.example.test'", SECRET_KEY: "'s3cret'", HUB: '0', FETCH_BUILDS: '1',
  REPO: "'owner/repo'", DOMAIN: "''", TURN_SECRET: "''", TRUSTED_PROXY: "''",
  TURN_TLS_PORT: "''", TURN_TLS_HOST: "''", TURN_TLS_CERT: "''", TURN_TLS_KEY: "''", TURN_TLS_LISTEN_IP: "''",
};

test('quick-setup: блок run.env без TURN/TLS завершается успешно и пишет только обязательные значения', { skip }, (t) => {
  assert.ok(BLOCK.includes('kv() {') && BLOCK.endsWith(tail), 'блок найден в scripts/quick-setup.sh');
  const { status, stderr, text } = runBlock(t, BASE);
  assert.equal(status, 0, `блок вернул ${status}: ${stderr}`);
  assert.match(text, /ENOT_PORT='8080'\n/);
  assert.match(text, /ENOT_PUBLIC_URL='https:\/\/desk\.example\.test'\n/);
  assert.match(text, /ENOT_HUB='0'\n/);
  assert.match(text, /FETCH_BUILDS='1'\n/);
  assert.doesNotMatch(text, /ENOT_TURN_/);
});

test('quick-setup: с TURN/TLS-значениями блок тоже успешен и передаёт их все', { skip }, (t) => {
  const { status, stderr, text } = runBlock(t, {
    ...BASE,
    DOMAIN: "'desk.example.test'", TURN_SECRET: "'turn-secret'", TRUSTED_PROXY: "'172.29.0.0/16'",
    TURN_TLS_PORT: '5349', TURN_TLS_HOST: "'turn.example.test'", TURN_TLS_CERT: "'/etc/ssl/turn.crt'",
    TURN_TLS_KEY: "'/etc/ssl/turn.key'", TURN_TLS_LISTEN_IP: "'203.0.113.10'",
  });
  assert.equal(status, 0, `блок вернул ${status}: ${stderr}`);
  assert.match(text, /ENOT_TURN_SECRET='turn-secret'\n/);
  assert.match(text, /ENOT_TRUSTED_PROXY='172\.29\.0\.0\/16'\n/);
  assert.match(text, /ENOT_TURN_TLS_PORT='5349'\n/);
  assert.match(text, /ENOT_TURN_TLS_HOST='turn\.example\.test'\n/);
  assert.match(text, /ENOT_TURN_TLS_CERT='\/etc\/ssl\/turn\.crt'\n/);
  assert.match(text, /ENOT_TURN_TLS_KEY='\/etc\/ssl\/turn\.key'\n/);
  assert.match(text, /ENOT_TURN_TLS_LISTEN_IP='203\.0\.113\.10'\n/);
});

test('quick-setup: кавычка в значении экранируется — файл читается оболочкой как есть', { skip }, (t) => {
  const { status, stderr, file, text } = runBlock(t, { ...BASE, SECRET_KEY: "'it'\\''s'" });
  assert.equal(status, 0, `блок вернул ${status}: ${stderr}`);
  assert.match(text, /ENOT_SECRET_KEY='it'\\''s'\n/);
  const read = spawnSync('bash', ['-c', 'set -eu; set -a; . "$1"; set +a; printf "%s" "$ENOT_SECRET_KEY"', 'check', file], { encoding: 'utf8' });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stdout, "it's");
});

test('quick-setup: стенд теста чувствителен к ловушке — «[ -n … ] && …» последней строкой группы даёт код 1', { skip }, () => {
  const r = spawnSync('bash', ['-c', 'set -euo pipefail; X=""; run_env="$1"; { echo a; [ -n "$X" ] && echo b; } >> "$run_env"', 'probe', path.join(os.tmpdir(), 'enotdesk-runenv-probe.env')], { encoding: 'utf8' });
  fs.rmSync(path.join(os.tmpdir(), 'enotdesk-runenv-probe.env'), { force: true });
  assert.equal(r.status, 1);
});
