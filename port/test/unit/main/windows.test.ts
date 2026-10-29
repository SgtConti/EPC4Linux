// The Windows build's main-process pieces that run without Windows: path rules (win32-path.ts, the preload, the path
// guard, local: URLs, file: roots), folder names, the vendor's app picker and login item, the tray, the foreground
// tracker, Dynamic Lighting, the power plan's display timeout and the idle release, the shortcut identity, and the
// bound-app icons. The koffi bindings themselves only load on Windows.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { test } from 'node:test';
import { createLogger, silentSink } from '../../../src/backend/core/log.ts';
import { genAppIcon } from '../../../src/backend/theme/app-binding.ts';
import { defaultAppTempDir, serveDataName, WINDOWS_SERVE_DATA_NAME } from '../../../src/backend/theme/paths.ts';
import { usbAccessHint, USB_PERMISSION_HINT, WINDOWS_USB_ACCESS_HINT } from '../../../src/backend/usb/errors.ts';
import { applyWindowsAutostart, OPEN_AS_HIDDEN, WINDOWS_LOGIN_ITEM_NAME } from '../../../src/main/autostart.ts';
import { DESKTOP_IDLE_FALLBACK_S, DESKTOP_IDLE_MARGIN_S, DesktopIdleWatch, parsePowercfgVideoIdle, POWERCFG_VIDEOIDLE_ARGS } from '../../../src/main/desktop-idle.ts';
import { sanitizeOpenDialogOptions } from '../../../src/main/dialog-options.ts';
import { isPlainDrivePath } from '../../../src/main/fs-guard.ts';
import { localUrlToPath } from '../../../src/main/local-protocol.ts';
import { isAllowedFileUrl } from '../../../src/main/network-guard.ts';
import { resolveAppPaths, userDataName, userRuntimeDir, WINDOWS_USER_DATA_NAME } from '../../../src/main/paths.ts';
import { basename as wbasename, join as wjoin } from '../../../src/main/shared/win32-path.ts';
import { WINDOWS_APP_USER_MODEL_ID, WINDOWS_PRODUCT_NAME } from '../../../src/main/shared/windows-identity.ts';
import { trayHostAvailable } from '../../../src/main/tray-host.ts';
import { DYNAMIC_LIGHTING_ABSENT, DynamicLightingProbe, dynamicLightingState } from '../../../src/main/win-dynamic-lighting.ts';
import { WindowsForegroundTracker, type ForegroundWindowApi } from '../../../src/main/win-foreground.ts';
import { displayRequiredProbe, ES_DISPLAY_REQUIRED } from '../../../src/main/win-power.ts';
import { installerShortcuts, updateShortcutIdentity } from '../../../src/main/win-shortcuts.ts';
import { createPreloadApi, type IpcRendererLike } from '../../../src/preload/api.ts';
import type { CommandRunner } from '../../../src/main/child-process.ts';

const log = createLogger('test', silentSink);

test('win32 join/basename match node:path.win32', () => {
  const joins: string[][] = [
    ['C:\\Users\\u\\AppData\\Roaming\\evnia-offline', 'ImageCache', '34M2C8600', 'normal.png'],
    ['C:\\Users\\u\\AppData\\Roaming\\evnia-offline', 'Default'],
    ['C:/Users/u', '../v', './w'],
    ['C:\\a', '..\\..\\..', 'b'],
    ['C:', 'x'],
    ['C:\\', 'x'],
    ['a', '', 'b\\'],
    ['\\\\server\\share\\dir', 'f.txt'],
    ['\\\\server\\share', '..', 'x'],
    ['\\a', '\\b'],
    ['', 'x'],
    [''],
    ['..', 'x'],
    ['C:\\a\\', '\\b\\'],
  ];
  for (const parts of joins) assert.equal(wjoin(...parts), win32.join(...parts), JSON.stringify(parts));
  const bases: [string, string?][] = [
    ['C:\\Users\\u\\Desktop\\Gaming.pcenter', '.pcenter'],
    ['C:\\Users\\u\\Desktop\\Gaming.pcenter'],
    ['C:/Users/u/x.macro', '.macro'],
    ['C:\\dir\\', undefined],
    ['C:\\', undefined],
    ['C:x.pcenter', '.pcenter'],
    ['x.pcenter', '.pcenter'],
    ['.pcenter', '.pcenter'],
    ['\\\\server\\share\\a.pcenter', '.pcenter'],
    ['a\\\\', undefined],
  ];
  for (const [p, ext] of bases) assert.equal(wbasename(p, ext), win32.basename(p, ext), JSON.stringify([p, ext]));
});

