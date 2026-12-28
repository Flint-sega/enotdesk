; EnotDesk unified Windows installer (ADR 0043)
; Single compact executable for Windows 10/11 (x64 and ia32 / 32-bit):
;   1. Verifies Windows 10 or Windows 11 (honest error on Windows 7/8/8.1).
;   2. Detects CPU architecture (RunningX64 -> win-x64, else -> win-ia32).
;   3. Supports offline mode (/LOCAL=<file> verified against embedded SHA-256 or manifest).
;   4. Online mode downloads EnotDesk-install-manifest.json from the baked server
;      (/api/v1/downloads-files/) with full fallback to GitHub Releases (re-fetching
;      the manifest from fallback on any error or SHA-256 mismatch so stale mirrors
;      do not abort before fallback), validates strict filename allowlist,
;      manifest.version === APP_VERSION, and 64-hex SHA-256 (against embedded
;      build-time digest when baked), verifies payload via $SYSDIR\certutil.exe
;      (fail-closed), and launches the inner NSIS payload forwarding /S,
;      --updated, --force-run, and /D=<dir> (P0-2).
;
; Security invariants:
;   - External tools are invoked strictly by absolute $SYSDIR\... path.
;   - Payload filename MUST equal the exact expected EnotDesk-win-{x64|ia32}-payload.exe.
;   - SHA-256 mismatch deletes the downloaded file and aborts with exit code 12.
;   - HTTPS-only (--proto =https --proto-redir =https) for fallback always, and for
;     primary unless -DALLOW_HTTP_PRIMARY=1 is explicitly baked for local lab.
;   - Unauthenticated sibling payload+manifest auto-pickup in $EXEDIR is disabled
;     (offline installation requires explicit /LOCAL= and fails closed).

Unicode True
SetCompressor /SOLID lzma

!include "LogicLib.nsh"
!include "x64.nsh"
!include "WinVer.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif
!ifndef VI_VERSION
  !define VI_VERSION "1.0.0.0"
!endif
!ifndef PRIMARY_BASE_URL
  !define PRIMARY_BASE_URL ""
!endif
!ifndef FALLBACK_BASE_URL
  !define FALLBACK_BASE_URL "https://github.com/Flint-sega/enotdesk/releases/latest/download"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "..\dist\EnotDesk-Setup.exe"
!endif
!ifndef EXPECTED_SHA256_X64
  !define EXPECTED_SHA256_X64 ""
!endif
!ifndef EXPECTED_SHA256_IA32
  !define EXPECTED_SHA256_IA32 ""
!endif

Name "EnotDesk ${APP_VERSION}"
Caption "EnotDesk ${APP_VERSION} Setup"
OutFile "${OUT_FILE}"
Icon "..\assets\icon.ico"
RequestExecutionLevel admin
ManifestDPIAware true
ManifestSupportedOS all
ShowInstDetails show
AutoCloseWindow true
BrandingText "EnotDesk ${APP_VERSION}"

VIProductVersion "${VI_VERSION}"
VIAddVersionKey "ProductName" "EnotDesk"
VIAddVersionKey "FileDescription" "EnotDesk Unified Installer (Windows 10/11 x64 & x32)"
VIAddVersionKey "CompanyName" "EnotDesk"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "EnotDesk (AGPL-3.0)"

Page instfiles

Var TargetKey
Var ExpectedFile
Var ExpectedSha
Var RawParams
Var LocalPayload
Var LocalManifest
Var ServerOverride
Var PrimaryBase
Var PrimaryRc
Var ManifestPath
Var ManifestVer
Var ManifestFile
Var ManifestSha
Var PayloadPath
Var ComputedSha
Var LaunchArgs
Var ExitCode
Var IsRu
Var FlagUpdated
Var FlagForceRun

Function .onInit
  InitPluginsDir
  ; Detect Russian UI language (LANG_RUSSIAN = 0x19 = 25 -> primary lang mask 0x3FF)
  System::Call 'kernel32::GetUserDefaultUILanguage() i .r0'
  IntOp $0 $0 & 0x3FF
  ${If} $0 == 25
    StrCpy $IsRu "1"
  ${Else}
    StrCpy $IsRu "0"
  ${EndIf}
