// Login autostart through the XDG Autostart spec (01 §10.1 #18 Adapt, 13 §12.1).
//
// Vendor: app.setLoginItemSettings({openAtLogin: autoStartup, args: [autoStartupMinimize ? "--openAsHidden" : ""]})
// on every start() and on the setAutoStartUp IPC, packaged builds only. setLoginItemSettings is a
// no-op on Linux, so the port writes ~/.config/autostart/evnia-precision-center.desktop instead
// (removed when autostart is off) with the same --openAsHidden semantics. The Windows build uses
// setLoginItemSettings like the vendor (an HKCU\…\Run value), under a value name of its own (applyWindowsAutostart).
// The macOS build writes a launchd agent, ~/Library/LaunchAgents/<MACOS_LAUNCH_AGENT_LABEL>.plist (applyMacAutostart):
// setLoginItemSettings registers the app with SMAppService there, which ignores arguments, so --openAsHidden could not
// be passed. launchd loads the agents of that folder at the next login (RunAtLoad); macOS lists it under System
// Settings → General → Login Items as an item that runs in the background, where the user can switch it off as well.

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { App } from 'electron';
import type { Logger } from '../backend/types.ts';
import { MACOS_LAUNCH_AGENT_LABEL } from './shared/macos-identity.ts';
import { WINDOWS_LOGIN_ITEM_NAME } from './shared/windows-identity.ts';

export const AUTOSTART_FILE = 'evnia-precision-center.desktop';
export const OPEN_AS_HIDDEN = '--openAsHidden';

/** Desktop Entry spec "Exec key": quote arguments that contain reserved characters. */
export function quoteExecArg(arg: string): string {
  const escapedPercent = arg.replace(/%/g, '%%');
  if (!/[\s"'\\><~|&;$*?#()`]/.test(escapedPercent) && escapedPercent.length > 0) return escapedPercent;
  return `"${escapedPercent.replace(/(["`$\\])/g, '\\$1')}"`;
}

/** The package's /usr/bin launcher: it picks XWayland on Cinnamon Wayland (packaging/deb/evnia-precision-center.sh). */
export const LAUNCHER = '/usr/bin/evnia-precision-center';

/**
 * argv for the autostart entry: the launcher when installed, so the login start gets the same platform
 * choice as the menu entry, else the executable itself.
 */
export function autostartCommand(execPath: string, launcherExists: (path: string) => boolean = existsSync): string[] {
  return [launcherExists(LAUNCHER) ? LAUNCHER : execPath];
}

export function autostartDesktopEntry(command: readonly string[], minimized: boolean): string {
  const exec = [...command, ...(minimized ? [OPEN_AS_HIDDEN] : [])].map(quoteExecArg).join(' ');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Evnia Precision Center',
    'Comment=Philips Evnia monitor control (offline)',
    `Exec=${exec}`,
    'Icon=evnia-precision-center',
    'Terminal=false',
    'NoDisplay=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

export function autostartDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/') ? env.XDG_CONFIG_HOME : join(homedir(), '.config');
  return join(base, 'autostart');
}

export interface AutostartOptions {
  enabled: boolean;
  minimized: boolean;
  /** argv that launches the installed app, from autostartCommand(). */
  command: readonly string[];
  dir: string;
  log: Logger;
}

/** Create or remove the autostart entry. Never throws. */
export function applyAutostart(opts: AutostartOptions): void {
  const file = join(opts.dir, AUTOSTART_FILE);
  try {
    if (!opts.enabled) {
      rmSync(file, { force: true });
      opts.log.info('Autostart disabled');
      return;
    }
    mkdirSync(opts.dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, autostartDesktopEntry(opts.command, opts.minimized), { mode: 0o644 });
    renameSync(tmp, file);
    opts.log.info(`Autostart enabled${opts.minimized ? ' (hidden)' : ''}: ${file}`);
  } catch (e) {
    opts.log.error('Cannot update autostart entry', e);
  }
}

/**
 * The Windows build's value under HKCU\Software\Microsoft\Windows\CurrentVersion\Run (Electron's `name`; it would
 * otherwise be the AppUserModelID). The uninstaller deletes the same value (packaging/win/installer.nsi).
 */
export { WINDOWS_LOGIN_ITEM_NAME };

export interface WindowsAutostartOptions {
  enabled: boolean;
  minimized: boolean;
  /** process.execPath: the installed executable. */
  execPath: string;
  app: Pick<App, 'setLoginItemSettings'>;
  log: Logger;
}

/** The Windows login item: the vendor's setLoginItemSettings call, with no empty argument when not minimized. Never throws. */
export function applyWindowsAutostart(opts: WindowsAutostartOptions): void {
  try {
    opts.app.setLoginItemSettings({
      openAtLogin: opts.enabled,
      path: opts.execPath,
      args: opts.minimized ? [OPEN_AS_HIDDEN] : [],
      name: WINDOWS_LOGIN_ITEM_NAME,
    });
    opts.log.info(opts.enabled ? `Autostart enabled${opts.minimized ? ' (hidden)' : ''}: Run\\${WINDOWS_LOGIN_ITEM_NAME}` : 'Autostart disabled');
  } catch (e) {
    opts.log.error('Cannot update the login item', e);
  }
}

/** ~/Library/LaunchAgents: the macOS login agents of this user. */
export function macLaunchAgentsDir(home: string = homedir()): string {
  return join(home, 'Library', 'LaunchAgents');
}

/** XML property-list string content: the five predefined entities. */
export function plistString(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * The launchd agent that starts the app at login: `execPath` (the executable inside the bundle) with --openAsHidden when
 * minimized. Interactive: launchd gives it the priority of a foreground app; Aqua: only in a graphical login session.
 */
export function macLaunchAgentPlist(execPath: string, minimized: boolean, label: string = MACOS_LAUNCH_AGENT_LABEL): string {
  const args = [execPath, ...(minimized ? [OPEN_AS_HIDDEN] : [])];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t<string>${plistString(label)}</string>`,
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...args.map((a) => `\t\t<string>${plistString(a)}</string>`),
    '\t</array>',
    '\t<key>RunAtLoad</key>',
    '\t<true/>',
    '\t<key>ProcessType</key>',
    '\t<string>Interactive</string>',
    '\t<key>LimitLoadToSessionType</key>',
    '\t<string>Aqua</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface MacAutostartOptions {
  enabled: boolean;
  minimized: boolean;
  /** process.execPath: the executable inside the installed bundle. */
  execPath: string;
  /** ~/Library/LaunchAgents (macLaunchAgentsDir). */
  dir: string;
  log: Logger;
}

/** Create, update or remove the macOS login agent. Never throws. */
export function applyMacAutostart(opts: MacAutostartOptions): void {
  const file = join(opts.dir, `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
  try {
    if (!opts.enabled) {
      rmSync(file, { force: true });
      opts.log.info('Autostart disabled');
      return;
    }
    mkdirSync(opts.dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, macLaunchAgentPlist(opts.execPath, opts.minimized), { mode: 0o644 });
    renameSync(tmp, file);
    opts.log.info(`Autostart enabled${opts.minimized ? ' (hidden)' : ''}: ${file}`);
  } catch (e) {
    opts.log.error('Cannot update the login agent', e);
  }
}