test('the preload follows the platform: Windows paths for pathJoin/getBaseName, and __EVNIA__.platform', () => {
  const ipc: IpcRendererLike = {
    send: () => undefined,
    sendSync: () => ({ store: {}, hubToken: 't', experimental: { eneFrameBurst: false, forcedByEnv: false } }),
    invoke: async () => undefined,
    on: () => undefined,
    once: () => undefined,
    removeListener: () => undefined,
  };
  const quiet = { warn: () => undefined, error: () => undefined };
  const win = createPreloadApi(ipc, quiet, 'win32');
  assert.equal(win.nodeApi.pathJoin('C:\\Users\\u\\AppData\\Roaming\\evnia-offline', 'ImageCache', 'M', 'normal.png'), 'C:\\Users\\u\\AppData\\Roaming\\evnia-offline\\ImageCache\\M\\normal.png');
  assert.equal(win.nodeApi.getBaseName('C:\\Users\\u\\Desktop\\Gaming.pcenter', '.pcenter'), 'Gaming');
  assert.equal(win.evnia.platform, 'win32');
  const linux = createPreloadApi(ipc, quiet, 'linux');
  assert.equal(linux.nodeApi.pathJoin('/home/u/.config/evnia', 'x'), '/home/u/.config/evnia/x');
  assert.equal(linux.evnia.platform, 'linux');
});

test('Windows folders of their own: evnia-offline, EvniaServe-offline, %TEMP%\\EvniaServe-offline', () => {
  assert.equal(userDataName('win32'), WINDOWS_USER_DATA_NAME);
  assert.equal(userDataName('linux'), 'evnia');
  assert.equal(serveDataName('win32'), WINDOWS_SERVE_DATA_NAME);
  assert.equal(serveDataName('linux'), 'EvniaServe');
  const p = resolveAppPaths('/app', '/appdata', '/tmp/run', 'win32');
  assert.equal(p.userData, join('/appdata', 'evnia-offline'));
  assert.equal(p.serveDataDir, join('/appdata', 'EvniaServe-offline'));
  assert.equal(p.debugFlag, join('/tmp/run', 'evnia-offline-debug-open.tmp'));
  assert.equal(p.firstRunMarker, join('/appdata', 'evnia-offline', 'evnia-offline-first-run'));
  assert.equal(defaultAppTempDir({ XDG_RUNTIME_DIR: '/run/user/1000' }, 'win32'), join(tmpdir(), 'EvniaServe-offline'), 'XDG does not apply on Windows');
  assert.equal(userRuntimeDir({ XDG_RUNTIME_DIR: '/tmp' }, 'win32'), tmpdir(), 'an MSYS2 XDG_RUNTIME_DIR is ignored');
  assert.equal(defaultAppTempDir({ XDG_RUNTIME_DIR: '/run/user/1000' }, 'linux'), '/run/user/1000/EvniaServe');
});

test("Windows keeps the vendor's ['exe'] application picker", () => {
  const request = { title: 'Select', filters: [{ name: 'Application', extensions: ['exe'] }] };
  assert.deepEqual(sanitizeOpenDialogOptions(request, 'win32'), { title: 'Select', filters: [{ name: 'Application', extensions: ['exe'] }], properties: ['openFile'] });
  assert.deepEqual(sanitizeOpenDialogOptions(request, 'linux').filters?.[0], { name: 'Applications', extensions: ['desktop'] });
});

test('the Windows notification area always counts as a tray host', async () => {
  assert.equal(await trayHostAvailable({}, 'win32'), true);
});

test('Windows paths the guard accepts: drive letters only, no UNC, device namespace or alternate data stream', () => {
  for (const ok of ['C:\\Users\\u\\x.pcenter', 'c:/Users/u/x.png', 'D:\\']) assert.equal(isPlainDrivePath(ok), true, ok);
  for (const bad of ['\\\\server\\share\\x.png', '//server/share/x.png', '\\\\?\\C:\\x', '\\\\.\\COM1', 'C:\\x.pcenter:stream', 'C:x', '\\x', '/x', ''])
    assert.equal(isPlainDrivePath(bad), false, bad);
});