FunctionEnd

; Show error dialog unless running silent (/S), set exit code, and abort.
; Push: exitCode, messageEn, messageRu
Function FailInstall
  Exch $R0 ; messageRu
  Exch 1
  Exch $R1 ; messageEn
  Exch 2
  Exch $R2 ; exitCode
  ${If} $IsRu == "1"
    DetailPrint "EnotDesk: $R0"
    IfSilent +2 0
      MessageBox MB_ICONSTOP|MB_OK "$R0"
  ${Else}
    DetailPrint "EnotDesk: $R1"
    IfSilent +2 0
      MessageBox MB_ICONSTOP|MB_OK "$R1"
  ${EndIf}
  SetErrorLevel $R2
  Abort
FunctionEnd

; DownloadUrl: Stack in (top -> bottom): allowHttp ("1"|"0"), dstPath, url.
; Output: $0 = 0 on success. Always enforces strict --proto and --proto-redir.
Function DownloadUrl
  Exch $R2 ; allowHttp
  Exch 1
  Exch $R0 ; dstPath
  Exch 2
  Exch $R1 ; url
  Push $R3
  Delete "$R0"
  ${IfNot} ${FileExists} "$SYSDIR\curl.exe"
    StrCpy $0 2
    Goto done_dl
  ${EndIf}
  StrCpy $R3 "=https"
  !ifdef ALLOW_HTTP_PRIMARY
    ${If} $R2 == "1"
      StrCpy $R3 "=https,http"
    ${EndIf}
  !endif
  nsExec::Exec '"$SYSDIR\curl.exe" --fail --location --silent --show-error --proto "$R3" --proto-redir "$R3" --max-redirs 5 --connect-timeout 15 --max-time 300 -o "$R0" "$R1"'
  Pop $0
  ${If} $0 == 0
    ${IfNot} ${FileExists} "$R0"
      StrCpy $0 1
    ${EndIf}
  ${EndIf}
done_dl:
  Pop $R3
  Pop $R1
  Pop $R2
  Pop $R0
FunctionEnd

; Check if $0 contains any forbidden URL character (quotes, whitespace, backslash, control).
; Output: $1 = "1" if clean, "0" if unsafe.
Function IsSafeUrl
  Push $R0
  Push $R1
  Push $R2
  StrCpy $1 "0"
  StrLen $R0 $0
  ${If} $R0 == 0
    Goto done_safe_url
  ${EndIf}
  StrCpy $R1 0
  loop_safe_url:
    IntCmp $R1 $R0 ok_safe_url 0 ok_safe_url
    StrCpy $R2 $0 1 $R1
    ${If} $R2 == '"'
    ${OrIf} $R2 == "'"
    ${OrIf} $R2 == " "
    ${OrIf} $R2 == "$\t"
    ${OrIf} $R2 == "$\r"
    ${OrIf} $R2 == "$\n"
    ${OrIf} $R2 == "\"
      Goto done_safe_url
    ${EndIf}
    IntOp $R1 $R1 + 1
    Goto loop_safe_url
  ok_safe_url:
    StrCpy $1 "1"
  done_safe_url:
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Normalize /SERVER=... into downloads-files base URL, enforcing scheme & char allowlist.
; Output: $PrimaryBase.
Function ResolvePrimaryBase
  StrCpy $PrimaryBase "${PRIMARY_BASE_URL}"
  ${If} $ServerOverride != ""
    StrCpy $0 $ServerOverride
    Call IsSafeUrl
    ${If} $1 != "1"
      Push 13
      Push "Invalid /SERVER URL: contains forbidden characters."
      Push "Некорректный адрес /SERVER: содержит недопустимые символы."
      Call FailInstall
    ${EndIf}
    StrCpy $0 $ServerOverride 8
    StrCpy $1 $ServerOverride 7
    StrCpy $2 "0"
    ${If} $0 == "https://"
      StrCpy $2 "1"
    ${EndIf}
    !ifdef ALLOW_HTTP_PRIMARY
      ${If} $1 == "http://"
        StrCpy $2 "1"
      ${EndIf}
    !endif
    ${If} $2 != "1"
      Push 13
      Push "Invalid /SERVER URL: only HTTPS is allowed."
      Push "Некорректный адрес /SERVER: разрешён только HTTPS."
      Call FailInstall
    ${EndIf}
    StrCpy $PrimaryBase $ServerOverride
    ; Strip all trailing slashes
    trim_slash:
      StrCpy $0 $PrimaryBase 1 -1
      ${If} $0 == "/"
        StrCpy $PrimaryBase $PrimaryBase -1
        Goto trim_slash
      ${EndIf}
    StrCpy $0 $PrimaryBase "" -16
    StrCpy $1 $PrimaryBase "" -9
    ${If} $0 != "/downloads-files"
    ${AndIf} $1 != "/download"
      StrCpy $PrimaryBase "$PrimaryBase/api/v1/downloads-files"
    ${EndIf}
  ${EndIf}
