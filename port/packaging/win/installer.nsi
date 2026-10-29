; Installer of the Windows build of the Evnia Precision Center port (scripts/package-win.mjs compiles it with makensis).
;
; Per-user install, no administrator rights: %LOCALAPPDATA%\Programs\<PRODUCT_NAME> by default, Start menu shortcut,
; optional desktop shortcut, an Apps & features entry under HKCU. The app needs no driver: the monitor's USB-DDC
; bridge and Ambiglow controller bind to WinUSB by themselves, as for the vendor's app.
;
; Defines (all passed by package-win.mjs with /D):
;   PRODUCT_NAME EXE_NAME VERSION VI_VERSION PUBLISHER UNINSTALL_KEY LOGIN_ITEM_NAME
;   APP_DIR (the packaged app)  FILES_NSH (its file list, for the uninstaller)  ICON  NOTICE_FILE  OUT_FILE
;
; The uninstaller removes exactly the files this version installed (FILES_NSH) and then the folders if they are
; empty, so a folder the user picked that holds other files keeps them. An upgrade runs the previous version's
; uninstaller first, which removes that version's files the same way. The user data (%APPDATA%\evnia-offline,
; %APPDATA%\EvniaServe-offline) stays unless the user asks for it to go.

Unicode true
Target amd64-unicode
ManifestDPIAware true
SetCompressor /SOLID lzma
SetCompressorDictSize 64
RequestExecutionLevel user

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

Name "${PRODUCT_NAME}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
InstallDirRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_KEY}" "InstallLocation"
BrandingText "${PRODUCT_NAME} ${VERSION}"

VIProductVersion "${VI_VERSION}"
VIFileVersion "${VI_VERSION}"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "${PRODUCT_NAME} Setup"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "Unofficial port; not affiliated with Philips, TPV or Zeasn"

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TEXT "This installs ${PRODUCT_NAME} ${VERSION}, an unofficial offline build of Evnia Precision Center for Philips Evnia monitors.$\r$\n$\r$\nIt talks to the monitor over the monitor's USB upstream cable, so connect that cable to this computer. Quit the vendor's Evnia Precision Center before you start this app: only one program can use the monitor's USB functions at a time.$\r$\n$\r$\nNo administrator rights are needed."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE_NAME}.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Start ${PRODUCT_NAME}"

!insertmacro MUI_PAGE_WELCOME
!define MUI_LICENSEPAGE_TEXT_TOP "Please read this notice before you install."
!define MUI_LICENSEPAGE_BUTTON "&Next >"
!define MUI_LICENSEPAGE_TEXT_BOTTOM "This build contains material from your own copy of the vendor's application. Keep it for your own use."
!insertmacro MUI_PAGE_LICENSE "${NOTICE_FILE}"
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; ───────────────────────────── helpers ─────────────────────────────

; The app holds its executable open while it runs; ask until it is closed (tray icon → Exit) or the user gives up.
!macro WAIT_FOR_APP_EXIT UN
Function ${UN}WaitForAppExit
  ${Do}
    ${IfNot} ${FileExists} "$INSTDIR\${EXE_NAME}.exe"
      Return
    ${EndIf}
    ClearErrors
    FileOpen $0 "$INSTDIR\${EXE_NAME}.exe" a
    ${IfNot} ${Errors}
      FileClose $0
      Return
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME} is running. Quit it (tray icon, Exit), then choose Retry." /SD IDCANCEL IDRETRY +2
    Abort
  ${Loop}
FunctionEnd
!macroend
!insertmacro WAIT_FOR_APP_EXIT ""
!insertmacro WAIT_FOR_APP_EXIT "un."

; ───────────────────────────── install ─────────────────────────────

Section "${PRODUCT_NAME}" SecApp
  SectionIn RO
  Call WaitForAppExit
  ; An earlier version: its own uninstaller removes its files (and keeps the user data).
  ${If} ${FileExists} "$INSTDIR\Uninstall ${PRODUCT_NAME}.exe"
    DetailPrint "Removing the previous version"
    ExecWait '"$INSTDIR\Uninstall ${PRODUCT_NAME}.exe" /S /KEEPDATA _?=$INSTDIR'
    Delete "$INSTDIR\Uninstall ${PRODUCT_NAME}.exe"
  ${EndIf}
  SetOutPath "$INSTDIR"
  File /r "${APP_DIR}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall ${PRODUCT_NAME}.exe"

  !define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_KEY}"
  WriteRegStr HKCU "${ARP}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ARP}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" "$INSTDIR\${EXE_NAME}.exe,0"
  WriteRegStr HKCU "${ARP}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ARP}" "UninstallString" '"$INSTDIR\Uninstall ${PRODUCT_NAME}.exe"'
  WriteRegStr HKCU "${ARP}" "QuietUninstallString" '"$INSTDIR\Uninstall ${PRODUCT_NAME}.exe" /S'
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${ARP}" "EstimatedSize" "$0"
SectionEnd

Section "Start menu shortcut" SecStartMenu
  CreateShortcut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\${EXE_NAME}.exe" "" "$INSTDIR\${EXE_NAME}.exe" 0
SectionEnd

Section /o "Desktop shortcut" SecDesktop
  CreateShortcut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${EXE_NAME}.exe" "" "$INSTDIR\${EXE_NAME}.exe" 0
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecApp} "The app (Electron and the port), about 300 MB."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecStartMenu} "A shortcut in the Start menu."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "A shortcut on the desktop."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; ───────────────────────────── uninstall ─────────────────────────────

Section "Uninstall"
  Call un.WaitForAppExit
  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  ; the login item the app writes when "Start with Windows" is on (src/main/autostart.ts)
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${LOGIN_ITEM_NAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${LOGIN_ITEM_NAME}"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_KEY}"

  !include "${FILES_NSH}"
  Delete "$INSTDIR\Uninstall ${PRODUCT_NAME}.exe"
  RMDir "$INSTDIR"

  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/KEEPDATA" $1
  ${If} ${Errors}
  ${AndIfNot} ${Silent}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your settings, profiles and logs ($APPDATA\evnia-offline and $APPDATA\EvniaServe-offline)?" IDNO keep
    RMDir /r "$APPDATA\evnia-offline"
    RMDir /r "$APPDATA\EvniaServe-offline"
    RMDir /r "$TEMP\EvniaServe-offline"
    keep:
  ${EndIf}
SectionEnd
