; Invoice Parser by Off Manual - Windows server installer (NSIS 3, Unicode).
; Built by installer/windows/build.ps1, which prepares build\stage\{server,services,scripts,desktop}.
;
; The desktop app goes into a folder of its own per version, $INSTDIR\app-<version>, and the shortcuts point at the
; newest. Windows does not let a running program's files be replaced, and staff often have the app open (on the
; server or over RDP) while an update installs, so a new version never writes over the one that is running. The
; app finds the new folder and restarts into it (apps/desktop/src/main/relaunch.ts). An upgrade keeps the previous
; version's folder (it may still be open) and removes older ones.
;
; Wizard: Welcome, Licence agreement, Folder, Licence (server address and optional licence key), Install, Finish
; ("Open Invoice Parser"). On an upgrade (an existing installation is found) the folder and Licence pages are
; skipped and every setting is kept.
;
; Command-line options (all optional, for unattended installs):
;   /S                           silent
;   /LICENSESERVER=https://...   licence server URL (default from the build; on an upgrade: keep the current one)
;   /LICENSEKEY=XXXX-XXXX-XXXX-XXXX
;                                activate this licence key once the services run (queued for the license agent;
;                                the key is not saved anywhere else)
;   /DBURL=postgresql+psycopg://user:pass@127.0.0.1:5432/invoice_parser   (first install only; default: SQLite)
;   /WORKERS=n                   document worker threads (first install only; default 1)
;   /ALLOWUNSIGNEDUPDATES        let "Install update" run installers without a valid Authenticode signature
;                                (IP_ALLOW_UNSIGNED_UPDATES=1; internal test builds only)
; /LICENSESERVER= and /DBURL= read up to the next " /", so URLs need no quotes; quote them ("...") if they
; contain " /" or spaces.

Unicode true
ManifestDPIAware true
RequestExecutionLevel admin
SetCompressor /SOLID lzma

!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!ifndef FILEVERSION
  !define FILEVERSION "0.0.0"
!endif
!ifndef LICENSE_SERVER_URL
  !define LICENSE_SERVER_URL ""
!endif
!define PRODUCT "Invoice Parser"
!define COMPANY "Off Manual"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\InvoiceParser"
!define STAGE "..\..\build\stage"
!define APPDIR "app-${VERSION}"
!define APPEXE "Invoice Parser.exe"

Name "${PRODUCT}"
OutFile "..\..\build\InvoiceParser-Server-Setup-${VERSION}.exe"
InstallDir "$PROGRAMFILES64\${COMPANY}\${PRODUCT}"
InstallDirRegKey HKLM "${REGKEY}" "InstallLocation"
BrandingText "${COMPANY}"
VIProductVersion "${FILEVERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "CompanyName" "${COMPANY}"
VIAddVersionKey "FileVersion" "${FILEVERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "${PRODUCT} server installer"
VIAddVersionKey "LegalCopyright" "${COMPANY}"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "EULA.txt"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipOnUpgrade
!insertmacro MUI_PAGE_DIRECTORY
Page custom LicencePageCreate LicencePageLeave
!insertmacro MUI_PAGE_INSTFILES
; "Open Invoice Parser", ticked by default. The desktop app shows first-run setup (the first Firm Admin).
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open Invoice Parser"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenApp
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var Params
Var LicenseServer
Var LicenseServerGiven
Var LicenseKey
Var AllowUnsigned
Var DbUrl
Var Workers
Var Upgrade
Var LicDialog
Var LicServerField
Var LicKeyField
Var PrevAppDir