FunctionEnd

; Extract JSON string value from a single line containing `"key": "value"`.
; Input: $R0 = line, $R1 = key with quotes (e.g. `"file"` or `"sha256"`)
; Output: $0 = extracted value or ""
Function ExtractJsonString
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  StrCpy $0 ""
  StrLen $R2 $R0
  StrLen $R3 $R1
  StrCpy $R4 0
  loop_key:
    IntCmp $R4 $R2 done_ex 0 done_ex
    StrCpy $R5 $R0 $R3 $R4
    StrCmpS $R5 $R1 found_key
    IntOp $R4 $R4 + 1
    Goto loop_key
  found_key:
    IntOp $R4 $R4 + $R3
  loop_ws:
    IntCmp $R4 $R2 done_ex 0 done_ex
    StrCpy $R5 $R0 1 $R4
    ${If} $R5 == " "
    ${OrIf} $R5 == "$\t"
      IntOp $R4 $R4 + 1
      Goto loop_ws
    ${EndIf}
    StrCmp $R5 ":" found_colon
    ; False match (not followed by colon) — keep scanning
    Goto loop_key
  found_colon:
    IntOp $R4 $R4 + 1
  loop_q1:
    IntCmp $R4 $R2 done_ex 0 done_ex
    StrCpy $R5 $R0 1 $R4
    IntOp $R4 $R4 + 1
    StrCmp $R5 '"' found_q1
    ${If} $R5 != " "
    ${AndIf} $R5 != "$\t"
      Goto done_ex
    ${EndIf}
    Goto loop_q1
  found_q1:
    StrCpy $R3 $R4
  loop_q2:
    IntCmp $R4 $R2 done_ex 0 done_ex
    StrCpy $R5 $R0 1 $R4
    StrCmp $R5 '"' found_q2
    IntOp $R4 $R4 + 1
    Goto loop_q2
  found_q2:
    IntOp $R2 $R4 - $R3
    StrCpy $0 $R0 $R2 $R3
  done_ex:
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
FunctionEnd

