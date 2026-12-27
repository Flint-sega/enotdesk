# EnotDesk server image — multi-stage, только сервер (клиент/Electron не нужен).
# Сборка: docker build -t enotdesk-server .   (обычно через compose.yaml, см. docker/README.md)

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Рантайм-зависимости сервера (ws, koffi); devDeps (electron и пр.) в образ не попадают.
RUN npm ci --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
# Hub (тикет-система) идёт тем же образом, своим сервисом compose (profile hub)
COPY hub ./hub
# Серверные страницы и браузерный оператор: /operator читает ../web/operator.html,
# статика оператора — allowlist OPERATOR_ASSETS (client/lib, client/renderer/{dom,state}),
# словари client/locales, /brand/* — из assets (BRAND_FILES + шрифты self-host).
# Волна A (100%): раньше web/assets/renderer не копировались → /operator 500 в docker.
COPY client/lib ./client/lib
COPY client/renderer ./client/renderer
COPY client/locales ./client/locales
COPY web ./web
COPY assets ./assets
# Оболочка запуска: вычисляет ENOT_PUBLIC_URL и TURN-креденшелы из DOMAIN/TURN_SECRET
COPY docker/enotdesk/entrypoint.sh /entrypoint.sh

# Данные (БД + каталог сборок) живут в volume'ах, смонтированных на /data.
# chmod -R a+rX гарантирует читаемость для пользователя node даже если образ
# собирали на хосте со строгим umask 077.
RUN mkdir -p /data/dist \
    && chmod -R a+rX /app \
    && chmod a+rx /entrypoint.sh \
    && chown -R node:node /data /app
USER node

ENV ENOT_HOST=0.0.0.0 \
    ENOT_PORT=8080 \
    ENOT_DB=/data/enotdesk.db \
    ENOT_DIST_DIR=/data/dist
VOLUME ["/data"]
EXPOSE 8080

ENTRYPOINT ["sh", "/entrypoint.sh"]
CMD ["node", "server/main.mjs"]