; Value of a /NAME= option whose value may contain "/" (a URL). ${GetOptions} ends a value at the next "/", which
; cuts "https://..." to "https:". Reads up to the next " /" or the end; a value in double quotes is read up to
; the closing quote. Usage: Push "/LICENSESERVER=" / Call GetUrlOption / Pop $R1. Sets the error flag when absent.
Function GetUrlOption
  Exch $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  ClearErrors
  StrLen $R2 $R1
  StrLen $R5 $Params
  StrCpy $R3 0
  search:
    IntCmp $R3 $R5 absent 0 absent
    StrCpy $R4 $Params $R2 $R3
    StrCmp $R4 $R1 found
    IntOp $R3 $R3 + 1
    Goto search
  found:
    IntOp $R3 $R3 + $R2
    StrCpy $R1 $Params "" $R3
    StrCpy $R4 $R1 1
    StrCmp $R4 '"' quoted
    StrCpy $R3 0
  plain:
    StrCpy $R4 $R1 2 $R3
    StrCmp $R4 " /" plaincut
    StrCmp $R4 "" plaincut
    IntOp $R3 $R3 + 1
    Goto plain
  plaincut:
    StrCpy $R1 $R1 $R3
  trim:
    StrCpy $R4 $R1 1 -1
    StrCmp $R4 " " 0 done
    StrCpy $R1 $R1 -1
    Goto trim
  quoted:
    StrCpy $R1 $R1 "" 1
    StrCpy $R3 0
  qscan:
    StrCpy $R4 $R1 1 $R3
    StrCmp $R4 '"' qcut
    StrCmp $R4 "" qcut
    IntOp $R3 $R3 + 1
    Goto qscan
  qcut:
    StrCpy $R1 $R1 $R3
    Goto done
  absent:
    StrCpy $R1 ""
    SetErrors
  done:
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Exch $R1
FunctionEnd

; In: $R0 = licence key as typed. Out: $R0 = the key in capitals without spaces, or "" when it is not of the form
; XXXX-XXXX-XXXX-XXXX (letters and digits). Spaces are tolerated, any other character is not.
Function NormaliseKey
  Push $R1
  Push $R2
  Push $R3
  ${StrFilter} "$R0" "+12" "- " "" $R1
  StrLen $R2 "$R0"
  StrLen $R3 "$R1"
  StrCmp $R2 $R3 0 invalid
  ${StrFilter} "$R1" "+12" "-" "" $R1
  StrLen $R2 "$R1"
  StrCmp $R2 "19" 0 invalid
  StrCpy $R2 $R1 1 4
  StrCmp $R2 "-" 0 invalid
  StrCpy $R2 $R1 1 9
  StrCmp $R2 "-" 0 invalid
  StrCpy $R2 $R1 1 14
  StrCmp $R2 "-" 0 invalid
  ${StrFilter} "$R1" "12" "" "" $R3
  StrLen $R2 "$R3"
  StrCmp $R2 "16" 0 invalid
  StrCpy $R0 $R1
  Goto done
  invalid:
    StrCpy $R0 ""
  done:
  Pop $R3
  Pop $R2
  Pop $R1
FunctionEnd

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Invoice Parser needs 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  ${GetParameters} $Params

  StrCpy $LicenseServer "${LICENSE_SERVER_URL}"
  StrCpy $LicenseServerGiven "0"
  Push "/LICENSESERVER="
  Call GetUrlOption
  Pop $R1
  ${IfNot} ${Errors}
    StrCpy $LicenseServer $R1
    StrCpy $LicenseServerGiven "1"
  ${EndIf}

  Push "/DBURL="
  Call GetUrlOption
  Pop $DbUrl

  ClearErrors
  ${GetOptions} $Params "/WORKERS=" $Workers
  ${If} $Workers == ""
    StrCpy $Workers "0"
  ${EndIf}

  StrCpy $AllowUnsigned "0"
  ClearErrors
  ${GetOptions} $Params "/ALLOWUNSIGNEDUPDATES" $R1
  ${IfNot} ${Errors}
    StrCpy $AllowUnsigned "1"
  ${EndIf}

  StrCpy $LicenseKey ""
  ClearErrors
  ${GetOptions} $Params "/LICENSEKEY=" $R1
  ${IfNot} ${Errors}
  ${AndIf} $R1 != ""
    StrCpy $R0 $R1
    Call NormaliseKey
    ${If} $R0 == ""
      MessageBox MB_ICONSTOP "The licence key given with /LICENSEKEY= is not of the form XXXX-XXXX-XXXX-XXXX." /SD IDOK
      Abort
    ${EndIf}
    StrCpy $LicenseKey $R0
  ${EndIf}

  ReadRegStr $R2 HKLM "${REGKEY}" "InstallLocation"
  ${If} $R2 != ""
    StrCpy $INSTDIR $R2
    StrCpy $Upgrade "1"
  ${EndIf}
FunctionEnd

