; Invoice Parser by Off Manual - Windows server installer (NSIS 3, Unicode).
; Built by installer/windows/build.ps1, which prepares build\stage\{server,services,scripts,desktop}.
;
; Command-line options (all optional, for unattended installs):
;   /S                         silent
;   /LICENSESERVER=https://... licence server URL (default from the build)
;   /DBURL=postgresql+psycopg://user:pass@127.0.0.1:5432/invoice_parser   (default: SQLite in ProgramData)
;   /WORKERS=n                 document worker threads (default 1)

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
!include "x64.nsh"
!include "LogicLib.nsh"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "EULA.txt"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var LicenseServer
Var DbUrl
Var Workers
Var Upgrade

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Invoice Parser needs 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  StrCpy $LicenseServer "${LICENSE_SERVER_URL}"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/LICENSESERVER=" $R1
  ${IfNot} ${Errors}
    StrCpy $LicenseServer $R1
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/DBURL=" $DbUrl
  ClearErrors
  ${GetOptions} $R0 "/WORKERS=" $Workers
  ${If} $Workers == ""
    StrCpy $Workers "0"
  ${EndIf}
  ReadRegStr $R2 HKLM "${REGKEY}" "InstallLocation"
  ${If} $R2 != ""
    StrCpy $INSTDIR $R2
    StrCpy $Upgrade "1"
  ${EndIf}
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
  SetOutPath "$INSTDIR\desktop"
  File /r "${STAGE}\desktop\*.*"
  SetOutPath "$INSTDIR"
  File "EULA.txt"
  File "..\..\THIRD_PARTY_NOTICES.md"

  CreateDirectory "$SMPROGRAMS\${PRODUCT}"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk" "$INSTDIR\desktop\Invoice Parser.exe"
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\desktop\Invoice Parser.exe"

  StrCpy $0 "install-services.ps1"
  StrCpy $1 '-InstallDir "$INSTDIR" -LicenseServerUrl "$LicenseServer" -DatabaseUrl "$DbUrl" -Workers $Workers'
  Call PS

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${REGKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKLM "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${REGKEY}" "Publisher" "${COMPANY}"
  WriteRegStr HKLM "${REGKEY}" "InstallLocation" "$INSTDIR"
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
  Delete "$INSTDIR\EULA.txt"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${REGKEY}"
SectionEnd
