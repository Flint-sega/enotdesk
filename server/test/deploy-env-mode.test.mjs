// Ревью 20.12 (R7-02): deploy-server.sh доставляет на сервер deploy.env (там могут быть
// учётка и пароль внешнего TURN). Файл обязан получать права 0600 с момента появления
// на сервере, а не отдельным chmod после scp. Скрипт исполняется целиком против
// подделок ssh/scp/curl в временном каталоге: подделки записывают свои вызовы,
// а scp отказывает, если deploy.env не создан на сервере заранее с 0600.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..', '..');
const REMOTE_DIR = '/tmp/enotdesk-install.TEST01';
const REMOTE_ENV = `${REMOTE_DIR}/deploy.env`;
const skip = process.platform === 'win32' ? 'деплой-скрипт — bash, Linux/macOS' : false;
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function withFakes(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enotdesk-deploy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'calls.log');
  const created = path.join(dir, 'envfile-created');
  const envCopy = path.join(dir, 'deploy.env.copy');
  const head = '#!/usr/bin/env bash\n'
    + `LOG=${q(log)}\n`
    + 'printf \'%s %s\\n\' "$(basename "$0")" "$*" >> "$LOG"\n';
  const write = (name, body) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, head + body, { mode: 0o755 });
  };
  write('ssh', `
case "$*" in
  *"mktemp -d /tmp/enotdesk-install.XXXXXX"*) echo ${q(REMOTE_DIR)} ;;
  *"install -m 0600 /dev/null"*"deploy.env"*) touch ${q(created)} ;;
  *"nohup bash -c"*) echo 4242 ;;
  *__ENOT_DONE__*) echo __ENOT_DONE__ ;;
  *api/v1/health*) echo '{"ok":true}' ;;
  *"install.rc"*) echo 0 ;;
esac
exit 0
`);
  write('scp', `
SRC="\${@: -2:1}"
DEST="\${@: -1}"
case "$DEST" in
  *deploy.env)
    [ -f ${q(created)} ] || { echo "deploy.env передан до создания с 0600" >&2; exit 3; }
    cp "$SRC" ${q(envCopy)}
    ;;
esac
exit 0
`);
  write('curl', 'exit 28\n');
  return {
    log, envCopy,
    run: (extra = {}) => spawnSync('bash', [path.join(ROOT, 'scripts', 'deploy-server.sh')], {
      cwd: ROOT, encoding: 'utf8', timeout: 120_000,
      env: {
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        HOME: process.env.HOME,
        ENOT_DEPLOY_HOST: 'deploy.test',
        ENOT_PORT: '8080',
        ENOT_TURN_URLS: 'turn:turn.example.test:3478',
        ENOT_TURN_USERNAME: 'turn-user',
        ENOT_TURN_PASSWORD: 'turn-p4ss',
        ...extra,
      },
    }),
  };
}

test('deploy-server: deploy.env создаётся на сервере с 0600 до передачи; секреты — только в файле', { skip }, (t) => {
  const f = withFakes(t);
  const r = f.run();
  assert.equal(r.status, 0, `скрипт завершился ${r.status}: ${r.stderr}`);
  const calls = fs.readFileSync(f.log, 'utf8').split('\n').filter(Boolean);
  const createAt = calls.findIndex((l) => l.startsWith('ssh ') && l.includes('install -m 0600 /dev/null') && l.includes(REMOTE_ENV));
  const copyAt = calls.findIndex((l) => l.startsWith('scp ') && l.endsWith(REMOTE_ENV));
  assert.ok(createAt > -1, 'deploy.env создан на сервере пустым с правами 0600');
  assert.ok(copyAt > -1, 'deploy.env доставлен');
  assert.ok(createAt < copyAt, 'права выставлены до того, как в файле появились значения');
  const body = fs.readFileSync(f.envCopy, 'utf8');
  assert.match(body, /ENOT_TURN_PASSWORD='turn-p4ss'\n/);
  assert.match(body, /ENOT_TURN_USERNAME='turn-user'\n/);
  assert.ok(!calls.some((l) => l.includes('turn-p4ss') || l.includes('turn-user')), 'учётка и пароль TURN не встречаются ни в одном argv');
});
