@echo off
rem ================================================================
rem  EnotDesk service DIAG (W-U2): enables the file log of the
rem  service parent/child, restarts EnotDeskAgent and collects state.
rem  Run AS ADMINISTRATOR. Then send svc-diag.log to support.
rem  To DISABLE diag collection later, run:  windows-diag.bat off
rem ================================================================
setlocal EnableExtensions
set "SYS32=%SystemRoot%\System32"
set "PS_EXE=%SYS32%\WindowsPowerShell\v1.0\powershell.exe"
set "ENOT_DIR=%ProgramData%\EnotDesk"

rem "off" turns diag collection off (marker removed, log stays for support)
if /i "%~1"=="off" (
  "%SYS32%\fltmc.exe" >nul 2>&1
  if errorlevel 1 (
    echo [error] Run this script AS ADMINISTRATOR - nothing was changed.
    pause
    exit /b 1
  )
  "%PS_EXE%" -NoProfile -Command "$d=$env:ProgramData+'\EnotDesk'; $f=$d+'\svc-diag.enabled'; foreach ($p in @($d,$f)) { if (Test-Path -LiteralPath $p) { $it=Get-Item -LiteralPath $p -Force; if (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 2 } } }; if (Test-Path -LiteralPath $f) { [IO.File]::Delete($f) }"
  if errorlevel 1 (
    echo [error] %ENOT_DIR% or marker is unsafe or could not be removed.
    pause
    exit /b 1
  )
  echo [off] diag collection disabled: marker %ENOT_DIR%\svc-diag.enabled removed.
  echo        Old log kept at %ENOT_DIR%\svc-diag.log - delete it if not needed.
  pause
  exit /b 0
)

rem Administrator rights are REQUIRED (service restart + marker in ProgramData):
rem without them every step below fails silently and the report misleads support.
rem fltmc, not "net session": the latter false-negatives an admin when the
rem Server (LanmanServer) service is stopped on hardened machines.
"%SYS32%\fltmc.exe" >nul 2>&1
if errorlevel 1 (
  echo [error] Run this script AS ADMINISTRATOR - nothing was changed.
  echo         To just disable diag: run as admin:  windows-diag.bat off
  pause
  exit /b 1
)

rem P1-9: take ownership + lock ACL FIRST (/setowner + /inheritance:r + /L), THEN
rem verify ReparsePoint and create svc-diag.enabled atomically (CreateNew) — fails closed on errorlevel 1.
if not exist "%ENOT_DIR%" mkdir "%ENOT_DIR%"
"%SYS32%\icacls.exe" "%ENOT_DIR%" /L /setowner "*S-1-5-18" /Q >nul 2>&1
if errorlevel 1 (
  echo [error] cannot take ownership of %ENOT_DIR% - check permissions.
  pause
  exit /b 1
)
"%SYS32%\icacls.exe" "%ENOT_DIR%" /L /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(RX)" /Q >nul 2>&1
if errorlevel 1 (
  echo [error] cannot secure %ENOT_DIR% - check permissions.
  pause
  exit /b 1
)

echo [1/4] Enabling diag log marker...
"%PS_EXE%" -NoProfile -Command "$ErrorActionPreference='Stop'; $d=$env:ProgramData+'\EnotDesk'; $f=$d+'\svc-diag.enabled'; $it=Get-Item -LiteralPath $d -Force; if (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $it.PSIsContainer) { exit 2 }; if (Test-Path -LiteralPath $f) { $fit=Get-Item -LiteralPath $f -Force; if (($fit.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $fit.PSIsContainer) { exit 3 }; [IO.File]::Delete($f) }; $fs=[IO.File]::Open($f,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None); $fs.Close()"
if errorlevel 1 (
  echo [error] %ENOT_DIR% or marker failed safety check - refusing to write.
  pause
  exit /b 1
)
"%SYS32%\icacls.exe" "%ENOT_DIR%\svc-diag.enabled" /L /inheritance:r /grant:r "*S-1-5-18:F" "*S-1-5-32-544:F" /Q >nul 2>&1
echo       marker: %ENOT_DIR%\svc-diag.enabled

echo [2/4] Restarting EnotDeskAgent service...
"%SYS32%\net.exe" stop EnotDeskAgent >nul 2>&1
"%SYS32%\timeout.exe" /t 2 /nobreak >nul
"%SYS32%\net.exe" start EnotDeskAgent
if errorlevel 1 echo [warn] service did not start - see the error above, state is collected below anyway
echo       waiting 12 s for the service to settle...
"%SYS32%\timeout.exe" /t 12 /nobreak >nul

echo [3/4] Service state:
rem no findstr on sc qc field labels: they are localized on non-English Windows
rem and the filter silently produced an empty section (review v0.4.6)
"%SYS32%\sc.exe" query EnotDeskAgent
"%SYS32%\sc.exe" qc EnotDeskAgent

echo [4/4] Recent Service Control Manager events:
"%SYS32%\wevtutil.exe" qe System /q:"*[System[Provider[@Name='Service Control Manager']]]" /c:8 /rd:true /f:text 2>nul

echo.
echo ------- diag log tail (%ENOT_DIR%\svc-diag.log) -------
if exist "%ENOT_DIR%\svc-diag.log" (
  "%PS_EXE%" -NoProfile -Command "$p=$env:ProgramData+'\EnotDesk\svc-diag.log'; $it=Get-Item -LiteralPath $p -Force; if (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) { Get-Content -LiteralPath $p -Tail 60 }"
  echo.
  echo Done. Send this file to support: %ENOT_DIR%\svc-diag.log
) else (
  echo log file not created. If "sc query" above shows RUNNING, the service was
  echo not restarted by this script ^(no admin rights or start failed^) - the log
  echo is only written on service start.
)
echo -----------------------------------------------------
echo When the ticket is closed, disable diag:  windows-diag.bat off
pause
