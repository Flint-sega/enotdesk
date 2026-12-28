@echo off
REM ============================================================
REM EnotDesk agent - service install (Windows 10+/Server 2019+)
REM Запускать из cmd с правами администратора.
REM Сначала заполните переменные ниже (APP_EXE обязателен).
REM ============================================================
REM Ручной путь установки. В клиенте есть тот же сценарий кнопкой
REM «Машина (постоянный доступ)» в Настройках — там setup.exe скачивается
REM из релиза, код регистрации вводится в интерфейсе, служба ставится
REM отложенным автостартом (ADR 0029).
setlocal

REM --- Параметры (проверьте и при необходимости поправьте) ---
REM Путь к исполняемому файлу агента (распакованная сборка клиента).
set "APP_EXE=C:\Program Files\EnotDesk\EnotDesk.exe"
REM Адрес сервера EnotDesk (обязателен).
set "SERVER_URL=https://enotdesk.example.com"
REM Имя машины в списке (по умолчанию - имя компьютера).
set "AGENT_NAME=%COMPUTERNAME%"
REM Имя службы Windows.
set "SVC_NAME=EnotDeskAgent"
set "SYS32=%SystemRoot%\System32"
set "PS_EXE=%SYS32%\WindowsPowerShell\v1.0\powershell.exe"

if not exist "%APP_EXE%" (
  echo [ошибка] не найден %APP_EXE% - укажите APP_EXE и повторите.
  exit /b 1
)
if "%SERVER_URL%"=="" (
  echo [ошибка] задайте SERVER_URL - адрес вашего сервера EnotDesk.
  exit /b 1
)

REM --- Настройки агента пишутся в профиль LocalSystem, потому что
REM --- службу запускает SCM от имени LocalSystem, а не текущего админа.
REM --- WriteAllText (в отличие от Set-Content -Encoding UTF8 в PowerShell 5.1)
REM --- пишет UTF-8 БЕЗ BOM: JSON.parse клиента падает на BOM-файле (ревью 28.09).
REM --- allowInsecureHttp обязателен для http://-адресов: без него клиент считает
REM --- такой serverUrl невалидным и молча сбрасывается на дефолт 127.0.0.1:8080
REM --- (живой прогон идемпотентности 15.10: агент после bat уходил в ECONNREFUSED).
set "AGENT_PROFILE=%SystemRoot%\System32\config\systemprofile\AppData\Roaming\EnotDesk\agent"
"%PS_EXE%" -NoProfile -Command "$d='%AGENT_PROFILE%'; $u='%SERVER_URL%'; New-Item -ItemType Directory -Force -Path $d | Out-Null; [System.IO.File]::WriteAllText((Join-Path $d 'settings.json'), (@{serverUrl=$u; allowInsecureHttp=($u -like 'http://*')} | ConvertTo-Json) + [Environment]::NewLine); & '%SYS32%\icacls.exe' $d /L /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' /grant '*S-1-5-32-544:(OI)(CI)F' | Out-Null; exit $LASTEXITCODE"
REM Права выдаются по well-known SID (SYSTEM=*S-1-5-18, Администраторы=*S-1-5-32-544):
REM имена групп локализованы — на русской Windows 'Administrators' не резолвится
REM (живой сеанс 28.09: «Сопоставление между именами и SID не было произведено»).
REM exit $LASTEXITCODE в конце обязателен: без него код выхода powershell.exe
REM определяется успешным Out-Null, а не провалившимся icacls (ревью 28.09).
if errorlevel 1 (
  echo [ошибка] не удалось записать settings.json в %AGENT_PROFILE%.
  exit /b 1
)

REM --- Создание/обновление службы. Идемпотентно:
REM --- повторный запуск по существующей службе ОБНОВЛЯЕТ конфиг (апгрейд
REM --- бинарников), а не падает на «already exists» (наблюдение 01.10:
REM --- апгрейд оставлял службу Stopped, т.к. create падал и до start
REM --- дело не доходило). Старт отложенный (delayed-auto): на холодной
REM --- загрузке SCM-таймаут старта не лечится failure-действиями, а
REM --- отложенный старт уходит от пикового шторма диска (ADR 0029; живой
REM --- случай 08.10: агент ВМ102 не поднялся после ребута, 7009).
"%SYS32%\sc.exe" query "%SVC_NAME%" >nul 2>&1
if errorlevel 1 (
  "%SYS32%\sc.exe" create "%SVC_NAME%" binPath= "\"%APP_EXE%\"" start= delayed-auto obj= LocalSystem DisplayName= "EnotDesk Agent"
  if errorlevel 1 goto :fail
) else (
  "%SYS32%\sc.exe" config "%SVC_NAME%" binPath= "\"%APP_EXE%\"" start= delayed-auto obj= LocalSystem DisplayName= "EnotDesk Agent"
  if errorlevel 1 goto :fail
)
"%SYS32%\sc.exe" description "%SVC_NAME%" "EnotDesk: unattended agent. Auto-registers on the EnotDesk server, waits for operator claims. No window by design; managed via this service (see docs/AGENT.md)."
if errorlevel 1 goto :fail

