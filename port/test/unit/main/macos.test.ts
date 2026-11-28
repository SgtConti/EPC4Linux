// The macOS build's main-process pieces that run without a Mac: folder names, the USB hint, the app picker, the tray,
// the display-mode sources, the foreground tracker, the launchd login agent, and display sleep through pmset (the
// timeout, the other processes' assertions and the idle release). The I/O Registry binding only loads on macOS.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLogger, silentSink, type LogSink } from '../../../src/backend/core/log.ts';
import { defaultAppTempDir, serveDataName, WINDOWS_SERVE_DATA_NAME } from '../../../src/backend/theme/paths.ts';
import { MACOS_USB_ACCESS_HINT, usbAccessHint } from '../../../src/backend/usb/errors.ts';
import { applyMacAutostart, macLaunchAgentPlist, macLaunchAgentsDir, OPEN_AS_HIDDEN, plistString } from '../../../src/main/autostart.ts';
import type { CommandRunner } from '../../../src/main/child-process.ts';
import {
  DESKTOP_IDLE_FALLBACK_S,
  DESKTOP_IDLE_MARGIN_S,
  DesktopIdleWatch,
  otherDisplayAssertion,
  parsePmsetAssertions,
  parsePmsetDisplaySleep,
  parseScreenSaverIdleTime,
} from '../../../src/main/desktop-idle.ts';
import { sanitizeOpenDialogOptions } from '../../../src/main/dialog-options.ts';
import { cliSourcesFor } from '../../../src/main/display-sources.ts';
import { X11ForegroundTracker } from '../../../src/main/foreground-app.ts';
import { resolveAppPaths, userDataName, userRuntimeDir, WINDOWS_USER_DATA_NAME } from '../../../src/main/paths.ts';
import { MACOS_LAUNCH_AGENT_LABEL } from '../../../src/main/shared/macos-identity.ts';
import { trayHostAvailable } from '../../../src/main/tray-host.ts';

const log = createLogger('test', silentSink);
const EXE = '/Applications/Evnia Precision Center Offline.app/Contents/MacOS/Evnia Precision Center Offline';
const SELF_PID = 4242;

test('macOS folders of their own, like Windows: evnia-offline, EvniaServe-offline, $TMPDIR', () => {
  assert.equal(userDataName('darwin'), WINDOWS_USER_DATA_NAME);
  assert.equal(serveDataName('darwin'), WINDOWS_SERVE_DATA_NAME);
  const p = resolveAppPaths('/app', '/Users/u/Library/Application Support', tmpdir(), 'darwin');
  assert.equal(p.userData, '/Users/u/Library/Application Support/evnia-offline');
  assert.equal(p.serveDataDir, '/Users/u/Library/Application Support/EvniaServe-offline');
  assert.equal(p.backendLogsDir, '/Users/u/Library/Application Support/EvniaServe-offline/logs');
  assert.equal(p.debugFlag, join(tmpdir(), 'evnia-offline-debug-open.tmp'));
  assert.equal(defaultAppTempDir({ XDG_RUNTIME_DIR: '/run/user/501' }, 'darwin'), join(tmpdir(), 'EvniaServe-offline'), 'no XDG on macOS');
  assert.equal(userRuntimeDir({ XDG_RUNTIME_DIR: '/opt/x' }, 'darwin'), tmpdir());
  assert.equal(userRuntimeDir({ XDG_RUNTIME_DIR: '/run/user/1000' }, 'linux'), '/run/user/1000');
});

test('macOS: its USB hint, the vendor app picker passed through, a menu bar tray, no Linux display-mode sources', async () => {
  assert.equal(usbAccessHint('darwin'), MACOS_USB_ACCESS_HINT);
  assert.doesNotMatch(MACOS_USB_ACCESS_HINT, /udev|Task Manager/);
  const request = { title: 'Select', filters: [{ name: 'Application', extensions: ['exe'] }] };
  assert.deepEqual(sanitizeOpenDialogOptions(request, 'darwin'), { title: 'Select', filters: [{ name: 'Application', extensions: ['exe'] }], properties: ['openFile'] });
  assert.equal(await trayHostAvailable({}, 'darwin'), true);
  assert.deepEqual(cliSourcesFor({ DISPLAY: '/private/tmp/com.apple.launchd.x/org.xquartz:0' }, 'darwin'), [], 'an XQuartz DISPLAY is not the Mac');
  assert.deepEqual(cliSourcesFor({ DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }, 'linux'), ['xrandr']);
});

test('macOS has no foreground tracking: no xprop is started even with an XQuartz DISPLAY', () => {
  const lines: string[] = [];
  const sink: LogSink = (_level, _scope, args) => void lines.push(args.map(String).join(' '));
  const tracker = new X11ForegroundTracker({
    log: createLogger('fg', sink),
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' },
    selfExe: EXE,
    platform: 'darwin',
    run: async () => assert.fail('no command may run'),
  });
  assert.equal(tracker.currentApp(), null);
  assert.equal(tracker.current(), null);
  assert.deepEqual(lines, ['Foreground app tracking is not available on macOS; app-bound themes are inert']);
  tracker.dispose();
});

