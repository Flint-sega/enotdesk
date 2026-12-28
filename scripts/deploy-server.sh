#!/usr/bin/env bash
# EnotDesk — локальный деплой сервера: собирает tarball, доставляет на хост
# через scp/ssh и запускает install-server.sh, затем проверяет health.
#
# Использование:
#   ENOT_DEPLOY_HOST=203.0.113.10 ./scripts/deploy-server.sh
#
# Env: ENOT_DEPLOY_HOST (обязательно), ENOT_DEPLOY_USER (root),
# ENOT_DEPLOY_PASSWORD (опционально, sshpass), ENOT_DEPLOY_PORT (22),
# ENOT_PORT (8080), ENOT_DEPLOY_PROTO (http), ENOT_BIND, ENOT_PUBLIC_URL,
# ENOT_DB, ENOT_TURN_URLS, ENOT_TURN_USERNAME, ENOT_TURN_PASSWORD.
set -euo pipefail

die() { echo "ОШИБКА: $*" >&2; exit 1; }
info() { echo "==> $*"; }

if [ -z "${ENOT_DEPLOY_HOST:-}" ]; then
  die "не задан ENOT_DEPLOY_HOST. Пример: ENOT_DEPLOY_HOST=203.0.113.10 ./scripts/deploy-server.sh (см. .env.example)"
fi

HOST="$ENOT_DEPLOY_HOST"
DEPLOY_USER="${ENOT_DEPLOY_USER:-root}"
DEPLOY_PORT="${ENOT_DEPLOY_PORT:-22}"
PORT="${ENOT_PORT:-8080}"
PROTO="${ENOT_DEPLOY_PROTO:-http}"
REMOTE_DIR=""
REMOTE_TAR=""
REMOTE_INSTALLER=""
REMOTE_ENVFILE=""

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for f in server hub assets web package.json package-lock.json scripts/install-server.sh client/lib client/renderer client/locales; do
  [ -e "$ROOT/$f" ] || die "не найден $f — запускайте из корня репозитория EnotDesk"
done
command -v curl >/dev/null 2>&1 || die "не найден curl"
command -v ssh >/dev/null 2>&1 || die "не найден ssh"

SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -p "$DEPLOY_PORT")
SCP_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -P "$DEPLOY_PORT")
if [ -n "${ENOT_DEPLOY_PASSWORD:-}" ]; then
  command -v sshpass >/dev/null 2>&1 || die "ENOT_DEPLOY_PASSWORD задан, но sshpass не установлен (apt install sshpass / brew install sshpass)"
  export SSHPASS="$ENOT_DEPLOY_PASSWORD"
  SSH=(sshpass -e ssh "${SSH_OPTS[@]}")
  SCP=(sshpass -e scp "${SCP_OPTS[@]}")
else
  SSH=(ssh "${SSH_OPTS[@]}")
  SCP=(scp "${SCP_OPTS[@]}")
fi
DEST="$DEPLOY_USER@$HOST"