REM --- Переменные окружения для процесса службы. EDESK_AGENT_SVC=1 включает
REM --- родительский SCM-режим (win-service.mjs): служебный процесс сам отвечает
REM --- диспетчеру служб (StartServiceCtrlDispatcher) и держит живым дочерний
REM --- агент; без него SCM убивает процесс по 1053 (дефект №4, сеанс 28.09).
REM --- Пишем ОБА значения: Environment читает сам services.exe (нативный
REM --- механизм SCM), AppEnvironment оставлен для совместимости с обёртками
REM --- srvany/nssm и старой документацией (ревью 28.09: AppEnvironment SCM
REM --- не читает — раньше из-за этого переменные до процесса не доходили).
REM --- Разделитель строк в REG_MULTI_SZ - \0.
"%SYS32%\reg.exe" add "HKLM\SYSTEM\CurrentControlSet\Services\%SVC_NAME%" /v Environment /t REG_MULTI_SZ /d "EDESK_AGENT=1\0EDESK_AGENT_NAME=%AGENT_NAME%\0EDESK_AGENT_SVC=1" /f
if errorlevel 1 goto :fail
"%SYS32%\reg.exe" add "HKLM\SYSTEM\CurrentControlSet\Services\%SVC_NAME%" /v AppEnvironment /t REG_MULTI_SZ /d "EDESK_AGENT=1\0EDESK_AGENT_NAME=%AGENT_NAME%\0EDESK_AGENT_SVC=1" /f
if errorlevel 1 goto :fail

REM --- Автоперезапуск при сбое: 5с, 10с, затем каждые 30с в течение суток ---
"%SYS32%\sc.exe" failure "%SVC_NAME%" reset= 86400 actions= restart/5000/restart/10000/restart/30000
if errorlevel 1 goto :fail

REM --- Гарантированный старт (и рестарт при апгрейде: новые файлы подхватит
REM --- только новый процесс). Остановка перед стартом — только если бежит.
REM --- Состояние проверяем через PowerShell .Status: enum-значение 'Running'
REM --- локаль-независимо (вывод sc.exe локализован: ru-RU печатает «РАБОТАЕТ»,
REM --- слова RUNNING там нет — ревью v0.5). Start-Sleep вместо timeout.exe:
REM --- timeout отказывает при перенаправленном stdin (WinRM/schtasks).
"%PS_EXE%" -NoProfile -Command "if ((Get-Service -Name '%SVC_NAME%' -ErrorAction SilentlyContinue).Status -eq 'Running') { exit 0 } else { exit 1 }"
if errorlevel 1 goto :ensure-started
"%SYS32%\sc.exe" stop "%SVC_NAME%" >nul 2>&1
set WAITN=0
:wait-stop-loop
"%PS_EXE%" -NoProfile -Command "Start-Sleep -Seconds 2"
"%PS_EXE%" -NoProfile -Command "if ((Get-Service -Name '%SVC_NAME%' -ErrorAction SilentlyContinue).Status -eq 'Running') { exit 0 } else { exit 1 }"
if errorlevel 1 goto :ensure-started
set /a WAITN=%WAITN%+1
if %WAITN% lss 10 goto :wait-stop-loop
echo [предупреждение] служба не остановилась за 20 с - продолжаем со стартом поверх.
:ensure-started
"%SYS32%\sc.exe" start "%SVC_NAME%"
if errorlevel 1 (
  REM 1056 = служба уже работает (гонка STOP_PENDING) — это не ошибка установки;
  REM проверяем через PowerShell .Status (локаль-независимо: на русской Windows sc.exe пишет «РАБОТАЕТ»).
  "%PS_EXE%" -NoProfile -Command "if ((Get-Service -Name '%SVC_NAME%' -ErrorAction SilentlyContinue).Status -eq 'Running') { exit 0 } else { exit 1 }"
  if errorlevel 1 (
    echo [ошибка] служба создана, но не запустилась - см. Event Viewer ^(System^) и "sc query %SVC_NAME%".
    exit /b 1
  )
  echo [информация] служба уже запущена - продолжаем.
)
echo.
echo Готово. Служба %SVC_NAME% создана/обновлена и запущена (start= delayed-auto).
echo Повторный запуск скрипта безопасен: конфиг обновляется, служба перезапускается.
echo Логи в v1 не пишутся на диск (см. docs/AGENT.md, раздел "Логи").
echo Регистрация машины проверяется на сервере: список машин / journal-стиль диагностики -
REM Диагностика: остановите службу и запустите в консоли:
REM   set EDESK_AGENT=1 && set EDESK_AGENT_NAME=%AGENT_NAME% && "%APP_EXE%"
exit /b 0

:fail
echo [ошибка] команда завершилась с ошибкой (нужны права администратора?).
exit /b 1