test('the login agent: the executable with --openAsHidden when minimized, XML-escaped', () => {
  const plist = macLaunchAgentPlist('/Users/a&b/Evnia <x>.app/Contents/MacOS/E', true);
  assert.match(plist, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<!DOCTYPE plist/);
  assert.match(plist, new RegExp(`<key>Label</key>\\n\\t<string>${MACOS_LAUNCH_AGENT_LABEL.replace(/\./g, '\\.')}</string>`));
  assert.ok(plist.includes('<string>/Users/a&amp;b/Evnia &lt;x&gt;.app/Contents/MacOS/E</string>'));
  assert.ok(plist.includes(`<string>${OPEN_AS_HIDDEN}</string>`));
  assert.match(plist, /<key>RunAtLoad<\/key>\n\t<true\/>/);
  assert.ok(!macLaunchAgentPlist(EXE, false).includes(OPEN_AS_HIDDEN));
  assert.equal(plistString(`"'`), '&quot;&apos;');
  assert.equal(macLaunchAgentsDir('/Users/u'), '/Users/u/Library/LaunchAgents');
});

test('the login agent is written, rewritten and removed in ~/Library/LaunchAgents', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'evnia-agents-')), 'LaunchAgents');
  try {
    const file = join(dir, `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    applyMacAutostart({ enabled: true, minimized: true, execPath: EXE, dir, log });
    assert.ok(readFileSync(file, 'utf8').includes(OPEN_AS_HIDDEN));
    applyMacAutostart({ enabled: true, minimized: false, execPath: EXE, dir, log });
    assert.ok(!readFileSync(file, 'utf8').includes(OPEN_AS_HIDDEN));
    applyMacAutostart({ enabled: false, minimized: false, execPath: EXE, dir, log });
    assert.equal(existsSync(file), false);
    applyMacAutostart({ enabled: false, minimized: false, execPath: EXE, dir, log }); // nothing to remove
  } finally {
    rmSync(join(dir, '..'), { recursive: true, force: true });
  }
});

// ───────────── display sleep (pmset) ─────────────

const PMSET = `System-wide power settings:
Currently in use:
 standby              1
 Sleep On Power Button 1
 hibernatefile        /var/vm/sleepimage
 powernap             1
 disksleep            10
 sleep                1 (sleep prevented by sharingd, powerd)
 hibernatemode        3
 ttyskeepawake        1
 displaysleep         10 (display sleep prevented by Evnia Precision Center Offline)
 tcpkeepalive         1
 lowpowermode         0
 womp                 1
`;

const ASSERTIONS_OURS = `2026-11-28 15:02:11 +0100
Assertion status system-wide:
   BackgroundTask                 0
   ApplePushServiceTask           0
   UserIsActive                   1
   PreventUserIdleDisplaySleep    1
   PreventSystemSleep             0
   ExternalMedia                  0
   PreventUserIdleSystemSleep     1
   NetworkClientActive            0
Listed by owning process:
   pid 140(WindowServer): [0x00002b5c00098c7f] 00:00:20 UserIsActive named: "com.apple.iohideventsystem.queue.tickle serviceID:100000441 name:AppleHIDKeyboardEvent product:Apple Internal Keyboard / Trackpad eventType:3"
	Timeout will fire in 160 secs Action=TimeoutActionRelease
   pid ${SELF_PID}(Evnia Precision Center Offline): [0x0000300000098d01] 00:05:05 PreventUserIdleDisplaySleep named: "Native desktop capture"
   pid 4250(Evnia Precision Center Offline Helper (GPU)): [0x0000300000098d02] 00:05:05 NoDisplaySleepAssertion named: "WebRTC"
   pid 98(coreaudiod): [0x0000300000098d09] 00:01:05 PreventUserIdleSystemSleep named: "com.apple.audio.context.preventuseridlesleep"
	Created for PID: 412.
Kernel Assertions: 0x4=USB
   id=500  level=255 0x4=USB mod=28/11/2026, 14:00 description=com.apple.usb.externaldevice.14100000 owner=AppleUSBHostDevice
Idle sleep preventers: IODisplayWrangler
`;

const ASSERTIONS_SAFARI = ASSERTIONS_OURS.replace(
  'Kernel Assertions',
  '   pid 412(Safari): [0x0000a1b200019c3e] 00:02:31 PreventUserIdleDisplaySleep named: "Video Wake Lock"\nKernel Assertions',
);

test('pmset: the display sleep in seconds, the screen saver start, the process assertions', () => {
  assert.equal(parsePmsetDisplaySleep(PMSET), 600);
  assert.equal(parsePmsetDisplaySleep(PMSET.replace(' displaysleep         10', ' displaysleep         0')), null, '0 = never');
  assert.equal(parsePmsetDisplaySleep('Currently in use:\n sleep 1\n'), undefined);
  assert.equal(parseScreenSaverIdleTime('300\n'), 300);
  assert.equal(parseScreenSaverIdleTime('0\n'), null);
  assert.equal(parseScreenSaverIdleTime(''), undefined);
  const list = parsePmsetAssertions(ASSERTIONS_SAFARI);
  assert.deepEqual(
    list.map((a) => [a.pid, a.process, a.type, a.name]),
    [
      [140, 'WindowServer', 'UserIsActive', 'com.apple.iohideventsystem.queue.tickle serviceID:100000441 name:AppleHIDKeyboardEvent product:Apple Internal Keyboard / Trackpad eventType:3'],
      [SELF_PID, 'Evnia Precision Center Offline', 'PreventUserIdleDisplaySleep', 'Native desktop capture'],
      [4250, 'Evnia Precision Center Offline Helper (GPU)', 'NoDisplaySleepAssertion', 'WebRTC'],
      [98, 'coreaudiod', 'PreventUserIdleSystemSleep', 'com.apple.audio.context.preventuseridlesleep'],
      [412, 'Safari', 'PreventUserIdleDisplaySleep', 'Video Wake Lock'],
    ],
  );
  assert.equal(otherDisplayAssertion(parsePmsetAssertions(ASSERTIONS_OURS), SELF_PID, EXE), null, 'ours and our helpers do not count; system sleep does not either');
  assert.equal(otherDisplayAssertion(list, SELF_PID, EXE), 'Safari (pid 412): "Video Wake Lock"');
  assert.equal(otherDisplayAssertion([{ pid: 7, process: 'mpv', type: 'PreventUserIdleDisplaySleep', name: '' }], SELF_PID, EXE), 'mpv (pid 7)');
});

function macWatch(o: { pmset?: string | null; saver?: string | null; assertions: () => string }) {
  const s = { idle: 0, now: 0 };
  const calls: string[] = [];
  const lines: string[] = [];
  const sink: LogSink = (_level, _scope, args) => void lines.push(args.map(String).join(' '));
  const run: CommandRunner = async (cmd, args) => {
    calls.push(`${cmd} ${args.join(' ')}`);
    if (cmd === 'pmset' && args[1] === 'assertions') return { ok: true, stdout: o.assertions() };
    if (cmd === 'pmset') return o.pmset === null ? { ok: false, stdout: '', error: 'ENOENT' } : { ok: true, stdout: o.pmset ?? PMSET };
    if (cmd === 'defaults') return o.saver === null || o.saver === undefined ? { ok: false, stdout: '', error: 'does not exist' } : { ok: true, stdout: o.saver };
    return { ok: false, stdout: '', error: `unexpected ${cmd}` };
  };
  const watch = new DesktopIdleWatch({
    log: createLogger('idle', sink),
    run,
    env: { XDG_SESSION_TYPE: 'x11' },
    idleSeconds: () => s.idle,
    onBattery: () => false,
    selfExe: EXE,
    selfPid: SELF_PID,
    platform: 'darwin',
    now: () => s.now,
  });
  const tick = async (seconds: number) => {
    s.idle += seconds;
    s.now += seconds * 1000;
    const r = watch.shouldRelease();
    for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
    return r;
  };
  return { watch, s, tick, calls, lines };
}

test('idle release on macOS: at the shorter of display sleep and screen saver less the margin; other display assertions keep it open', async () => {
  let assertions = ASSERTIONS_OURS;
  const { watch, tick, s, calls, lines } = macWatch({ saver: '300\n', assertions: () => assertions });
  await tick(0);
  assert.equal(watch.timeoutSeconds, 300, 'the screen saver starts before the display sleeps');
  assert.equal(await tick(30), false);
  assert.equal(await tick(300 - DESKTOP_IDLE_MARGIN_S - 30 - 1), false, 'not early: XDG_SESSION_TYPE=x11 means nothing on macOS');
  assert.equal(await tick(1), true, 'released at 285 s');
  assert.ok(calls.some((c) => c === 'pmset -g assertions'));
  assert.equal(await tick(5), true, 'the release holds');
  assertions = ASSERTIONS_SAFARI; // a video starts playing
  assert.equal(await tick(11), true, 'read again after the recheck interval');
  assert.equal(await tick(1), false, 'Safari keeps the display on: open again');
  assert.ok(lines.some((l) => l.includes('another application keeps the display on (Safari (pid 412): "Video Wake Lock")')));
  s.idle = 0;
  assert.equal(await tick(1), false, 'input');
});

test('idle release on macOS: display sleep alone without a screen saver setting; pmset missing → the fallback', async () => {
  const plain = macWatch({ saver: null, assertions: () => ASSERTIONS_OURS });
  await plain.tick(0);
  assert.equal(plain.watch.timeoutSeconds, 600);
  const never = macWatch({ pmset: PMSET.replace('displaysleep         10', 'displaysleep         0'), saver: '0', assertions: () => ASSERTIONS_OURS });
  await never.tick(0);
  assert.equal(never.watch.timeoutSeconds, null, 'neither ever: no release');
  assert.equal(await never.tick(3600), false);
  const missing = macWatch({ pmset: null, assertions: () => ASSERTIONS_OURS });
  await missing.tick(0);
  assert.equal(missing.watch.timeoutSeconds, DESKTOP_IDLE_FALLBACK_S);
  assert.ok(missing.lines.some((l) => l.includes('pmset: ENOENT')));
});