test('local: URLs on Windows: the slashes before the drive letter go, UNC and relative paths are refused', () => {
  assert.equal(localUrlToPath('local:///C:\\Users\\u\\AppData\\Roaming\\evnia-offline\\ImageCache\\M\\normal.png', 'win32'), 'C:\\Users\\u\\AppData\\Roaming\\evnia-offline\\ImageCache\\M\\normal.png');
  assert.equal(localUrlToPath('local:///C:/Users/u/My%20Pictures/a.png?x=1', 'win32'), 'C:/Users/u/My Pictures/a.png');
  assert.equal(localUrlToPath('local:////server/share/a.png', 'win32'), null);
  assert.equal(localUrlToPath('local:///\\\\server\\share\\a.png', 'win32'), null);
  assert.equal(localUrlToPath('local:///relative/a.png', 'win32'), null);
  assert.equal(localUrlToPath('local:///C:\\a%00.png', 'win32'), null);
  assert.equal(localUrlToPath('local:///home/u/a.png', 'linux'), '/home/u/a.png');
});

test('file: roots compare ignoring case on Windows', () => {
  const u = new URL('file:///opt/App/Resources/app.asar/vendor-ui/index.html');
  assert.equal(isAllowedFileUrl(u, ['/opt/app/resources/app.asar'], 'win32'), true);
  assert.equal(isAllowedFileUrl(u, ['/opt/app/resources/app.asar'], 'linux'), false);
  assert.equal(isAllowedFileUrl(new URL('file:///opt/app/resources/other'), ['/opt/app/resources/app.asar'], 'win32'), false);
});

test("the Windows login item is the vendor's setLoginItemSettings, under the build's own value name", () => {
  const calls: unknown[] = [];
  const app = { setLoginItemSettings: (s: unknown) => void calls.push(s) };
  const exe = 'C:\\Users\\u\\AppData\\Local\\Programs\\Evnia Precision Center Offline\\evnia-precision-center.exe';
  applyWindowsAutostart({ enabled: true, minimized: true, execPath: exe, app, log });
  applyWindowsAutostart({ enabled: true, minimized: false, execPath: exe, app, log });
  applyWindowsAutostart({ enabled: false, minimized: true, execPath: exe, app, log });
  assert.deepEqual(calls, [
    { openAtLogin: true, path: exe, args: [OPEN_AS_HIDDEN], name: WINDOWS_LOGIN_ITEM_NAME },
    { openAtLogin: true, path: exe, args: [], name: WINDOWS_LOGIN_ITEM_NAME },
    { openAtLogin: false, path: exe, args: [OPEN_AS_HIDDEN], name: WINDOWS_LOGIN_ITEM_NAME },
  ]);
  const installer = readFileSync(join(import.meta.dirname, '..', '..', '..', 'packaging', 'win', 'installer.nsi'), 'utf8');
  assert.match(installer, /DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "\$\{LOGIN_ITEM_NAME\}"/, 'the uninstaller removes it');
  applyWindowsAutostart({ enabled: true, minimized: true, execPath: exe, app: { setLoginItemSettings: () => { throw new Error('denied'); } }, log });
});

