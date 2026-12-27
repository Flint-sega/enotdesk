# build/

Конфигурация сборки клиента.

- `electron-builder.yml` — единственное место параметров упаковки: `directories.output: dist` (корень проекта).
- `files` — только рантайм: `client/**` (без `client/test/**`), `assets/mascot-app.webp`, `assets/mascot-mini.webp`, `assets/icon.png` (иконка Linux-ярлыка) и `package.json`, плюс срез koffi. Продовые зависимости (`koffi`, `ws`, `electron-updater`) electron-builder докладывает сам; почтовые зависимости хаба исключены. Остальные картинки `assets/` (иконки упаковщика, `mascot-site.*`, `mascot-hero.webp`, svg-логотипы, шрифты) в asar не попадают — их раздаёт сервер по `/brand/…`.
- `compression: maximum` и `electronLanguages: [ru, en-US]` — языковые ресурсы Electron обрезаны до двух (вместо ~55 `*.lproj`); только полные теги — голое `en` не совпадает ни с одним pak-файлом, и рендерер Windows без языкового пака падает.
- `asarUnpack` — только `node_modules/koffi/**` и `node_modules/@koromix/**` (нативная библиотека грузится с диска; `scripts/prepare-arch-deps.mjs` подкладывает нужный платформенный срез и проверяет SHA-512 по `package-lock.json`).
- Иконки — из `assets/`, цели (ADR 0043 — единые установщики на ОС, без портативных сборок):
  - **macOS:** универсальный `EnotDesk-mac-universal.dmg` (`arm64` + `x64`, `identity: null` — без подписи);
  - **Windows 10/11:** единый бутстраппер `EnotDesk-Setup.exe` (сам определяет `x64`/`x86` и скачивает подписанный SHA-256 `EnotDesk-win-{x64,ia32}-payload.exe` + `latest.yml`);
  - **Linux:** единый установщик `EnotDesk-linux-setup.sh` + архив `EnotDesk-linux-x64-payload.tar.gz`.

Запуск из корня проекта:

```
npm run pack:mac    # prepare-arch-deps mac-universal + electron-builder --mac (universal DMG)
npm run pack:win    # x64 + ia32 NSIS payload'ы + единый бутстраппер EnotDesk-Setup.exe
npm run pack:linux  # linux-unpacked → tar.gz payload + EnotDesk-linux-setup.sh
```

Результат — в корневом `dist/` (например `dist/EnotDesk-Setup.exe`, `dist/EnotDesk-mac-universal.dmg`, `dist/EnotDesk-linux-setup.sh` и `dist/EnotDesk-install-manifest.json`). Поле `build` из `package.json` удалено: все параметры живут здесь. Фактические размеры и замеры старта — в [`docs/BUILD.md`](../docs/BUILD.md).
