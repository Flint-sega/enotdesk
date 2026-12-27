; EnotDesk: service lifecycle during install / update / uninstall.
; The EnotDeskAgent service keeps EnotDesk.exe (from the install dir) running
; around the clock, so:
;   - before copying files we stop it with `sc stop` -- a CLEAN stop: the SCM
;     treats it as intentional and does not restart the service mid-install.
;     Killing the process alone made the SCM relaunch the agent (failure
;     actions 5s/10s/30s) and race the installer for file locks (finding
;     10.10.2026: quit-install updates could fail on a slow disk);
;   - after copying we start it back up -- and if the service is missing
;     while the machine was enrolled (agent profile in the SYSTEM profile),
;     we re-create it: an update first runs the previous version's
;     uninstaller, which deletes the service (finding 10.10.2026);
;   - on uninstall we stop the agent and delete the service registration,
;     otherwise a service pointing into a deleted directory stays registered;
;     on UPDATE (--updated) the old uninstaller keeps it (stopped), so the
;     service Environment survives (22.10.2026). The heal above still covers
;     updates from versions whose uninstaller deleted the service.
; Hooks are the documented electron-builder extension points (installer.nsi,
; installSection.nsh, uninstaller.nsh). ASCII-only text: this file is compiled
; into both the installer and the uninstaller and input encoding is not
; guaranteed.
; External tools are always invoked by absolute path ($SYSDIR): nsExec hands the
; command line to CreateProcess, which resolves bare names against the caller's
; directory first -- an elevated installer launched from a user-writable folder
; (e.g. Downloads) must never execute a planted binary (security review
; 10.10.2026). nsExec does not expand %VAR%, so $SYSDIR (NSIS system-dir
; constant) is used; on x64 a 32-bit installer resolves it to SysWOW64, where
; sc.exe and taskkill.exe also exist.

!macro edStopAgentAndAwait
  Push $R0
  Push $R1
  nsExec::Exec "$SYSDIR\sc.exe stop EnotDeskAgent"
  Pop $R1
  nsExec::Exec "$SYSDIR\taskkill.exe /F /IM EnotDesk.exe /T"
  Pop $R1
  ; The video helper may outlive a killed agent (security review 22.10, P2-3)
  ; and would keep its exe in resources locked: stop it by name too.
  nsExec::Exec "$SYSDIR\taskkill.exe /F /IM enotdesk-video.exe /T"
  Pop $R1
  ; Wait until the exe is free (up to 30 x 500ms): sc stop is async, the
  ; service process may take a moment to exit. Probe = open the exe for
  ; write; for a running process that fails with a sharing violation.
  StrCpy $R0 0
ed_wait:
  IfFileExists "$INSTDIR\EnotDesk.exe" 0 ed_unlocked
  System::Call 'kernel32::CreateFile(t "$INSTDIR\EnotDesk.exe", i 1073741824, i 0, i 0, i 3, i 0, i 0) p.R1'
  System::Call 'kernel32::CloseHandle(p R1)'
  IntCmp $R1 -1 0 ed_unlocked ed_unlocked
  nsExec::Exec "$SYSDIR\taskkill.exe /F /IM EnotDesk.exe /T"
  Pop $R1
  Sleep 500
  IntOp $R0 $R0 + 1
  IntCmp $R0 30 ed_unlocked ed_wait ed_unlocked
ed_unlocked:
  Pop $R1
  Pop $R0
!macroend

!macro customInit
  DetailPrint "EnotDesk: stopping EnotDeskAgent service for the install"
  !insertmacro edStopAgentAndAwait
!macroend

!macro customInstall
  Push $R1
  Push $R2
  ; ADR 0029: the service is created by the client UI, not by the installer,
  ; so on a fresh install it does not exist (sc query returns 1060) -- skip.
  ; But an UPDATE over an enrolled machine arrives here AFTER the previous
  ; version's uninstaller ran (electron-builder executes it first), and that
  ; uninstaller deletes the service since v0.6.14 (customUnInstall below).
  ; Healing rule (live finding 10.10.2026: 0.6.14 -> 0.6.15 update left
  ; enrolled machines without the service): if the agent profile exists in
  ; the SYSTEM profile, the machine was enrolled via ADR 0029 -- re-create
  ; the service with the full registration config. A plain desktop install
  ; has no profile -> still no service. On 64-bit Windows, Sysnative reaches
  ; the real System32 from this 32-bit installer; on 32-bit Windows, System32
  ; is used directly (ADR 0043).
  ${If} ${RunningX64}
    IfFileExists "$WINDIR\Sysnative\config\systemprofile\AppData\Roaming\EnotDesk\agent\*.*" 0 ed_no_agent
  ${Else}
    IfFileExists "$WINDIR\System32\config\systemprofile\AppData\Roaming\EnotDesk\agent\*.*" 0 ed_no_agent
  ${EndIf}
  nsExec::Exec "$SYSDIR\sc.exe query EnotDeskAgent"
  Pop $R1
  IntCmp $R1 0 ed_agent_start ed_agent_recreate ed_agent_recreate