; Check if $0 is strictly 64 hexadecimal characters. Output: $1 = "1" or "0".
Function IsValidSha256
  Push $R0
  Push $R1
  Push $R2
  StrCpy $1 "0"
  StrLen $R0 $0
  ${If} $R0 != 64
    Goto done_hex
  ${EndIf}
  StrCpy $R1 0
  loop_hex:
    IntCmp $R1 64 ok_hex 0 ok_hex
    StrCpy $R2 $0 1 $R1
    ${If} $R2 == "0"
    ${OrIf} $R2 == "1"
    ${OrIf} $R2 == "2"
    ${OrIf} $R2 == "3"
    ${OrIf} $R2 == "4"
    ${OrIf} $R2 == "5"
    ${OrIf} $R2 == "6"
    ${OrIf} $R2 == "7"
    ${OrIf} $R2 == "8"
    ${OrIf} $R2 == "9"
    ${OrIf} $R2 == "a"
    ${OrIf} $R2 == "b"
    ${OrIf} $R2 == "c"
    ${OrIf} $R2 == "d"
    ${OrIf} $R2 == "e"
    ${OrIf} $R2 == "f"
      IntOp $R1 $R1 + 1
      Goto loop_hex
    ${EndIf}
    Goto done_hex
  ok_hex:
    StrCpy $1 "1"
  done_hex:
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Parse EnotDesk-install-manifest.json at $ManifestPath for $TargetKey.
; Populates $ManifestVer, $ManifestFile and $ManifestSha (handles multi-line and single-line objects).
Function ParseManifest
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  StrCpy $ManifestVer ""
  StrCpy $ManifestFile ""
  StrCpy $ManifestSha ""
  StrCpy $R2 "0"
  FileOpen $R3 $ManifestPath r
  IfErrors done_pm
  loop_pm:
    ClearErrors
    FileRead $R3 $R0
    IfErrors close_pm
    ${If} $R2 == "0"
      ${If} $ManifestVer == ""
        StrCpy $R1 '"version"'
        Call ExtractJsonString
        ${If} $0 != ""
          StrCpy $ManifestVer $0
        ${EndIf}
      ${EndIf}
      StrCpy $R1 '"$TargetKey":'
      StrLen $1 $R1
      StrLen $2 $R0
      StrCpy $3 0
      find_tgt:
        IntCmp $3 $2 loop_pm 0 loop_pm
        StrCpy $4 $R0 $1 $3
        StrCmpS $4 $R1 enter_tgt
        IntOp $3 $3 + 1
        Goto find_tgt
      enter_tgt:
        StrCpy $R2 "1"
        StrCpy $R1 '"file"'
        Call ExtractJsonString
        ${If} $0 != ""
          StrCpy $ManifestFile $0
        ${EndIf}
        StrCpy $R1 '"sha256"'
        Call ExtractJsonString
        ${If} $0 != ""
          StrCpy $ManifestSha $0
        ${EndIf}
        ; Close immediately if target object ended on the same line (P2-2)
        StrLen $2 $R0
        StrCpy $3 0
        find_end_same:
          IntCmp $3 $2 loop_pm 0 loop_pm
          StrCpy $4 $R0 1 $3
          StrCmp $4 "}" close_pm
          IntOp $3 $3 + 1
          Goto find_end_same
    ${Else}
      StrCpy $R1 '"file"'
      Call ExtractJsonString
      ${If} $0 != ""
        StrCpy $ManifestFile $0
      ${EndIf}
      StrCpy $R1 '"sha256"'
      Call ExtractJsonString
      ${If} $0 != ""
        StrCpy $ManifestSha $0
      ${EndIf}
      StrLen $2 $R0
      StrCpy $3 0
      find_end:
        IntCmp $3 $2 loop_pm 0 loop_pm
        StrCpy $4 $R0 1 $3
        StrCmp $4 "}" close_pm
        IntOp $3 $3 + 1
        Goto find_end
    ${EndIf}
  close_pm:
    FileClose $R3
  done_pm:
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Compute SHA-256 of $PayloadPath using $SYSDIR\certutil.exe -> $ComputedSha (64 hex or "").
Function ComputeFileSha256
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  StrCpy $ComputedSha ""
  nsExec::ExecToStack '"$SYSDIR\certutil.exe" -hashfile "$PayloadPath" SHA256'
  Pop $R0 ; exit code, "error", or "timeout"
  ; P2-1: on "error"/"timeout", nsExec pushes only ONE item; do not Pop $R1 or stack corrupts.
  ${If} $R0 == "error"
  ${OrIf} $R0 == "timeout"
    Goto done_sha
  ${EndIf}
  Pop $R1 ; stdout
  ${If} $R0 != 0
    Goto done_sha
  ${EndIf}
  StrLen $R2 $R1
  StrCpy $R3 0
  StrCpy $0 ""
  scan_sha:
    IntCmp $R3 $R2 check_line 0 check_line
    StrCpy $R4 $R1 1 $R3
    IntOp $R3 $R3 + 1
    ${If} $R4 == "$\r"
    ${OrIf} $R4 == "$\n"
      Call IsValidSha256
      ${If} $1 == "1"
        StrCpy $ComputedSha $0
        Goto done_sha
      ${EndIf}
      StrCpy $0 ""
      Goto scan_sha
    ${EndIf}
    ${If} $R4 != " "
    ${AndIf} $R4 != "$\t"
      StrCpy $0 "$0$R4"
    ${EndIf}
    Goto scan_sha
  check_line:
    Call IsValidSha256
    ${If} $1 == "1"
      StrCpy $ComputedSha $0
    ${EndIf}
  done_sha:
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Fetch and verify manifest + payload from a single base URL (P2-3: no cross-source skew).
; Stack in (top -> bottom): allowHttp ("1"|"0"), baseUrl.
; Output: $0 = "0" on full success (verified payload at $PayloadPath), "12" on SHA-256 mismatch,
;         "11" on download/manifest error.
Function FetchAndVerifyFromBase
  Exch $R1 ; allowHttp
  Exch 1
  Exch $R0 ; baseUrl
  StrCpy $ManifestPath "$PLUGINSDIR\EnotDesk-install-manifest.json"
  DetailPrint "EnotDesk: fetching manifest from $R0..."
  Push "$R0/EnotDesk-install-manifest.json"
  Push "$ManifestPath"
  Push "$R1"
  Call DownloadUrl
  ${If} $0 != 0
    StrCpy $0 11
    Goto done_fv
  ${EndIf}

  Call ParseManifest
  StrCpy $0 $ManifestSha
  Call IsValidSha256
  StrCmpS $ManifestVer "${APP_VERSION}" +3 0
    StrCpy $0 11
    Goto done_fv
  ${If} $ManifestFile != $ExpectedFile
  ${OrIf} $1 != "1"
    StrCpy $0 11
    Goto done_fv
  ${EndIf}
  ${If} $ExpectedSha != ""
    StrCmp $ManifestSha $ExpectedSha +3 0
      StrCpy $0 12
      Goto done_fv
  ${EndIf}

  StrCpy $PayloadPath "$PLUGINSDIR\$ExpectedFile"
  DetailPrint "EnotDesk: downloading $ExpectedFile..."
  Push "$R0/$ExpectedFile"
  Push "$PayloadPath"
  Push "$R1"
  Call DownloadUrl
  ${If} $0 != 0
    Delete "$PayloadPath"
    StrCpy $0 11
    Goto done_fv
  ${EndIf}

  DetailPrint "EnotDesk: verifying SHA-256..."
  Call ComputeFileSha256
  StrCmp $ComputedSha $ManifestSha +4 0
    Delete "$PayloadPath"
    StrCpy $0 12
    Goto done_fv
  ${If} $ExpectedSha != ""
    StrCmp $ComputedSha $ExpectedSha +4 0
      Delete "$PayloadPath"
      StrCpy $0 12
      Goto done_fv
  ${EndIf}

  DetailPrint "EnotDesk: SHA-256 OK"
  StrCpy $0 0