Function SkipOnUpgrade
  ; an upgrade stays in the existing folder
  ${If} $Upgrade == "1"
    Abort
  ${EndIf}
FunctionEnd

Function LicencePageCreate
  ; an upgrade keeps the licence server and the licence it already has
  ${If} $Upgrade == "1"
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "Licence" "Connect this server to your Invoice Parser licence."
  nsDialogs::Create 1018
  Pop $LicDialog
  ${If} $LicDialog == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 20u "Licence server address. Keep the address shown unless Off Manual gave you another one. Leave it empty only for a server without internet access (offline licence file)."
  Pop $R0
  ${NSD_CreateText} 0 22u 100% 12u "$LicenseServer"
  Pop $LicServerField
  ${NSD_CreateLabel} 0 44u 100% 20u "Licence key (optional), as in your welcome e-mail: XXXX-XXXX-XXXX-XXXX. Without a key, activate later in the app (Licence page)."
  Pop $R0
  ${NSD_CreateText} 0 66u 60% 12u "$LicenseKey"
  Pop $LicKeyField
  ${NSD_SetTextLimit} $LicKeyField 32
  ${NSD_CreateLabel} 0 88u 100% 40u "The key is sent once to the licence server, by this server's license agent, to activate this installation. The installer does not save it. After the installation, open Invoice Parser to create the first Firm Admin."
  Pop $R0
  nsDialogs::Show
FunctionEnd

Function LicencePageLeave
  ${NSD_GetText} $LicServerField $R0
  ${If} $R0 != ""
    StrCpy $R1 $R0 8
    ${If} $R1 != "https://"
      MessageBox MB_ICONEXCLAMATION "The licence server address must start with https://"
      Abort
    ${EndIf}
  ${EndIf}
  StrCpy $LicenseServer $R0
  StrCpy $LicenseServerGiven "1"
  ${NSD_GetText} $LicKeyField $R0
  ${If} $R0 != ""
    Call NormaliseKey
    ${If} $R0 == ""
      MessageBox MB_ICONEXCLAMATION "The licence key should look like XXXX-XXXX-XXXX-XXXX (letters and digits). Check it, or leave the box empty and activate later in the app."
      Abort
    ${EndIf}
  ${EndIf}
  StrCpy $LicenseKey $R0
FunctionEnd

Function OpenApp
  ; through Explorer, so the app runs as the signed-in user and not elevated like this installer
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\${APPDIR}\${APPEXE}"'
FunctionEnd

; Remove the desktop app folders of older versions: every $INSTDIR\app-* except this version's and $PrevAppDir
; (the version being replaced, which may still be open), and the folder layout used before versioned folders.
Function RemoveOldAppDirs
  RMDir /r "$INSTDIR\desktop"
  FindFirst $0 $1 "$INSTDIR\app-*"
  ${DoWhile} $1 != ""
    ${If} $1 != "${APPDIR}"
    ${AndIf} $1 != $PrevAppDir
    ${AndIf} ${FileExists} "$INSTDIR\$1\*.*"
      RMDir /r "$INSTDIR\$1"
    ${EndIf}
    FindNext $0 $1
  ${Loop}
  FindClose $0
FunctionEnd

