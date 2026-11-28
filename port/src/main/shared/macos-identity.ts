// The macOS build's names, shared by the app (src/main) and the bundle build (scripts/package-mac.mjs). Like the Windows
// build's (windows-identity.ts), they differ from the vendor's: the bundle is "Evnia Precision Center Offline.app" and
// its data folders are ~/Library/Application Support/{evnia-offline,EvniaServe-offline} (paths.ts), so the port never
// shares state with any other Evnia Precision Center on the same Mac.

/** The bundle (<this>.app), its CFBundleName and main executable, the menu bar's application menu. */
export const MACOS_PRODUCT_NAME = 'Evnia Precision Center Offline';
/** CFBundleIdentifier. Not a domain of anyone's: the build is ad-hoc signed and never notarized. */
export const MACOS_BUNDLE_ID = 'local.evnia-precision-center.offline';
/** The login item's launchd label and the file name of its agent, ~/Library/LaunchAgents/<this>.plist (autostart.ts). */
export const MACOS_LAUNCH_AGENT_LABEL = `${MACOS_BUNDLE_ID}.login`;