done_fv:
  Pop $R0
  Pop $R1
FunctionEnd

; ExtractCliValue: find prefix (e.g. "/SERVER=" or "/LOCAL=") in $RawParams,
; splitting on whitespace (respecting quotes) so "/" inside URLs is preserved.
; Stack in: prefix. Output: $0 = value or "".
Function ExtractCliValue
  Exch $R0 ; prefix
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  StrCpy $0 ""
  StrLen $R1 $RawParams
  StrLen $R2 $R0
  StrCpy $R3 0
  loop_cv:
    IntCmp $R3 $R1 done_cv 0 done_cv
    StrCpy $R4 $RawParams $R2 $R3
    StrCmp $R4 $R0 check_prev_cv
    IntOp $R3 $R3 + 1
    Goto loop_cv
  check_prev_cv:
    ${If} $R3 > 0
      IntOp $R5 $R3 - 1
      StrCpy $R4 $RawParams 1 $R5
      ${If} $R4 != " "
      ${AndIf} $R4 != "$\t"
        IntOp $R3 $R3 + 1
        Goto loop_cv
      ${EndIf}
    ${EndIf}
    IntOp $R3 $R3 + $R2
    IntCmp $R3 $R1 done_cv 0 done_cv
    StrCpy $R4 $RawParams 1 $R3
    ${If} $R4 == '"'
      IntOp $R3 $R3 + 1
      StrCpy $R5 $R3
      loop_cv_q:
        IntCmp $R3 $R1 end_cv_q 0 end_cv_q
        StrCpy $R4 $RawParams 1 $R3
        StrCmp $R4 '"' end_cv_q
        IntOp $R3 $R3 + 1
        Goto loop_cv_q
      end_cv_q:
      IntOp $R2 $R3 - $R5
      StrCpy $0 $RawParams $R2 $R5
      Goto done_cv
    ${Else}
      StrCpy $R5 $R3
      loop_cv_u:
        IntCmp $R3 $R1 end_cv_u 0 end_cv_u
        StrCpy $R4 $RawParams 1 $R3
        ${If} $R4 == " "
        ${OrIf} $R4 == "$\t"
          Goto end_cv_u
        ${EndIf}
        IntOp $R3 $R3 + 1
        Goto loop_cv_u
      end_cv_u:
      IntOp $R2 $R3 - $R5
      StrCpy $0 $RawParams $R2 $R5
      Goto done_cv
    ${EndIf}
  done_cv:
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; HasCliFlag: check for exact whitespace-delimited token (e.g. "--updated") in $RawParams.
; Stack in: flag. Output: $0 = "1" or "0".
Function HasCliFlag
  Exch $R0 ; flag
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  StrCpy $0 "0"
  StrLen $R1 $RawParams
  StrLen $R2 $R0
  StrCpy $R3 0
  loop_cf:
    IntCmp $R3 $R1 done_cf 0 done_cf
    StrCpy $R4 $RawParams $R2 $R3
    StrCmp $R4 $R0 check_bounds_cf
    IntOp $R3 $R3 + 1
    Goto loop_cf
  check_bounds_cf:
    ${If} $R3 > 0
      IntOp $R5 $R3 - 1
      StrCpy $R4 $RawParams 1 $R5
      ${If} $R4 != " "
      ${AndIf} $R4 != "$\t"
        IntOp $R3 $R3 + 1
        Goto loop_cf
      ${EndIf}
    ${EndIf}
    IntOp $R5 $R3 + $R2
    ${If} $R5 < $R1
      StrCpy $R4 $RawParams 1 $R5
      ${If} $R4 != " "
      ${AndIf} $R4 != "$\t"
        IntOp $R3 $R3 + 1
        Goto loop_cf
      ${EndIf}
    ${EndIf}
    StrCpy $0 "1"
  done_cf:
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