TMP="$(mktemp -d)"
KEEP_REMOTE_DIR=0
cleanup() {
  rm -rf "$TMP"
  if [ "$KEEP_REMOTE_DIR" = "0" ] && [ -n "${REMOTE_DIR:-}" ]; then
    "${SSH[@]}" "$DEST" "rm -rf '$REMOTE_DIR'" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

info "собираю tarball (server/, hub/, assets/, web/, client/lib/, client/renderer/, client/locales/, package.json, package-lock.json, scripts/install-server.sh)"
# COPYFILE_DISABLE: macOS bsdtar иначе кладёт AppleDouble (._server и т.п.) —
# allowlist-проверка установщика честно отвергает такой tarball (живой деплой 03.10)
COPYFILE_DISABLE=1 tar -czf "$TMP/app.tar.gz" -C "$ROOT" server hub assets web package.json package-lock.json scripts/install-server.sh client/lib client/renderer client/locales

# Значения ENOT_* уходят на сервер только файлом 0600: в argv ssh/bash их нет.
ENV_FILE_LOCAL="$TMP/deploy.env"
env_kv() {
  local key="$1" val="$2" esc
  esc="$(printf '%s' "$val" | sed "s/'/'\\\\''/g")"
  printf "%s='%s'\n" "$key" "$esc"
}
: > "$ENV_FILE_LOCAL"
chmod 600 "$ENV_FILE_LOCAL"
{
  env_kv ENOT_PORT "$PORT"
  if [ -n "${ENOT_BIND:-}" ]; then env_kv ENOT_BIND "$ENOT_BIND"; fi
  if [ -n "${ENOT_PUBLIC_URL:-}" ]; then env_kv ENOT_PUBLIC_URL "$ENOT_PUBLIC_URL"; fi
  if [ -n "${ENOT_DB:-}" ]; then env_kv ENOT_DB "$ENOT_DB"; fi
  if [ -n "${ENOT_TURN_URLS:-}" ]; then env_kv ENOT_TURN_URLS "$ENOT_TURN_URLS"; fi
  if [ -n "${ENOT_TURN_USERNAME:-}" ]; then env_kv ENOT_TURN_USERNAME "$ENOT_TURN_USERNAME"; fi
  if [ -n "${ENOT_TURN_PASSWORD:-}" ]; then env_kv ENOT_TURN_PASSWORD "$ENOT_TURN_PASSWORD"; fi
  if [ -n "${ENOT_GRACE_MS:-}" ]; then env_kv ENOT_GRACE_MS "$ENOT_GRACE_MS"; fi
  if [ -n "${ENOT_RETENTION_DAYS:-}" ]; then env_kv ENOT_RETENTION_DAYS "$ENOT_RETENTION_DAYS"; fi
  if [ -n "${ENOT_MAX_SESSIONS:-}" ]; then env_kv ENOT_MAX_SESSIONS "$ENOT_MAX_SESSIONS"; fi
} > "$ENV_FILE_LOCAL"
chmod 600 "$ENV_FILE_LOCAL"

if [ "$DEPLOY_USER" = "root" ]; then SUDO=""; else SUDO="sudo "; fi

info "создаю временный каталог на $DEST"
if ! REMOTE_DIR="$("${SSH[@]}" "$DEST" 'umask 077 && d=$(mktemp -d /tmp/enotdesk-install.XXXXXX) && chmod 0700 "$d" && printf "%s\n" "$d"' | tr -d '\r\n')"; then
  die "не удалось подключиться к $DEST — проверьте ENOT_DEPLOY_HOST/USER/PORT и доступ (ключ или ENOT_DEPLOY_PASSWORD)"
fi
if ! printf '%s' "$REMOTE_DIR" | grep -Eq '^/tmp/enotdesk-install\.[A-Za-z0-9]+$'; then
  REMOTE_DIR=""
  die "сервер вернул некорректный путь временного каталога"
fi
REMOTE_TAR="$REMOTE_DIR/app.tar.gz"
REMOTE_INSTALLER="$REMOTE_DIR/install-server.sh"
REMOTE_ENVFILE="$REMOTE_DIR/deploy.env"
OPEN_FIREWALL_HINT="ssh ${DEPLOY_PORT:+-p $DEPLOY_PORT }$DEST \"${SUDO}ENOT_PORT=$PORT bash $REMOTE_INSTALLER --open-firewall $REMOTE_TAR\""

info "доставляю на $DEST:$REMOTE_DIR"
"${SCP[@]}" "$TMP/app.tar.gz" "$DEST:$REMOTE_TAR" || die "scp tarball не удался"
"${SCP[@]}" "$ROOT/scripts/install-server.sh" "$DEST:$REMOTE_INSTALLER" || die "scp install-server.sh не удался"
# deploy.env — права 0600 с момента появления на сервере: пустой файл создаётся с 0600
# до передачи, scp пишет в уже существующий файл (режим сохраняется). Раньше файл
# приходил с правами по umask (0644) и до отдельного chmod лежал читаемым всем —
# при внешнем TURN там учётка и пароль (ревью 20.12, R7-02).
"${SSH[@]}" "$DEST" "install -m 0600 /dev/null '$REMOTE_ENVFILE'" || die "не удалось создать deploy.env с правами 0600 на сервере"
"${SCP[@]}" "$ENV_FILE_LOCAL" "$DEST:$REMOTE_ENVFILE" || die "scp deploy.env не удался"

REMOTE_LOG="$REMOTE_DIR/install.log"
REMOTE_RC="$REMOTE_DIR/install.rc"

info "запускаю установщик на сервере под nohup (лог: $REMOTE_LOG)"
REMOTE_SCRIPT="set -a; . '$REMOTE_ENVFILE'; set +a; rm -f '$REMOTE_ENVFILE' '$REMOTE_RC' '$REMOTE_RC.tmp'; nohup bash -c 'bash $REMOTE_INSTALLER $REMOTE_TAR; echo \$? > $REMOTE_RC.tmp; mv -f $REMOTE_RC.tmp $REMOTE_RC' </dev/null > '$REMOTE_LOG' 2>&1 & echo \$!"
if [ -n "$SUDO" ]; then
  RUN_CMD="sudo bash -c $(printf '%q' "$REMOTE_SCRIPT")"
else
  RUN_CMD="$REMOTE_SCRIPT"
fi
if ! INSTALL_PID="$("${SSH[@]}" "$DEST" "$RUN_CMD")"; then
  die "не удалось запустить установщик на сервере — проверьте соединение с $DEST"
fi
INSTALL_PID="$(printf '%s' "$INSTALL_PID" | tr -d '[:space:]')"
case "$INSTALL_PID" in
  ''|*[!0-9]*) die "сервер не вернул PID установщика (получено: '$INSTALL_PID')" ;;