test('foreground app on Windows: the foreground process image; our own windows keep the last app; release forgets it', async () => {
  let pid: number | null = 4200;
  const images = new Map([[4200, 'C:\\Games\\game.exe'], [4300, 'C:\\Windows\\explorer.exe'], [77, 'C:\\Apps\\evnia-precision-center.exe']]);
  const api: ForegroundWindowApi = { foregroundProcessId: () => pid, processImagePath: (p) => images.get(p) ?? null };
  const t = new WindowsForegroundTracker({ log, selfExe: 'C:\\APPS\\evnia-precision-center.exe', selfPid: 77, api });
  assert.equal(t.current(), 'C:\\Games\\game.exe');
  assert.deepEqual(t.currentApp(), { exe: 'C:\\Games\\game.exe', wmClass: null, appId: null });
  pid = 77; // our own window
  assert.equal(t.current(), 'C:\\Games\\game.exe');
  pid = 9999; // a protected process: no image
  assert.equal(t.current(), 'C:\\Games\\game.exe');
  pid = null; // nothing focused
  assert.equal(t.current(), 'C:\\Games\\game.exe');
  pid = 4300;
  assert.equal(t.current(), 'C:\\Windows\\explorer.exe');
  t.release();
  pid = null;
  assert.equal(t.current(), null);

  // the binding loads on the first call, which answers null
  let loads = 0;
  const lazy = new WindowsForegroundTracker({ log, selfExe: 'x', api: async () => (loads++, api) });
  pid = 4200;
  assert.equal(lazy.current(), null);
  await new Promise((r) => setImmediate(r));
  assert.equal(lazy.current(), 'C:\\Games\\game.exe');
  assert.equal(loads, 1);
  const broken = new WindowsForegroundTracker({ log, selfExe: 'x', api: async () => { throw new Error('no koffi'); } });
  assert.equal(broken.current(), null);
  await new Promise((r) => setImmediate(r));
  assert.equal(broken.current(), null, 'unavailable: inert, no retry storm');
});

test("Dynamic Lighting: the vendor's 1/0/-1 from AmbientLightingEnabled; the first answer waits for the binding", async () => {
  assert.equal(dynamicLightingState(() => 1), 1);
  assert.equal(dynamicLightingState(() => 2), 1);
  assert.equal(dynamicLightingState(() => 0), 0);
  assert.equal(dynamicLightingState(() => null), DYNAMIC_LIGHTING_ABSENT);
  assert.equal(dynamicLightingState(() => { throw new Error('denied'); }), DYNAMIC_LIGHTING_ABSENT);
  let loads = 0;
  const probe = new DynamicLightingProbe(log, async () => (loads++, () => 1));
  assert.equal(await probe.enabled(), 1);
  assert.equal(await probe.enabled(), 1);
  assert.equal(loads, 1);
  assert.equal(await new DynamicLightingProbe(log, async () => { throw new Error('no koffi'); }).enabled(), DYNAMIC_LIGHTING_ABSENT);
});

const POWERCFG_EN = `Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)
  GUID Alias: SCHEME_BALANCED
  Subgroup GUID: 7516b95f-f776-4464-8c53-06167f40cc99  (Display)
    GUID Alias: SUB_VIDEO
    Power Setting GUID: 3c0bc021-c8a8-4e07-a973-6b14cbcb2b7e  (Turn off display after)
      GUID Alias: VIDEOIDLE
      Minimum Possible Setting: 0x00000000
      Maximum Possible Setting: 0xffffffff
      Possible Settings increment: 0x00000001
      Possible Settings units: Seconds
    Current AC Power Setting Index: 0x00000258
    Current DC Power Setting Index: 0x0000012c
`;
const POWERCFG_DE = POWERCFG_EN.replace('Current AC Power Setting Index', 'Index der aktuellen Wechselstromeinstellung')
  .replace('Current DC Power Setting Index', 'Index der aktuellen Gleichstromeinstellung')
  .replace(/0x00000258/, '0x00000000')
  .replace(/\n/g, '\r\n');

test("the power plan's display timeout: AC or DC index, whatever the language; 0 is never", () => {
  assert.deepEqual(POWERCFG_VIDEOIDLE_ARGS, ['/query', 'SCHEME_CURRENT', 'SUB_VIDEO', 'VIDEOIDLE']);
  assert.equal(parsePowercfgVideoIdle(POWERCFG_EN, false), 600);
  assert.equal(parsePowercfgVideoIdle(POWERCFG_EN, true), 300);
  assert.equal(parsePowercfgVideoIdle(POWERCFG_DE, false), null);
  assert.equal(parsePowercfgVideoIdle(POWERCFG_DE, true), 300);
  assert.equal(parsePowercfgVideoIdle('Invalid Parameters', false), undefined);
});