Section "Install EnotDesk"
  ; 1. Require Windows 10 or Windows 11 (ADR 0043)
  ${IfNot} ${AtLeastWin10}
    Push 10
    Push "EnotDesk requires Windows 10 or Windows 11."
    Push "Для установки EnotDesk требуется Windows 10 или Windows 11."
    Call FailInstall
  ${EndIf}

  ; 2. Detect CPU architecture and bind embedded SHA-256
  ${If} ${RunningX64}
    StrCpy $TargetKey "win-x64"
    StrCpy $ExpectedFile "EnotDesk-win-x64-payload.exe"
    StrCpy $ExpectedSha "${EXPECTED_SHA256_X64}"
  ${Else}
    StrCpy $TargetKey "win-ia32"
    StrCpy $ExpectedFile "EnotDesk-win-ia32-payload.exe"
    StrCpy $ExpectedSha "${EXPECTED_SHA256_IA32}"
  ${EndIf}
  ${If} $ExpectedSha != ""
    StrCpy $0 $ExpectedSha
    Call IsValidSha256
    ${If} $1 != "1"
      Push 12
      Push "Installer has invalid embedded SHA-256 metadata."
      Push "Установщик содержит некорректную встроенную контрольную сумму SHA-256."
      Call FailInstall
    ${EndIf}
  ${EndIf}
  DetailPrint "EnotDesk: target=$TargetKey ($ExpectedFile)"

  ; 3. Parse CLI options (/LOCAL=..., /SERVER=..., --updated, --force-run)
  ; Uses whitespace-delimited parser (GetOptions splits on "/" inside URLs).
  ${GetParameters} $RawParams
  Push "/LOCAL="
  Call ExtractCliValue
  StrCpy $LocalPayload $0
  Push "/SERVER="
  Call ExtractCliValue
  StrCpy $ServerOverride $0
  Push "--updated"
  Call HasCliFlag
  StrCpy $FlagUpdated $0
  Push "--force-run"
  Call HasCliFlag
  StrCpy $FlagForceRun $0

  ; Normalize relative /LOCAL= against $EXEDIR (P2-9)
  ${If} $LocalPayload != ""
    StrCpy $0 $LocalPayload 2 1
    StrCpy $1 $LocalPayload 2
    ${If} $0 != ":\"
    ${AndIf} $1 != "\\"
      StrCpy $LocalPayload "$EXEDIR\$LocalPayload"
    ${EndIf}
  ${EndIf}

  ; 0E-12: Unauthenticated sibling auto-pickup in $EXEDIR is disabled;
  ; offline installation requires explicit /LOCAL=<file>.
  ${If} $LocalPayload != ""
    ${IfNot} ${FileExists} "$LocalPayload"
      Push 14
      Push "Local installer package not found: $LocalPayload"
      Push "Локальный пакет установки не найден: $LocalPayload"
      Call FailInstall
    ${EndIf}
    StrCpy $PayloadPath "$LocalPayload"
    ; Check manifest next to $LocalPayload first, then $EXEDIR
    ${GetParent} "$LocalPayload" $0
    StrCpy $LocalManifest ""
    ${If} ${FileExists} "$0\EnotDesk-install-manifest.json"
      StrCpy $LocalManifest "$0\EnotDesk-install-manifest.json"
    ${ElseIf} ${FileExists} "$EXEDIR\EnotDesk-install-manifest.json"
      StrCpy $LocalManifest "$EXEDIR\EnotDesk-install-manifest.json"
    ${EndIf}
    ${If} $LocalManifest != ""
      StrCpy $ManifestPath "$LocalManifest"
      Call ParseManifest
      StrCpy $0 $ManifestSha
      Call IsValidSha256
      StrCmpS $ManifestVer "${APP_VERSION}" +5 0
        Push 11
        Push "Local manifest version mismatch for $TargetKey."
        Push "Версия локального манифеста не совпадает с $TargetKey."
        Call FailInstall
      ${If} $ManifestFile != $ExpectedFile
      ${OrIf} $1 != "1"
        Push 11
        Push "Local manifest is invalid for $TargetKey."
        Push "Локальный манифест повреждён для $TargetKey."
        Call FailInstall
      ${EndIf}
    ${EndIf}
    ${If} $ExpectedSha != ""
      ${If} $LocalManifest != ""
        StrCmp $ManifestSha $ExpectedSha +5 0
          Push 12
          Push "Local manifest SHA-256 does not match installer digest."
          Push "SHA-256 локального манифеста не совпадает со встроенным хешем установщика."
          Call FailInstall
      ${EndIf}
      DetailPrint "EnotDesk: verifying local package SHA-256 (embedded)..."
      Call ComputeFileSha256
      StrCmp $ComputedSha $ExpectedSha sha_local_ok
      Push 12
      Push "SHA-256 verification failed for local package."
      Push "Ошибка проверки целостности (SHA-256) локального пакета."
      Call FailInstall
    ${Else}
      ${If} $LocalManifest == ""
        Push 11
        Push "Local manifest is required when installer has no embedded SHA-256."
        Push "Для проверки локального пакета требуется EnotDesk-install-manifest.json."
        Call FailInstall
      ${EndIf}
      DetailPrint "EnotDesk: verifying local package SHA-256..."
      Call ComputeFileSha256
      StrCmp $ComputedSha $ManifestSha sha_local_ok
      Push 12
      Push "SHA-256 verification failed for local package."
      Push "Ошибка проверки целостности (SHA-256) локального пакета."
      Call FailInstall
    ${EndIf}
    sha_local_ok:
    Goto run_payload
  ${EndIf}

  ; 4. Online download: try primary server first (manifest+payload+SHA256 from same source),
  ;    then strictly HTTPS fallback GitHub Releases on any error or SHA-256 mismatch
  ;    (never mixes manifest from one with payload from another).
  Call ResolvePrimaryBase
  StrCpy $PrimaryRc 11
  ${If} $PrimaryBase != ""
    Push "$PrimaryBase"
    !ifdef ALLOW_HTTP_PRIMARY
      Push "1"
    !else
      Push "0"
    !endif
    Call FetchAndVerifyFromBase
    ${If} $0 == 0
      Goto run_payload
    ${EndIf}
    StrCpy $PrimaryRc $0
    DetailPrint "EnotDesk: primary source failed (code $PrimaryRc), trying HTTPS fallback..."
  ${EndIf}

  ; Fallback to GitHub Releases — ALWAYS strict HTTPS ("0")
  Push "${FALLBACK_BASE_URL}"
  Push "0"
  Call FetchAndVerifyFromBase
  ${If} $0 == 0
    Goto run_payload
  ${EndIf}
  ${If} $0 == 12
  ${OrIf} $PrimaryRc == 12
    Push 12
    Push "Downloaded package failed SHA-256 integrity verification and was removed."
    Push "Скачанный пакет не прошёл проверку целостности SHA-256 и был удалён."
    Call FailInstall
  ${EndIf}
  Push 11
  Push "Could not download EnotDesk ($ExpectedFile). Check your internet connection."
  Push "Не удалось скачать EnotDesk ($ExpectedFile). Проверьте подключение к интернету."
  Call FailInstall

