// The Windows build's shortcuts carry the process's AppUserModelID (index.ts sets it at start).
//
// Windows groups taskbar buttons and pins by that ID: windows of a process with an explicit ID and a shortcut without
// one count as two apps, so a pinned shortcut would get a second taskbar button once the app runs. The installer's
// NSIS shortcuts have no ID (NSIS cannot set one without a plugin); on each start of the installed app, the shortcuts
// it created (Start menu, and the desktop one if chosen) are given the ID through Electron's shell.writeShortcutLink
// "update", which changes only that property. Only shortcuts of exactly these names whose target is this executable
// are touched.

import { join } from 'node:path';
import type { App, Shell } from 'electron';
import type { Logger } from '../backend/types.ts';
import { WINDOWS_APP_USER_MODEL_ID, WINDOWS_PRODUCT_NAME } from './shared/windows-identity.ts';

export { WINDOWS_APP_USER_MODEL_ID };

/** The installer's shortcuts: per-user Start menu (%APPDATA%\Microsoft\Windows\Start Menu\Programs) and the desktop. */
export function installerShortcuts(appData: string, desktop: string): string[] {
  const file = `${WINDOWS_PRODUCT_NAME}.lnk`;
  return [join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', file), join(desktop, file)];
}

export interface ShortcutIdentityOptions {
  execPath: string;
  shell: Pick<Shell, 'readShortcutLink' | 'writeShortcutLink'>;
  app: Pick<App, 'getPath'>;
  log: Logger;
}

/** Give the installer's shortcuts the AppUserModelID where they lack it. Never throws. */
export function updateShortcutIdentity(o: ShortcutIdentityOptions): void {
  let paths: string[];
  try {
    paths = installerShortcuts(o.app.getPath('appData'), o.app.getPath('desktop'));
  } catch (e) {
    o.log.debug('Shortcut folders unknown', e);
    return;
  }
  for (const lnk of paths) {
    let link: Electron.ShortcutDetails;
    try {
      link = o.shell.readShortcutLink(lnk);
    } catch {
      continue; // not there (the desktop shortcut is optional) or not a shortcut
    }
    if (link.target.toLowerCase() !== o.execPath.toLowerCase() || link.appUserModelId === WINDOWS_APP_USER_MODEL_ID) continue;
    if (o.shell.writeShortcutLink(lnk, 'update', { target: link.target, appUserModelId: WINDOWS_APP_USER_MODEL_ID })) {
      o.log.info(`Shortcut ${lnk} now carries the AppUserModelID ${WINDOWS_APP_USER_MODEL_ID}`);
    } else {
      o.log.warn(`Cannot update the shortcut ${lnk}`);
    }
  }
}