test('idle release on Windows: at the timeout less the margin; a display another app requires reopens it for one timeout', async () => {
  let idle = 0;
  let now = 0;
  let required = false;
  let reads = 0;
  const run: CommandRunner = async (cmd) => (cmd === 'powercfg' ? { ok: true, stdout: POWERCFG_EN.replace('0x00000258', '0x0000003c') } : { ok: false, stdout: '', error: 'ENOENT' });
  const watch = new DesktopIdleWatch({
    log,
    run,
    env: {},
    idleSeconds: () => idle,
    onBattery: () => false,
    selfExe: 'C:\\x\\evnia-precision-center.exe',
    platform: 'win32',
    displayRequired: async () => (reads++, required),
    now: () => now,
  });
  const tick = async (seconds: number) => {
    idle += seconds;
    now += seconds * 1000;
    const r = watch.shouldRelease();
    await new Promise((res) => setImmediate(res));
    return r;
  };
  await new Promise((res) => setImmediate(res));
  assert.equal(watch.timeoutSeconds, 60);
  assert.equal(await tick(30), false);
  assert.equal(await tick(60 - DESKTOP_IDLE_MARGIN_S - 30 - 1), false, 'not before the timeout less the margin (not early like X11)');
  assert.equal(await tick(1), true, 'released at 45 s');
  assert.equal(await tick(1), true);
  assert.equal(reads, 0, 'the execution state is read only once the release has settled');
  required = true; // a film plays: the player keeps the display on
  assert.equal(await tick(1), true);
  assert.equal(reads, 1);
  assert.equal(await tick(1), false, 'another application keeps the display on: open again');
  assert.equal(await tick(30), false, 'and it stays open (our own request now counts too, so it is not read)');
  assert.equal(reads, 1);
  required = false; // the film is paused
  assert.equal(await tick(31), true, 'after one timeout the next release looks again');
  assert.equal(await tick(2), true);
  assert.equal(reads, 2);
  assert.equal(await tick(10), true, 'nothing else needs the display: the release holds');
  idle = 0; // input
  assert.equal(await tick(1), false);
});

test('idle release on Windows without powercfg: the fallback timeout', async () => {
  const watch = new DesktopIdleWatch({
    log,
    run: async () => ({ ok: false, stdout: '', error: 'ENOENT' }),
    env: {},
    idleSeconds: () => 0,
    onBattery: () => false,
    selfExe: 'x',
    platform: 'win32',
  });
  await new Promise((res) => setImmediate(res));
  assert.equal(watch.timeoutSeconds, DESKTOP_IDLE_FALLBACK_S);
});

test('the execution-state probe: ES_DISPLAY_REQUIRED, false when unreadable', async () => {
  assert.equal(await displayRequiredProbe(log, async () => () => ES_DISPLAY_REQUIRED | 0x80000000)(), true);
  assert.equal(await displayRequiredProbe(log, async () => () => 0x1)(), false);
  assert.equal(await displayRequiredProbe(log, async () => () => { throw new Error('status'); })(), false);
  assert.equal(await displayRequiredProbe(log, async () => { throw new Error('no koffi'); })(), false);
});