run_payload:
  ; 5. Run inner NSIS payload forwarding /S, --updated, --force-run, and /D=... (P0-2: /D= MUST be last)
  StrCpy $LaunchArgs ""
  IfSilent 0 +2
    StrCpy $LaunchArgs "/S"
  ${If} $FlagUpdated == "1"
    ${If} $LaunchArgs != ""
      StrCpy $LaunchArgs "$LaunchArgs --updated"
    ${Else}
      StrCpy $LaunchArgs "--updated"
    ${EndIf}
  ${EndIf}
  ${If} $FlagForceRun == "1"
    ${If} $LaunchArgs != ""
      StrCpy $LaunchArgs "$LaunchArgs --force-run"
    ${Else}
      StrCpy $LaunchArgs "--force-run"
    ${EndIf}
  ${EndIf}
  ${If} $INSTDIR != ""
    ${If} $LaunchArgs != ""
      StrCpy $LaunchArgs "$LaunchArgs /D=$INSTDIR"
    ${Else}
      StrCpy $LaunchArgs "/D=$INSTDIR"
    ${EndIf}
  ${EndIf}
  DetailPrint "EnotDesk: installing ($TargetKey)..."
  ExecWait '"$PayloadPath" $LaunchArgs' $ExitCode
  ${If} $LocalPayload == ""
    Delete "$PayloadPath"
  ${EndIf}
  ${If} $ExitCode != 0
    Push $ExitCode
    Push "EnotDesk installation finished with error code $ExitCode."
    Push "Установка EnotDesk завершилась с кодом ошибки $ExitCode."
    Call FailInstall
  ${EndIf}
SectionEnd
