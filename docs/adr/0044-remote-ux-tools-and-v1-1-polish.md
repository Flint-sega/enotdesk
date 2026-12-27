# ADR 0044: Инструменты удалённой работы, самодиагностика и закрытие хвостов 1.0 (релиз 1.1.0)

- **Статус:** Принято
- **Дата:** 2026-12-27
- **Версия:** 1.1.0

## Контекст

После выпуска единых установщиков (ADR 0043) и двухтемного разделённого интерфейса (ADR 0042)
в релизе 1.0 оставался ряд технических хвостов (`artifact-smoke.yml` на macOS после перехода на
universal, устаревшие упоминания AppImage/portable/zip в документации, 5 пунктов надёжности P3
из `docs/ACCEPTANCE-1.0.md` и 3 предупреждения компилятора Rust в `helper/video`).
Одновременно выделились 4 высокоценных улучшения повседневной работы в удалённом сеансе.

## Решение

### 1. Интерактивная указка и рисование на экране (Whiteboard / Laser)
- Добавлен общий чистый протокол `client/lib/annotate.mjs` (без Node-импортов, добавлен в
  `OPERATOR_ASSETS`), работающий поверх существующего DataChannel `input` без расширения серверного
  relay (`type: 'annotate'`, действия `laser` / `draw` / `clear`, allowlist из 4 цветов, координаты `[0, 1]`,
  rate-limiter ≤ 60 событий/с на оператора, автозатухание штрихов за 4 с).
- На стороне оператора (`/operator`) слой `<canvas id="annotate-canvas">` поверх `<video>` перехватывает
  указатель при включённом режиме указки/маркера (клики в удалённую ОС не уходят; `Esc` выключает режим).
- На стороне хоста (`client/main.mjs`) создан изолированный прозрачный click-through `BrowserWindow`
  (`client/renderer/annotate-overlay.*`, `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`,
  CSP без `'unsafe-inline'`, `setIgnoreMouseEvents(true)`, `focusable: false`), привязанный строго к
  логическим DIP-границам активного монитора.
- **Ключевые свойства безопасности и UX:**
  - Работает даже в режиме «Только смотреть», на Linux Wayland и на macOS без Accessibility (инъекция
    ввода не требуется).
  - Открывается строго при `gate.isOpen()` и немедленно очищается/скрывается при паузе трансляции
    («Скрыть экран»), завершении сеанса или затухании всех штрихов (`enot:annotate-idle`).
  - Unattended-агенты честно отвечают `{ type: 'action-result', action: 'annotate', ok: false, reason: 'annotate-unsupported' }`.

### 2. Multi-file Drag-and-Drop и двусторонний буфер обмена (с сохранением SEC-002)
- В `/operator` добавлен полноценный Neon Emerald оверлей `#file-drop-overlay` (с подсчётом `dragDepth`
  без мерцания на дочерних узлах) и последовательная очередь до 10 файлов за один перенос (с проверкой
  `FILE_MAX` и сохранением обязательного подтверждения хоста «Принять / Отклонить»).
- На хосте добавлен опциональный OS-наблюдатель буфера обмена (`enot:clipWatch`, опрос `clipboard.readText()`
  раз в 1 с только при `gate.isOpen()` и включённой галочке синхронизации), защищённый от эхо-петли
  через `createClipEchoGuard()` в `client/lib/clipboard-sync.mjs`.
- На стороне оператора **полностью сохранён инвариант SEC-002** (`navigator.clipboard.writeText` — ровно
  одна точка в явном клике `#btn-op-clip-paste`): добавлены безопасное текстовое превью (`textContent`),
  быстрая кнопка в HUD, а также отправка своего буфера на удалённый ПК в 1 клик (`readText` + ручное поле).

### 3. Прокачка переключателя мониторов
- В `client/main.mjs` добавлено отслеживание hotplug дисплеев (`display-added`, `display-removed`,
  `display-metrics-changed`) с автообновлением границ оверлея и рассылкой `displays-list` операторам.
- В метаданные `displays-list` добавлены разрешение и признак основного монитора; у оператора добавлены
  `aria-pressed`, блокировка повторных кликов на время переключения и горячие клавиши `Alt+1..9`.

### 4. Самодиагностика подключения и безопасный экспорт отчёта
- Создан чистый модуль `client/lib/diagnostics.mjs` с обязательным маскированием токенов, паролей,
  заголовков `Authorization`/`Cookie` и deep-link секретов (`maskDiagnosticsText`).
- В окне «Настройки» добавлена проверка в 1 клик (`enot:runDiagnostics`: HTTP `/api/v1/health`,
  WS handshake `/signal`, статус STUN/TURN без раскрытия кредов, права ОС, хвост `enotdesk-boot.log`)
  и экспорт в буфер или `.txt` (атомарная запись `0600`).

### 5. Закрытие технических хвостов 1.0
- `web/input-source.mjs`: автоматический сброс зажатых клавиш и кнопок мыши при `window.blur` и `visibilitychange`.
- `client/main.mjs`: атомарная запись `agent-token.json` (`tmp` + `renameSync`) и харденинг `chatWidgetWin` (`will-navigate`, `setWindowOpenHandler`, `render-process-gone`).
- `client/agent-service/windows-install.bat`: локаль-независимая проверка статуса службы через PowerShell `Get-Service`.
- `Dockerfile`: `chmod -R a+rX /app && chmod a+rx /entrypoint.sh` для сборок под строгим `umask 077`.
- `helper/video/src/{win.rs,main.rs}`: устранены все 3 предупреждения компилятора Rust.
- `.github/workflows/artifact-smoke.yml`, `build/README.md`, `client/agent-service/linux.md`, `docs/AGENT.md`,
  `docs/SERVER.md`, `docs/guides/server-admin.md`: приведены к единым установщикам ADR 0043.

## Последствия
- Никаких новых runtime-зависимостей не добавлено; пины зависимостей не изменились.
- Инварианты безопасности (`SEC-002`, `contextIsolation/sandbox`, `gate.isOpen()`, маскирование логов)
  покрыты автотестами.
