#!/bin/sh
# Оболочка запуска enotdesk в Docker: выводит производные env из переменных compose,
# чтобы TURN и публичный адрес работали из коробки (spec, история 1-4).
# Сервер при этом не меняется: читает те же ENOT_* (server/main.mjs).
set -eu

# Хостнейм-валидация DOMAIN (P2-15) перед интерполяцией в env сервера:
# ^[A-Za-z0-9.-]+(:[0-9]+)?$ — только буквы/цифры/точки/дефисы, порт опционален.
valid_hostport() {
  case "$1" in
    *:*)
      h="${1%:*}"; p="${1##*:}"
      case "$p" in ''|*[!0-9]*) return 1 ;; esac
      case "$h" in ''|*[!A-Za-z0-9.-]*) return 1 ;; esac
      ;;
    *)
      case "$1" in ''|*[!A-Za-z0-9.-]*) return 1 ;; esac
      ;;
  esac
  return 0
}

if [ -n "${DOMAIN:-}" ] && ! valid_hostport "$DOMAIN"; then
  echo "ENOTDESK: DOMAIN не похож на имя хоста (допустимы буквы, цифры, точка, дефис; опционально :порт) — отказ." >&2
  exit 1
fi

# Публичный адрес: по умолчанию https://$DOMAIN
if [ -z "${ENOT_PUBLIC_URL:-}" ] && [ -n "${DOMAIN:-}" ]; then
  ENOT_PUBLIC_URL="https://$DOMAIN"
fi

if [ -n "${DOMAIN:-}" ]; then
  # TURN-URL из коробки: coturn слушает 3478 (tcp+udp) на хосте.
  if [ -z "${ENOT_TURN_URLS:-}" ]; then
    ENOT_TURN_URLS="stun:$DOMAIN:3478,turn:$DOMAIN:3478?transport=udp,turn:$DOMAIN:3478?transport=tcp"
  fi
  # coturn в режиме REST-аутентификации ждёт в username метку времени истечения;
  # 2000000000 = 2033-05-18 UTC (coturn парсит метку как 32-битное число —
  # после 2038-01-19 не влезает). Обнови через TURN_USERNAME до истечения.
  if [ -z "${ENOT_TURN_USERNAME:-}" ]; then
    ENOT_TURN_USERNAME="2000000000"
  fi
  # use-auth-secret: пароль клиента = base64(HMAC-SHA1(TURN_SECRET, username))
  if [ -n "${ENOT_TURN_SECRET:-}" ] && [ -z "${ENOT_TURN_PASSWORD:-}" ]; then
    ENOT_TURN_PASSWORD="$(
      ENOT_TURN_USERNAME="$ENOT_TURN_USERNAME" node -e '
        const c = require("node:crypto");
        process.stdout.write(
          c.createHmac("sha1", process.env.ENOT_TURN_SECRET)
            .update(process.env.ENOT_TURN_USERNAME)
            .digest("base64"));
      '
    )"
  fi
  # Гейт по ENOT_TURN_TLS_PORT: compose передаёт в этот контейнер только ENOT_*
  # (${TURN_TLS_*:-}); сырые переменные из .env приходят лишь coturn — гейт по
  # сырой был мёртв, и HOST без автоподстановки ронял сервер (fail-fast app.mjs).
  if [ -n "${ENOT_TURN_TLS_PORT:-}" ]; then
    ENOT_TURN_TLS_HOST="${ENOT_TURN_TLS_HOST:-$DOMAIN}"
  fi
elif [ -n "${ENOT_TURN_SECRET:-}" ]; then
  # Волна A (100%): без домена TURN тоже отдаём — по публичному IP из
  # ENOT_PUBLIC_URL (quick-setup вычисляет его при установке без домена) —
  # паритет с bare-metal, где TURN работает по IP. coturn слушает 3478 на
  # хосте (network_mode: host); realm в конфиге coturn остаётся localhost.
  TURN_HOST="$(printf '%s' "${ENOT_PUBLIC_URL:-}" | sed -n 's#^[a-z]*://\([^:/]*\).*#\1#p')"
  if [ -n "$TURN_HOST" ] && valid_hostport "$TURN_HOST"; then
    if [ -z "${ENOT_TURN_URLS:-}" ]; then
      ENOT_TURN_URLS="stun:$TURN_HOST:3478,turn:$TURN_HOST:3478?transport=udp,turn:$TURN_HOST:3478?transport=tcp"
    fi
    if [ -z "${ENOT_TURN_USERNAME:-}" ]; then
      ENOT_TURN_USERNAME="2000000000"
    fi
    if [ -z "${ENOT_TURN_PASSWORD:-}" ]; then
      ENOT_TURN_PASSWORD="$(
        ENOT_TURN_USERNAME="$ENOT_TURN_USERNAME" node -e '
          const c = require("node:crypto");
          process.stdout.write(
            c.createHmac("sha1", process.env.ENOT_TURN_SECRET)
              .update(process.env.ENOT_TURN_USERNAME)
              .digest("base64"));
        '
      )"
    fi
    # Тот же гейт по ENOT_TURN_TLS_PORT (см. ветку DOMAIN выше)
    if [ -n "${ENOT_TURN_TLS_PORT:-}" ]; then
      ENOT_TURN_TLS_HOST="${ENOT_TURN_TLS_HOST:-$TURN_HOST}"
    fi
  else
    echo "ENOTDESK: ни DOMAIN, ни адрес в ENOT_PUBLIC_URL не заданы — TURN клиенту не отдан (нужен публичный адрес); coturn запущен, но простаивает." >&2
  fi
fi

# ENOT_TURN_SECRET пробрасывается серверу как есть (эфемерные TURN-креды):
# compose кладёт его в окружение контейнера, здесь — только явный export.
export ENOT_PUBLIC_URL ENOT_TURN_URLS ENOT_TURN_USERNAME ENOT_TURN_PASSWORD ENOT_TURN_SECRET
export ENOT_TURN_TLS_PORT ENOT_TURN_TLS_HOST
exec "$@"