ed_agent_recreate:
  ; machine name goes to $R2: every nsExec below pops its exit code into $R1, which used
  ; to overwrite the name -- the service got EDESK_AGENT_NAME=0 (live check, VM, 24.10.2026)
  ReadRegStr $R2 HKLM "SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName" "ComputerName"
  nsExec::Exec "$SYSDIR\sc.exe create EnotDeskAgent binPath= $\"$INSTDIR\EnotDesk.exe$\" start= delayed-auto obj= LocalSystem DisplayName= $\"EnotDesk Agent$\""
  Pop $R1
  nsExec::Exec "$SYSDIR\sc.exe description EnotDeskAgent $\"EnotDesk: unattended agent. Auto-registers on the EnotDesk server, waits for operator claims. No window by design; managed via this service (see docs/AGENT.md).$\""
  Pop $R1
  nsExec::Exec '$SYSDIR\reg.exe add "HKLM\SYSTEM\CurrentControlSet\Services\EnotDeskAgent" /v Environment /t REG_MULTI_SZ /d "EDESK_AGENT=1\0EDESK_AGENT_NAME=$R2\0EDESK_AGENT_SVC=1" /f'
  Pop $R1
  nsExec::Exec '$SYSDIR\reg.exe add "HKLM\SYSTEM\CurrentControlSet\Services\EnotDeskAgent" /v AppEnvironment /t REG_MULTI_SZ /d "EDESK_AGENT=1\0EDESK_AGENT_NAME=$R2\0EDESK_AGENT_SVC=1" /f'
  Pop $R1
  nsExec::Exec "$SYSDIR\sc.exe failure EnotDeskAgent reset= 86400 actions= restart/5000/restart/10000/restart/30000"
  Pop $R1
ed_agent_start:
  nsExec::Exec "$SYSDIR\sc.exe start EnotDeskAgent"
  Pop $R1
ed_no_agent:
  ; enotdesk:// for every user right after install (live check A-10,
  ; 24.10.2026): electron-builder does not register protocols on Windows,
  ; the app did it only at its first window start (HKCU), so links from a
  ; silent install opened nothing. HKCU set by the app still wins per user.
  WriteRegStr HKLM "Software\Classes\enotdesk" "" "URL:EnotDesk Help"
  WriteRegStr HKLM "Software\Classes\enotdesk" "URL Protocol" ""
  WriteRegStr HKLM "Software\Classes\enotdesk\shell\open\command" "" '"$INSTDIR\EnotDesk.exe" "%1"'
  ; Drop any stale HKCU handler of the installing user (e.g. from an older
  ; installation in a moved directory) so HKLM takes effect cleanly; the app
  ; re-registers HKCU with a valid path at its next window start (A-10, 24.10).
  DeleteRegKey HKCU "Software\Classes\enotdesk"
  Pop $R2
  Pop $R1
!macroend

!macro customUnInstall
  Push $R0
  DetailPrint "EnotDesk: stopping and removing EnotDeskAgent service"
  nsExec::Exec "$SYSDIR\sc.exe stop EnotDeskAgent"
  Pop $R0
  nsExec::Exec "$SYSDIR\taskkill.exe /F /IM EnotDesk.exe /T"
  Pop $R0
  ; pause so the service exits before delete (sc stop is async)
  Sleep 1500
  ; UPDATE (the new installer runs this uninstaller with --updated): keep the
  ; service registration, only stopped -- its Environment (machine name,
  ; operator-set switches such as ENOT_VIDEO_ATTACH) survives, and
  ; customInstall simply starts it again. Live finding 22.10.2026: a silent
  ; update over an enrolled machine re-created the service with default
  ; Environment and dropped the switches. Real uninstall still deletes it.
  ${ifNot} ${isUpdated}
    nsExec::Exec "$SYSDIR\sc.exe delete EnotDeskAgent"
    Pop $R0
    ; Real uninstall (live check W-10, 24.10.2026): drop leftovers of the
    ; uninstalling user that only point at the removed program -- the
    ; enotdesk:// handlers (HKLM from customInstall, HKCU from the app; links would
    ; open a missing exe; a portable copy re-registers itself on its next
    ; start) and the electron-updater cache (~200 MB). Settings and the agent
    ; profile (machine token) stay, like remove-macos.sh without --purge-data;
    ; docs/guides/unattended.md lists them and how to remove them.
    DeleteRegKey HKCU "Software\Classes\enotdesk"
    DeleteRegKey HKLM "Software\Classes\enotdesk"
    RMDir /r "$PROFILE\AppData\Local\enotdesk-updater"
  ${endif}
!macroend