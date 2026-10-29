// The Windows build's names, shared by the app (src/main) and the installer build (scripts/package-win.mjs, which
// passes them to packaging/win/installer.nsi). Every one differs from the vendor's own installation ("Evnia Precision
// Center", %LOCALAPPDATA%\Programs\Evnia Precision Center, %APPDATA%\evnia), so the two can be installed side by side
// and the uninstaller of one never touches the other.

/** Start menu and desktop shortcut, Apps & features entry, install folder (%LOCALAPPDATA%\Programs\<this>). */
export const WINDOWS_PRODUCT_NAME = 'Evnia Precision Center Offline';
/** The executable, evnia-precision-center.exe: the Linux command name (the vendor's is "Evnia Precision Center.exe"). */
export const WINDOWS_EXECUTABLE_NAME = 'evnia-precision-center';
/** AppUserModelID of the process and of its shortcuts (win-shortcuts.ts), so taskbar pins and windows group together. */
export const WINDOWS_APP_USER_MODEL_ID = 'EvniaPrecisionCenter.Offline';
/** HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\<this>, written by the installer. */
export const WINDOWS_UNINSTALL_KEY = 'EvniaPrecisionCenterOffline';
/** HKCU\Software\Microsoft\Windows\CurrentVersion\Run value of the login item (autostart.ts). */
export const WINDOWS_LOGIN_ITEM_NAME = 'EvniaPrecisionCenterOffline';