esac
info "установка идёт на сервере под nohup (pid $INSTALL_PID); обрыв SSH её не прервёт"

# Маркер install.rc пишется после завершения установщика — poll не зависит от kill -0
# (последний не работает из-под непривилегированного ssh при sudo-деплое).
deadline=$((SECONDS + 600))
finished=0
while [ "$SECONDS" -lt "$deadline" ]; do
  if OUT="$("${SSH[@]}" "$DEST" "if [ -f '$REMOTE_RC' ]; then echo __ENOT_DONE__; else tail -n 1 '$REMOTE_LOG' 2>/dev/null || true; fi")"; then
    if [ "$OUT" = "__ENOT_DONE__" ]; then
      finished=1
      break
    fi
    info "install: ${OUT:-<лог пока пуст>}"
  else
    info "ssh-опрос не удался — установка на сервере продолжается"
  fi
  sleep 5
done

if [ "$finished" != "1" ]; then
  # P2-8: установщик ещё может работать под nohup — не удаляем REMOTE_DIR под ним
  KEEP_REMOTE_DIR=1
  echo "--- последние 30 строк лога на сервере ($REMOTE_LOG) ---" >&2
  "${SSH[@]}" "$DEST" "tail -n 30 '$REMOTE_LOG' 2>/dev/null" >&2 || true
  die "установка не завершилась за 10 минут — проверьте лог на сервере"
fi

if ! INSTALL_RC="$("${SSH[@]}" "$DEST" "cat '$REMOTE_RC' 2>/dev/null" | tr -d '[:space:]')"; then
  die "не удалось прочитать код завершения установщика на сервере ($REMOTE_RC)"
fi
if [ "$INSTALL_RC" != "0" ]; then
  echo "--- последние 30 строк лога установки (exit ${INSTALL_RC:-неизвестен}) ---" >&2
  "${SSH[@]}" "$DEST" "tail -n 30 '$REMOTE_LOG' 2>/dev/null" >&2 || true
  die "установщик завершился с ошибкой (код ${INSTALL_RC:-?})"
fi
info "установка на сервере завершена успешно"

info "проверяю health на сервере (127.0.0.1)"
if ! REMOTE_HEALTH="$("${SSH[@]}" "$DEST" "curl -fsS --max-time 5 'http://127.0.0.1:$PORT/api/v1/health'")"; then
  die "health на сервере не отвечает"
fi
info "health на сервере: $REMOTE_HEALTH"

HEALTH_URL="$PROTO://$HOST:$PORT/api/v1/health"
info "проверяю health снаружи: $HEALTH_URL"
if ! PUBLIC_HEALTH="$(curl -fsS --max-time 10 "$HEALTH_URL")"; then
  # За обратным прокси (Caddy) прямой порт наружу часто не публикуется — это не
  # ошибка установки: локальный health уже проверен выше. Если задан
  # ENOT_PUBLIC_URL — проверяем через него; без него просто предупреждаем.
  # (живой деплой 11.10: за Caddy «Empty reply from server» на IP:8080 при
  # полностью зелёной установке — ложная тревога в финале)
  info "health по $HEALTH_URL не отвечает (за обратным прокси это норма)"
  if [ -n "${ENOT_PUBLIC_URL:-}" ]; then
    PUBLIC_HEALTH="$(curl -fsS --max-time 10 "${ENOT_PUBLIC_URL%/}/api/v1/health")" \
      || die "health не отвечает и через ENOT_PUBLIC_URL ($ENOT_PUBLIC_URL) — проверьте прокси/файрвол"
    info "health через ENOT_PUBLIC_URL: $PUBLIC_HEALTH"
  else
    info "ENOT_PUBLIC_URL не задан — внешний чек пропущен. Открыть порт: $OPEN_FIREWALL_HINT"
  fi
else
  info "health снаружи: $PUBLIC_HEALTH"
fi

cat <<EOF

Готово: сервер EnotDesk развёрнут.
  Health:   $HEALTH_URL
  Страница: $PROTO://$HOST:$PORT/downloads (наполняется сборками из dist/)

Следующий шаг — создать администратора (интерактивно на сервере):
  ssh ${DEPLOY_PORT:+-p $DEPLOY_PORT }$DEST
  sudo -u enotdesk env ENOT_DB=${ENOT_DB:-/var/lib/enotdesk/enotdesk.db} node /opt/enotdesk/current/server/main.mjs bootstrap

После этого можно проверить сервер снаружи:
  ENOT_BASE_URL=$PROTO://$HOST:$PORT ENOT_ADMIN_LOGIN=<логин> ENOT_ADMIN_PASSWORD=<пароль> node scripts/smoke-remote.mjs
EOF