Function PS
  ; $0 = script file name, $1 = arguments. Fails the install on a non-zero exit code.
  nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\$0" $1'
  Pop $R9
  ${If} $R9 != "0"
    MessageBox MB_ICONSTOP "Step $0 failed (exit code $R9). See the installation log. Your data was not changed." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section "Server" SecServer
  SectionIn RO
  SetShellVarContext all
  ReadRegStr $PrevAppDir HKLM "${REGKEY}" "AppDir"
  ${If} $Upgrade == "1"
    ${AndIf} ${FileExists} "$INSTDIR\scripts\pre-upgrade.ps1"
    DetailPrint "Upgrading: backing up and stopping services"
    StrCpy $0 "pre-upgrade.ps1"
    StrCpy $1 '-InstallDir "$INSTDIR"'
    Call PS
    ; keep the previous server build for rollback
    RMDir /r "$INSTDIR\server.previous"
    Rename "$INSTDIR\server" "$INSTDIR\server.previous"
  ${EndIf}

  SetOutPath "$INSTDIR\server"
  File /r "${STAGE}\server\*.*"
  SetOutPath "$INSTDIR\services"
  File /r "${STAGE}\services\*.*"
  SetOutPath "$INSTDIR\scripts"
  File /r "${STAGE}\scripts\*.*"
  SetOutPath "$INSTDIR\${APPDIR}"
  File /r "${STAGE}\desktop\*.*"
  SetOutPath "$INSTDIR"
  File "EULA.txt"
  File "..\..\THIRD_PARTY_NOTICES.md"

  CreateDirectory "$SMPROGRAMS\${PRODUCT}"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk" "$INSTDIR\${APPDIR}\${APPEXE}"
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\${APPDIR}\${APPEXE}"
  Call RemoveOldAppDirs

  ; The licence server URL is passed only on a first install or when /LICENSESERVER= was given: an upgrade keeps
  ; the one in service.env. The database URL (it may hold a password) goes through the environment, because the
  ; script's transcript records its command line.
  StrCpy $0 "install-services.ps1"
  StrCpy $1 '-InstallDir "$INSTDIR" -AppVersion "${VERSION}" -DefaultLicenseServerUrl "${LICENSE_SERVER_URL}" -Workers $Workers'
  ${If} $Upgrade != "1"
  ${OrIf} $LicenseServerGiven == "1"
    StrCpy $1 '$1 -LicenseServerUrl "$LicenseServer"'
  ${EndIf}
  ${If} $AllowUnsigned == "1"
    StrCpy $1 '$1 -AllowUnsignedUpdates'
  ${EndIf}
  System::Call 'Kernel32::SetEnvironmentVariable(t "IP_SETUP_DATABASE_URL", t "$DbUrl")i'
  Call PS
  System::Call 'Kernel32::SetEnvironmentVariable(t "IP_SETUP_DATABASE_URL", i 0)i'

  ; Licence key: handed to the license agent's request queue through the environment (never on a command line,
  ; in service.env, the registry or a log). The agent activates within seconds; the app's Licence page shows the licence once active.
  ${If} $LicenseKey != ""
    DetailPrint "Queueing the licence activation for the license agent"
    System::Call 'Kernel32::SetEnvironmentVariable(t "IP_SETUP_LICENSE_KEY", t "$LicenseKey")i'
    nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\queue-activation.ps1"'
    Pop $R9
    System::Call 'Kernel32::SetEnvironmentVariable(t "IP_SETUP_LICENSE_KEY", i 0)i'
    StrCpy $LicenseKey ""
    ${If} $R9 != "0"
      ; not fatal: the server is installed; the key can be entered in the app
      DetailPrint "The licence activation could not be queued (exit code $R9). Enter the key in the app (Licence page)."
    ${EndIf}
  ${EndIf}

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${REGKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKLM "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${REGKEY}" "Publisher" "${COMPANY}"
  WriteRegStr HKLM "${REGKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${REGKEY}" "AppDir" "${APPDIR}"
  WriteRegStr HKLM "${REGKEY}" "DisplayIcon" "$INSTDIR\${APPDIR}\${APPEXE}"
  WriteRegStr HKLM "${REGKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${REGKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext all
  SetRegView 64
  StrCpy $R1 ""
  MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION "Also delete ALL firm data (documents, database, exports, backups) in $\r$\n$COMMONPROGRAMDATA\InvoiceParser ?$\r$\n$\r$\nChoose No to keep it (recommended)." /SD IDNO IDNO keep
    StrCpy $R1 "-RemoveData"
  keep:
  ; services, firewall rules and the \InvoiceParser\ApplyUpdate scheduled task
  nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\uninstall-services.ps1" -InstallDir "$INSTDIR" $R1'
  Pop $R9
  Delete "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT}"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  RMDir /r "$INSTDIR\server"
  RMDir /r "$INSTDIR\server.previous"
  RMDir /r "$INSTDIR\services"
  RMDir /r "$INSTDIR\scripts"
  RMDir /r "$INSTDIR\desktop"
  FindFirst $0 $1 "$INSTDIR\app-*"
  ${DoWhile} $1 != ""
    RMDir /r "$INSTDIR\$1"
    FindNext $0 $1
  ${Loop}
  FindClose $0
  Delete "$INSTDIR\EULA.txt"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${REGKEY}"
SectionEnd