test("the installer's shortcuts get the AppUserModelID, only when they point at this executable", () => {
  const exe = 'C:\\Users\\u\\AppData\\Local\\Programs\\Evnia Precision Center Offline\\evnia-precision-center.exe';
  const [start, desktop] = installerShortcuts('C:\\Users\\u\\AppData\\Roaming', 'C:\\Users\\u\\Desktop');
  assert.equal(start, join('C:\\Users\\u\\AppData\\Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${WINDOWS_PRODUCT_NAME}.lnk`));
  assert.equal(desktop, join('C:\\Users\\u\\Desktop', `${WINDOWS_PRODUCT_NAME}.lnk`));
  const links = new Map<string, Electron.ShortcutDetails>([
    [start, { target: exe.toUpperCase() }],
    [desktop, { target: 'C:\\Other\\other.exe' }],
  ]);
  const writes: Array<[string, string, Electron.ShortcutDetails]> = [];
  const shell = {
    readShortcutLink: (p: string) => {
      const l = links.get(p);
      if (!l) throw new Error('not found');
      return l;
    },
    writeShortcutLink: (p: string, op: unknown, d?: unknown) => (writes.push([p, op as string, d as Electron.ShortcutDetails]), true),
  } as unknown as Parameters<typeof updateShortcutIdentity>[0]['shell'];
  const app = { getPath: (n: string) => (n === 'appData' ? 'C:\\Users\\u\\AppData\\Roaming' : 'C:\\Users\\u\\Desktop') } as Parameters<typeof updateShortcutIdentity>[0]['app'];
  updateShortcutIdentity({ execPath: exe, shell, app, log });
  assert.deepEqual(writes, [[start, 'update', { target: exe.toUpperCase(), appUserModelId: WINDOWS_APP_USER_MODEL_ID }]]);
  links.set(start, { target: exe, appUserModelId: WINDOWS_APP_USER_MODEL_ID });
  writes.length = 0;
  updateShortcutIdentity({ execPath: exe, shell, app, log });
  assert.deepEqual(writes, [], 'already carries it');
});

test('USB access hint: udev on Linux, the vendor app holding WinUSB on Windows', () => {
  assert.equal(usbAccessHint('linux'), USB_PERMISSION_HINT);
  assert.equal(usbAccessHint('win32'), WINDOWS_USB_ACCESS_HINT);
  assert.match(WINDOWS_USB_ACCESS_HINT, /EvniaServe/);
});

test('bound-app icons from the host (Windows): a drive path of a file, written as a fresh PNG in PATH_APP_TEMP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evnia-win-icon-'));
  try {
    const exe = join(dir, 'game.exe');
    writeFileSync(exe, 'MZ');
    const temp = join(dir, 'temp');
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const asked: string[] = [];
    const iconPng = async (p: string) => (asked.push(p), png);
    // On Linux a drive-letter path never exists, so the file check fails there; the rule is what this test pins.
    assert.equal(await genAppIcon(exe, temp, log, {}, iconPng), '', 'not a drive path');
    assert.equal(await genAppIcon('\\\\server\\share\\game.exe', temp, log, {}, iconPng), '');
    assert.equal(await genAppIcon('C:\\missing\\game.exe', temp, log, {}, iconPng), '', 'no such file');
    assert.deepEqual(asked, [], 'the host is not asked for anything but an existing local file');
    // On Linux "C:/game.exe" is relative: a "C:" folder in the working directory stands in for the drive.
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      mkdirSync('C:');
      writeFileSync('C:/game.exe', 'MZ');
      const first = await genAppIcon('C:/game.exe', temp, log, {}, iconPng);
      const second = await genAppIcon('C:/game.exe', temp, log, {}, iconPng);
      assert.match(first, /[\\/]\d+\.png$/);
      assert.match(second, /[\\/]\d+(_1)?\.png$/);
      assert.notEqual(first, second, 'an icon of the same second gets a suffix');
      assert.deepEqual(readFileSync(first), Buffer.from(png));
      assert.deepEqual(asked, ['C:/game.exe', 'C:/game.exe']);
      assert.equal(await genAppIcon('C:/game.exe', temp, log, {}, async () => null), '', 'no icon');
    } finally {
      process.chdir(cwd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the installer script: per-user, every define the build passes, no recursive delete of the install folder', () => {
  const nsi = readFileSync(join(import.meta.dirname, '..', '..', '..', 'packaging', 'win', 'installer.nsi'), 'utf8');
  const code = nsi.split('\n').filter((l) => !l.trimStart().startsWith(';')).join('\n');
  assert.match(code, /^RequestExecutionLevel user$/m);
  assert.match(code, /^InstallDir "\$LOCALAPPDATA\\Programs\\\$\{PRODUCT_NAME\}"$/m);
  for (const d of ['PRODUCT_NAME', 'EXE_NAME', 'VERSION', 'VI_VERSION', 'PUBLISHER', 'UNINSTALL_KEY', 'LOGIN_ITEM_NAME', 'APP_DIR', 'FILES_NSH', 'ICON', 'NOTICE_FILE', 'OUT_FILE']) {
    assert.ok(code.includes(`\${${d}}`), `uses ${d}`);
  }
  assert.doesNotMatch(code, /RMDir \/r "\$INSTDIR/, 'only the listed files are removed');
  assert.match(code, /!include "\$\{FILES_NSH\}"/);
  for (const dir of ['evnia-offline', 'EvniaServe-offline']) assert.ok(code.includes(`RMDir /r "$APPDATA\\${dir}"`), `user data ${dir} only on request`);
  assert.ok(readdirSync(join(import.meta.dirname, '..', '..', '..', 'packaging', 'win')).includes('NOTICE.txt'));
});
