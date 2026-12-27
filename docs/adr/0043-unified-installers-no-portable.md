# ADR 0043: Единые установщики на ОС с автоопределением архитектуры (без портативных версий)

- **Статус:** Принято
- **Дата:** 2026-12-27

## Контекст

До версии 1.1 пользователь на странице `/downloads` и в релизах GitHub видел 5 разных файлов (`EnotDesk-win-x64.exe`, `EnotDesk-win-x64-setup.exe`, `EnotDesk-mac-arm64.dmg`, `EnotDesk-mac-arm64.zip`, `EnotDesk-linux-x86_64.AppImage`):
- выбор между портативным файлом и установщиком путал обычных пользователей;
- портативная сборка Windows каждый раз распаковывалась 12–24 секунды во временную папку, не поддерживала автообновление и создавала проблемы с протоколом `enotdesk://` и ACL видеохелпера;
- не было единого установщика для 64- и 32-битной Windows и универсального `.dmg` для Apple Silicon + Intel Mac;
- Linux `AppImage` требовал `libfuse2` на Ubuntu 24.04 / Debian 13 / Astra.

## Технические ограничения Electron

1. **Windows 32-bit (`ia32`):** Electron `44.9.3` прекратил выпуск `win32-ia32` сборок. Последняя актуальная ветка с поддержкой 32-битной Windows 10/11 — **Electron `43.10.1`**.
2. **Windows 7 / 8 / 8.1:** Electron `23+` (Chromium `110+`) физически не запускается на Windows 7. Последняя версия с поддержкой Windows 7 — EOL Electron `22.3.27` (Chromium 108, без патчей безопасности с октября 2023 года). Принято решение **не включать Windows 7**: установщик честно сообщает о требовании Windows 10/11, при этом формат манифеста остаётся расширяемым.
3. **Нативные модули `koffi 3.3.3`:** npm ставит optionalDependency `@koromix/koffi-<os>-<arch>` только под архитектуру хоста сборки. Для универсального macOS `.dmg` и dual-arch Windows требуется явная подготовка обоих пакетов (`scripts/prepare-arch-deps.mjs`) и их распаковка через `asarUnpack: node_modules/@koromix/**`.

## Решение

Убираем все портативные сборки (`win portable`, `mac zip`, `linux AppImage`). Пользователь получает **ровно один установщик на ОС**:

1. **Windows 10/11 (`x64` и `x32`) — `EnotDesk-Setup.exe` (~2–3 МБ):**
   - Компактный 32-битный NSIS-установщик (`build/unified-setup.nsi`, `ManifestSupportedOS all`, `Unicode True`).
   - Проверяет ОС (`Windows 10/11`, иначе честное сообщение и выход с кодом `10`), определяет архитектуру (`RunningX64` → `win-x64`, иначе `win-ia32`).
   - Поддерживает офлайн-режим (`/LOCAL=<путь>` или файл `EnotDesk-win-<arch>-payload.exe` рядом с `EnotDesk-Setup.exe`) и тихий режим `/S` (совместим с `electron-updater` и ИТ-развёртыванием).
   - В онлайн-режиме загружает `EnotDesk-install-manifest.json` с вшитого сервера (`/api/v1/downloads-files/`, фолбэк — GitHub Releases), проверяет строгое совпадение имени файла с ожидаемым `EnotDesk-win-{x64|ia32}-payload.exe` и валидный 64-hex `sha256`, скачивает payload (`EnotDesk-win-x64-payload.exe` на Electron `44.9.3` или `EnotDesk-win-ia32-payload.exe` на Electron `43.10.1`), проверяет целостность через `$SYSDIR\certutil.exe` (fail-closed) и запускает внутренний NSIS-установщик со всеми хуками `build/installer.nsh` (служба `EnotDeskAgent`, `enotdesk://`, очистка кэша).
   - Единый фид `latest.yml` указывает на `EnotDesk-Setup.exe`, поэтому автообновление работает одинаково на `x64` и `ia32`.

2. **macOS (`arm64` + `x64`) — `EnotDesk-mac-universal.dmg`:**
   - Собирается через `electron-builder` (`arch: [universal]`) и `@electron/universal` (`lipo`) из `darwin-arm64` и `darwin-x64` на Electron `44.9.3`.
   - `scripts/build-mac-unified.mjs` гарантирует наличие обоих `@koromix/koffi-darwin-{arm64,x64}` и проверяет `lipo -archs` (`x86_64` и `arm64`).
   - `build/mac-self-sign.cjs` пропускает временные каталоги `*-temp` и подписывает финальный объединённый `EnotDesk.app`.

3. **Linux (любой дистрибутив) — `EnotDesk-linux-setup.sh`:**
   - Генерируется из `scripts/linux-setup.sh.in` (`scripts/build-linux-unified.mjs`), работает на всех популярных дистрибутивах без `AppImage` и FUSE.
   - Определяет `uname -m` (`x86_64` → `linux-x64`, `aarch64` → `linux-arm64`) и режим (root → `/opt/enotdesk`, обычный пользователь → `~/.local/lib/enotdesk`).
   - Загружает `EnotDesk-install-manifest.json` (сервер → фолбэк GitHub Releases → локальный `tar.gz` рядом), строго проверяет имя и `SHA-256` (fail-closed), устанавливает бинарник, обёртку `enotdesk` с выбором `--ozone-platform=x11|headless`, `.desktop`, `enotdesk://`, скрипт `enotdesk-uninstall` и аккуратно перезапускает `enotdesk-agent` при обновлении.

4. **Раздача на сервере (`/downloads` и `/api/v1/downloads-files/`):**
   - `server/app.mjs` разделяет файлы в `ENOT_DIST_DIR` на пользовательские установщики (`role: 'installer'`) и служебные (`payload`, `manifest`, `feed`).
   - Страница `/downloads`, `/api/v1/downloads` и витрина GitHub Pages показывают **только 3 установщика**; payload-пакеты, `EnotDesk-install-manifest.json` и `latest.yml` раздаются по `/api/v1/downloads-files/:name` с поддержкой `Range`, `ETag` и `HEAD`.

## Последствия

- **Плюсы:** нулевая путаница при скачивании (1 файл на ОС), ~2 МБ первичный файл Windows вместо ~100–350 МБ, нативная работа на Apple Silicon + Intel Mac и x64 + x32 Windows 10/11, нет проблем FUSE на Linux, единый канал автообновления `latest.yml`, строгая проверка SHA-256.
- **Компромиссы:** онлайн-установщики Windows и Linux требуют интернета (при отсутствии интернета работает офлайн-режим, если положить payload рядом); `EnotDesk-mac-universal.dmg` весит ~210–230 МБ из-за двух фреймворков Electron внутри; Windows 7 не поддерживается.
