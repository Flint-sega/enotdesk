# EnotDesk: сборка клиента

Клиент EnotDesk поставляется **только в виде единых установщиков** — по одному файлу на ОС, без портативных версий (ADR 0043). Артефакты складываются в `dist/` и отдаются сервером на странице `/downloads` (пользователю показываются только 3 установщика; внутренние payload-пакеты и `EnotDesk-install-manifest.json` раздаются по `/api/v1/downloads-files/`).

## Структура

```
build/electron-builder.yml   параметры упаковки (единое место)
build/installer.nsh          хуки Windows NSIS: служба EnotDeskAgent, enotdesk://, обновление/удаление
build/unified-setup.nsi      единый умный установщик Windows 10/11 (x64 + ia32, SHA-256)
build/mac-self-sign.cjs      afterPack-подпись финального universal EnotDesk.app (ADR 0037)
scripts/linux-setup.sh.in    шаблон универсального установщика Linux
scripts/build-{win,mac,linux}-unified.mjs  оркестраторы сборок по ОС
scripts/prepare-arch-deps.mjs подготовка cross-arch пакетов @koromix/koffi-*
scripts/make-install-manifest.mjs генерация EnotDesk-install-manifest.json и latest.yml
client/                      исходники клиента: main.mjs, preload.cjs, lib/, renderer/, test/
assets/                      маскоты, иконки (icon.* — для упаковщика), шрифты Inter
dist/                        результаты сборки
```

Внутрь `app.asar` попадают только `client/**` без `client/test/**`, рантайм-ассеты, `package.json` и продовые зависимости клиента (`koffi`, `ws`, `electron-updater`). Нативные бинарники `koffi` и `@koromix/**` распакованы (`asarUnpack`).

## Общие требования

- Node.js ≥ 24.12 и npm (`node -v`).
- `npm ci` из корня репозитория — ставит `electron` 44.9.3 и `electron-builder` 26.15.3 по lockfile.
- Сборка выполняется на целевой ОС: macOS — на macOS, Windows — на Windows (с Rust `x86_64-pc-windows-msvc` + `i686-pc-windows-msvc` и NSIS `makensis`), Linux — на Linux.
- Иконки лежат в `assets/` (`icon.icns`/`icon.ico`/`icon.png`); `npm run icons` работает только на macOS.

## Сборка по ОС

| ОС | Команда | Пользовательский установщик | Внутренние артефакты (для онлайн-установщика) |
|---|---|---|---|
| **macOS** (Apple Silicon + Intel) | `npm run pack:mac` | `dist/EnotDesk-mac-universal.dmg` | — (всё внутри одного универсального `.dmg`) |
| **Windows 10/11** (`x64` + `ia32`) | `npm run pack:win` | `dist/EnotDesk-Setup.exe` (~2 МБ) | `EnotDesk-win-x64-payload.exe` (Electron 44.9.3), `EnotDesk-win-ia32-payload.exe` (Electron 43.10.1), `EnotDesk-install-manifest.json`, `latest.yml` |
| **Linux** (все дистрибутивы) | `npm run pack:linux` | `dist/EnotDesk-linux-setup.sh` (~12 КБ) | `EnotDesk-linux-x64-payload.tar.gz` (Electron 44.9.3), `EnotDesk-install-manifest.json` |

### Офлайн-установка (air-gapped / без интернета)

- **Windows:** положите `EnotDesk-win-x64-payload.exe` (или `ia32`) и `EnotDesk-install-manifest.json` в ту же папку, где лежит `EnotDesk-Setup.exe`, либо передайте `/LOCAL=<путь>`.
- **Linux:** положите `EnotDesk-linux-x64-payload.tar.gz` рядом с `EnotDesk-linux-setup.sh` или передайте `--local <путь>`.
- **macOS:** `EnotDesk-mac-universal.dmg` полностью автономен.

## Адрес сервера при сборке (`ENOT_BAKED_SERVER_URL`)

Адрес сервера вшивается в `package.json` внутри `app.asar` и одновременно становится основным источником пакетов для `EnotDesk-Setup.exe` и `EnotDesk-linux-setup.sh` (`<url>/api/v1/downloads-files/` с фолбэком на GitHub Releases):

```bash
export ENOT_BAKED_SERVER_URL=https://support.ruenot.site
npm run pack:mac    # или pack:win / pack:linux
```

Клиент при старте резолвит адрес сервера в строгом порядке (`client/lib/first-run.mjs`):
1. Сохранённый в `settings.json`.
2. Файл `enotdesk-server.txt` рядом с установленным исполняемым файлом (до 4 КБ).
3. Вшитый при сборке (`ENOT_BAKED_SERVER_URL`).
4. Дефолт `http://127.0.0.1:8080`.

## Подпись (ADR 0037: без покупных сертификатов)

- **macOS — собственный сертификат проекта.** Если в секретах репозитория заданы `MAC_SELF_SIGN_P12` и `MAC_SELF_SIGN_PASSWORD`, `release.yml` создаёт временный keychain, а хук `build/mac-self-sign.cjs` подписывает финальный объединённый universal `EnotDesk.app` до упаковки в `.dmg`; гейт проверяет `lipo -archs` и подпись внутри смонтированного `.dmg`.
- **Windows — без подписи** (SmartScreen → «Подробнее» → «Выполнить в любом случае»).

## CI

Релизы собирает `.github/workflows/release.yml` по тегу `v*` на раннерах macOS, Windows и Linux, после чего `release` job формирует единый `EnotDesk-install-manifest.json`, `checksums-sha256.txt` и `latest.yml`. Пре-сборка Windows без публикации — `.github/workflows/build-pre.yml`.
