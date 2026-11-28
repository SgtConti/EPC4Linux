// HostServices.shouldReleaseScreenCapture: let the desktop blank, lock and sleep while FollowVideo runs.
//
// Chromium holds a "prevent display sleep" wake lock for as long as a desktop capture stream is open
// (content/browser/media/capture/desktop_capture_device.cc, reason "Native desktop capture"). On Linux that is
// an idle inhibitor of the session manager (org.gnome.SessionManager.Inhibit, flag 8; also Cinnamon and MATE)
// or org.freedesktop.ScreenSaver, plus XScreenSaverSuspend on X11. Electron offers no way to drop it, and
// another process cannot remove it. FollowVideo keeps its capture session open while the user is away
// (follow-video.ts: the uploads pause, the session stays), so the display never went to sleep: the
// power-management timeout of the desktop had no effect while FollowVideo was the effect.
//
// The only release is closing the stream. This watch says when: the input idle time (idle-time.ts) has
// reached the desktop's own idle timeout less DESKTOP_IDLE_MARGIN_S, and no other application inhibits idle.
// The ambiglow service then stops the capture session and starts it again at the next input. Closing it
// before the timeout matters: the session manager re-arms its idle alarm when the inhibitor goes, and an
// alarm whose time has passed only fires after the next input.
//
// Closing the capture resets the X server's idle counter itself (seen on Cinnamon X11: 285 s → 0 the moment
// the stream ends), so after a release a short idle time is no sign of input. The release holds while the idle
// time keeps up with the time since the release (less DESKTOP_IDLE_RESET_SLACK_S); input after the close makes
// it fall behind, and only that opens the capture again. Taking the drop for input reopened the capture a
// second later, every 285 s, and the display never slept. The desktop's own timeout then counts from the close,
// so on X11 a release at timeout less the margin blanked the display only after about twice the timeout (285 s
// + 300 s; 2026-10-10, user away 5 min and the display stayed on). On X11 the release therefore comes at
// DESKTOP_IDLE_MIN_S of idle time, and the display blanks about that much after the desktop's timeout. On
// Wayland the release stays at timeout less the margin: the reset is an X server's, and there an early release
// could bring the screen-share dialog back after every short pause.
//
// Desktop timeout (the shortest of the keys that apply; 0 = never):
//   Cinnamon  org.cinnamon.desktop.session idle-delay (s), org.cinnamon.settings-daemon.plugins.power
//             sleep-display-ac / sleep-display-battery (s)
//   GNOME     org.gnome.desktop.session idle-delay (s): the screen blanks then (also Unity, Budgie, Pantheon)
//   MATE      org.mate.session idle-delay (min), org.mate.power-manager sleep-display-ac / -battery (s)
//   other     (KDE, Xfce, …; or gsettings missing) DESKTOP_IDLE_FALLBACK_S
// read once per idle stretch, so a change in the desktop's settings applies from the next one.
//
// Other inhibitors: the session manager's GetInhibitors, minus this app's own (app id = our executable).
// A video player or browser playing a film keeps the display on itself, and the lights keep following the
// picture. Where the list cannot be read (no org.gnome.SessionManager), nothing else is assumed to inhibit.
// The log names the holder (its app id and reason, inhibitorLabel), once per stretch and again when it changes,
// so that a display that never sleeps can be traced to the application that keeps it on.
//
// Windows build: Chromium's wake lock is a display power request, with the same effect. The timeout is the active
// power plan's "Turn off display after" (powercfg /query SCHEME_CURRENT SUB_VIDEO VIDEOIDLE, AC or DC index), and the
// release comes at the timeout less the margin, as on Wayland (whether Windows then counts its timeout from the last
// input or from the release, the display goes off within about twice the timeout). Other applications' requests are
// only listed for administrators (powercfg /requests); what any user can read is the system's execution state
// (DesktopIdleOptions.displayRequired), which includes our own request while the capture is open. So the check runs
// once per release, DESKTOP_IDLE_WINDOWS_SETTLE_S after it: a display still required means another application (a
// video player) keeps it on, the capture opens again, and that answer holds for one timeout; then the next release
// looks again. A paused film therefore lets the display sleep at the latest one timeout later.
//
// macOS build: Chromium's wake lock is a PreventUserIdleDisplaySleep power assertion, which also holds off the screen
// saver. The timeout is the shorter of `pmset -g` "displaysleep" (minutes, for the power source in use) and the screen
// saver's start (`defaults -currentHost read com.apple.screensaver idleTime`, seconds; missing = not counted), and the
// release comes at the timeout less the margin, as on Wayland: dropping an assertion does not reset the input idle
// time, and powerd lets the display sleep once the idle time has passed its timeout. Unlike Windows, any user can read
// every process's assertions (`pmset -g assertions`), so the others are checked as on Linux: a display-sleep assertion
// of a process other than this app (its pid or its helpers, whose names start with the executable's) keeps the capture
// open, and the log names the process and the assertion's name.

import { basename } from 'node:path';
import type { Logger } from '../backend/types.ts';
import type { CommandRunner } from './child-process.ts';
import { parseGVariant } from './gvariant.ts';

/** How long before the desktop's timeout the capture is closed. */
export const DESKTOP_IDLE_MARGIN_S = 15;
/** Never earlier than this much idle time, whatever the desktop says; on X11 the release comes at this. */
export const DESKTOP_IDLE_MIN_S = 30;
/** The timeout assumed where the desktop's is unknown (KDE, Xfce, …): the common 5 min screen-off default. */
export const DESKTOP_IDLE_FALLBACK_S = 300;
/** Idle time from which a stretch counts (the desktop settings are re-read once per stretch). */
export const DESKTOP_IDLE_STRETCH_S = 20;
/** The inhibitor list is read from this long before the release and every DESKTOP_IDLE_RECHECK_MS after that. */
export const DESKTOP_IDLE_LOOKAHEAD_S = 20;
export const DESKTOP_IDLE_RECHECK_MS = 10_000;
/** After a release: input counts once the idle time falls this far behind the time since the release. */
export const DESKTOP_IDLE_RESET_SLACK_S = 5;
/** org.gnome.SessionManager inhibit flag: "Inhibit the session being marked as idle". */
export const INHIBIT_IDLE = 8;
/** Windows: the execution state is read this long after a release (Chromium's request is gone by then). */
export const DESKTOP_IDLE_WINDOWS_SETTLE_S = 2;
/** macOS: the assertion types that keep the display on (the second is the pre-10.9 name some programs still use). */
export const MAC_DISPLAY_ASSERTIONS: ReadonlySet<string> = new Set(['PreventUserIdleDisplaySleep', 'NoDisplaySleepAssertion']);

export interface DesktopIdleKey {
  schema: string;
  key: string;
  /** Seconds per unit of the value. */
  unit: number;
}

const k = (schema: string, key: string, unit = 1): DesktopIdleKey => ({ schema, key, unit });

/** The gsettings keys that hold the idle timeouts of the session's desktop; null when it is not one we know. */
export function desktopIdleKeys(env: NodeJS.ProcessEnv, onBattery: boolean): DesktopIdleKey[] | null {
  const desktops = (env.XDG_CURRENT_DESKTOP ?? '').toUpperCase().split(':');
  const power = onBattery ? 'sleep-display-battery' : 'sleep-display-ac';
  if (desktops.some((d) => d === 'X-CINNAMON' || d === 'CINNAMON')) {
    return [k('org.cinnamon.desktop.session', 'idle-delay'), k('org.cinnamon.settings-daemon.plugins.power', power)];
  }
  if (desktops.includes('MATE')) return [k('org.mate.session', 'idle-delay', 60), k('org.mate.power-manager', power)];
  if (desktops.some((d) => d === 'GNOME' || d === 'UNITY' || d === 'BUDGIE' || d === 'PANTHEON')) return [k('org.gnome.desktop.session', 'idle-delay')];
  return null;
}

/** The Windows build's timeout query (localized labels; parsePowercfgVideoIdle reads the values only). */
export const POWERCFG_VIDEOIDLE_ARGS: readonly string[] = Object.freeze(['/query', 'SCHEME_CURRENT', 'SUB_VIDEO', 'VIDEOIDLE']);

/**
 * `powercfg /query … VIDEOIDLE` → seconds of the AC or DC setting, null for 0 (never), undefined when unreadable. The
 * labels are in the system language, but the setting's last two values are always "Current AC Power Setting Index:
 * 0x…" and "Current DC Power Setting Index: 0x…", in that order.
 */
export function parsePowercfgVideoIdle(stdout: string, onBattery: boolean): number | null | undefined {
  const values = [...stdout.matchAll(/:\s*0x([0-9a-f]+)\s*$/gim)].map((m) => parseInt(m[1], 16));
  if (values.length < 2) return undefined;
  const v = values[values.length - (onBattery ? 1 : 2)];
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * `pmset -g` → seconds of the "displaysleep" setting in use (minutes in the output), null for 0 (never), undefined when
 * the line is missing. The line may carry a note: " displaysleep         10 (display sleep prevented by Safari)".
 */
export function parsePmsetDisplaySleep(stdout: string): number | null | undefined {
  const m = /^\s*displaysleep\s+(\d+)\b/m.exec(stdout);
  if (!m) return undefined;
  const minutes = Number(m[1]);
  return minutes > 0 ? minutes * 60 : null;
}

/** `defaults -currentHost read com.apple.screensaver idleTime` → seconds, null for 0 (never), undefined when unreadable. */
export function parseScreenSaverIdleTime(stdout: string): number | null | undefined {
  const m = /^\s*(\d+)\s*$/.exec(stdout);
  if (!m) return undefined;
  const seconds = Number(m[1]);
  return seconds > 0 ? seconds : null;
}

/** One process-owned power assertion of `pmset -g assertions`. */
export interface PowerAssertion {
  pid: number;
  /** The owning process's name. */
  process: string;
  /** PreventUserIdleDisplaySleep, PreventUserIdleSystemSleep, UserIsActive, … */
  type: string;
  /** The assertion's name ("Video Wake Lock"); '' without one. */
  name: string;
}

/**
 * The "Listed by owning process" section of `pmset -g assertions`:
 *    pid 412(Safari): [0x0000a1b200019c3e] 00:02:31 PreventUserIdleDisplaySleep named: "Video Wake Lock"
 * Process names may hold parentheses ("Evnia Precision Center Offline Helper (GPU)"); continuation lines
 * ("Timeout will fire in …", "Created for PID: …") and the kernel assertions are ignored.
 */
export function parsePmsetAssertions(stdout: string): PowerAssertion[] {
  const out: PowerAssertion[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*pid (\d+)\((.*?)\):\s*\[0x[0-9a-f]+\]\s+\S+\s+(\w+)(?:\s+named:\s*"(.*)")?\s*$/i.exec(line);
    if (m) out.push({ pid: Number(m[1]), process: m[2], type: m[3], name: m[4] ?? '' });
  }
  return out;
}

/** `uint32 900` / `300` → seconds; 0 or negative → null (never). */
export function parseTimeout(reply: string, unit: number): number | null {
  const v = parseGVariant(reply.trim());
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`unexpected gsettings value ${reply.trim()}`);
  return v > 0 ? v * unit : null;
}

const SM = ['--session', '--dest', 'org.gnome.SessionManager'];

export interface DesktopIdleOptions {
  log: Logger;
  run: CommandRunner;
  env: NodeJS.ProcessEnv;
  /** Input idle time in seconds (IdleTimeSource.seconds). */
  idleSeconds: () => number;
  /** powerMonitor.isOnBatteryPower */
  onBattery: () => boolean;
  /** process.execPath: our own inhibitor's app id. */
  selfExe: string;
  /** 'win32': the Windows build's power plan and release time; 'darwin': pmset (see the header). Default process.platform. */
  platform?: NodeJS.Platform;
  /** macOS: our own pid, whose assertions are Chromium's capture (default process.pid). */
  selfPid?: number;
  /** Windows: whether the system's execution state requires the display (win-power.ts); absent → never. */
  displayRequired?: () => Promise<boolean>;
  now?: () => number;
}

export class DesktopIdleWatch {
  readonly #o: DesktopIdleOptions;
  readonly #now: () => number;
  /** Seconds; null = the desktop never goes idle; undefined = not read yet. */
  #timeout: number | null | undefined = undefined;
  #stretch = false;
  /** Another application inhibits idle: true/false from the last read, null = not read in this stretch. */
  #others: boolean | null = null;
  #nextInhibitorRead = 0;
  /** The other inhibitor last logged in this stretch (inhibitorLabel), null = none logged yet. */
  #othersLabel: string | null = null;
  #inflight = false;
  /** now() of the release that holds, null while the capture may be open. */
  #releasedAt: number | null = null;
  /** The close resets the idle count the desktop's timeout runs on (X11): release early. */
  readonly #early: boolean;
  readonly #windows: boolean;
  readonly #mac: boolean;
  /** Windows: the release whose execution state has been read (once per release). */
  #checkedRelease: number | null = null;
  /** Windows: now() until which another application's "display required" holds. */
  #othersUntil = 0;

  constructor(o: DesktopIdleOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    const platform = o.platform ?? process.platform;
    this.#windows = platform === 'win32';
    this.#mac = platform === 'darwin';
    this.#early = platform === 'linux' && o.env.XDG_SESSION_TYPE === 'x11';
    void this.#readTimeout();
  }

  /** The desktop's idle timeout in seconds as last read (null = never; undefined = not read yet). */
  get timeoutSeconds(): number | null | undefined {
    return this.#timeout;
  }

  /** Whether an open screen capture should be closed now so that the desktop can go idle. Polled every second. */
  shouldRelease(): boolean {
    let idle = 0;
    try {
      const s = this.#o.idleSeconds();
      if (Number.isFinite(s) && s > 0) idle = s;
    } catch {
      // no idle source yet
    }
    if (this.#releasedAt !== null) {
      // The close reset the idle counter: only idle time shorter than the time since then is input.
      const since = (this.#now() - this.#releasedAt) / 1000;
      if (idle >= since - DESKTOP_IDLE_RESET_SLACK_S) {
        if (this.#windows) this.#readDisplayRequired(since);
        else this.#readInhibitors();
        if (this.#others !== true) return true;
      }
      this.#releasedAt = null;
      if (idle >= DESKTOP_IDLE_STRETCH_S) return false; // another application inhibits now: open, same stretch
    }
    if (idle < DESKTOP_IDLE_STRETCH_S) {
      this.#stretch = false;
      this.#others = null;
      this.#othersLabel = null;
      this.#nextInhibitorRead = 0;
      return false;
    }
    if (!this.#stretch) {
      this.#stretch = true;
      void this.#readTimeout();
    }
    const timeout = this.#timeout;
    if (timeout === null || timeout === undefined) return false;
    const at = this.#early ? DESKTOP_IDLE_MIN_S : Math.max(DESKTOP_IDLE_MIN_S, timeout - DESKTOP_IDLE_MARGIN_S);
    if (idle < at - DESKTOP_IDLE_LOOKAHEAD_S) return false;
    // Windows reads the others only after a release (while open, our own request is part of the state); their
    // answer holds for one timeout, then the next release looks again.
    if (!this.#windows) this.#readInhibitors();
    else if (this.#others === true && this.#now() >= this.#othersUntil) this.#others = null;
    if (idle < at || this.#others === true) return false;
    this.#releasedAt = this.#now();
    return true;
  }

  async #readTimeout(): Promise<void> {
    if (this.#windows) {
      this.#setTimeout(await this.#readPowerPlanTimeout(), 'power plan');
      return;
    }
    if (this.#mac) {
      const [timeout, source] = await this.#readMacTimeout();
      this.#setTimeout(timeout, source);
      return;
    }
    const keys = desktopIdleKeys(this.#o.env, this.#safeOnBattery());
    let timeout: number | null = DESKTOP_IDLE_FALLBACK_S;
    if (keys) {
      const values: (number | null)[] = [];
      for (const key of keys) {
        const r = await this.#o.run('gsettings', ['get', key.schema, key.key], { timeoutMs: 2000 });
        if (!r.ok) continue;
        try {
          values.push(parseTimeout(r.stdout, key.unit));
        } catch (e) {
          this.#o.log.warn(`${key.schema} ${key.key}: ${(e as Error).message}`);
        }
      }
      if (values.length > 0) {
        const set = values.filter((v): v is number => v !== null);
        timeout = set.length > 0 ? Math.min(...set) : null;
      }
    }
    this.#setTimeout(timeout, keys ? '' : 'assumed');
  }

  /** The power plan's display timeout (null = never), DESKTOP_IDLE_FALLBACK_S when powercfg cannot tell. */
  async #readPowerPlanTimeout(): Promise<number | null> {
    const r = await this.#o.run('powercfg', POWERCFG_VIDEOIDLE_ARGS, { timeoutMs: 3000 });
    const timeout = r.ok ? parsePowercfgVideoIdle(r.stdout, this.#safeOnBattery()) : undefined;
    if (timeout !== undefined) return timeout;
    if (this.#timeout === undefined) this.#o.log.warn(`powercfg: ${r.ok ? 'unexpected output' : (r.error ?? 'failed')}; assuming a ${DESKTOP_IDLE_FALLBACK_S} s display timeout`);
    return DESKTOP_IDLE_FALLBACK_S;
  }

  /** macOS: the shorter of display sleep and screen saver (null = neither), DESKTOP_IDLE_FALLBACK_S when pmset cannot tell. */
  async #readMacTimeout(): Promise<[number | null, string]> {
    const [pmset, saver] = await Promise.all([
      this.#o.run('pmset', ['-g'], { timeoutMs: 3000 }),
      this.#o.run('defaults', ['-currentHost', 'read', 'com.apple.screensaver', 'idleTime'], { timeoutMs: 3000 }),
    ]);
    const display = pmset.ok ? parsePmsetDisplaySleep(pmset.stdout) : undefined;
    if (display === undefined) {
      if (this.#timeout === undefined) this.#o.log.warn(`pmset: ${pmset.ok ? 'no displaysleep setting' : (pmset.error ?? 'failed')}; assuming a ${DESKTOP_IDLE_FALLBACK_S} s display timeout`);
      return [DESKTOP_IDLE_FALLBACK_S, 'assumed'];
    }
    // No idleTime key: the screen saver was never set on this Mac, and the display sleep decides alone.
    const screenSaver = saver.ok ? parseScreenSaverIdleTime(saver.stdout) : undefined;
    if (screenSaver !== undefined && screenSaver !== null && (display === null || screenSaver < display)) return [screenSaver, 'screen saver'];
    return [display, 'display sleep'];
  }

  #setTimeout(timeout: number | null, source: string): void {
    if (timeout !== this.#timeout) {
      this.#o.log.info(timeout === null ? 'desktop idle timeout: never' : `desktop idle timeout: ${timeout} s${source ? ` (${source})` : ''}`);
    }
    this.#timeout = timeout;
  }

  #safeOnBattery(): boolean {
    try {
      return this.#o.onBattery();
    } catch {
      return false;
    }
  }

  /** Windows, while a release holds: read the execution state once, DESKTOP_IDLE_WINDOWS_SETTLE_S after it. */
  #readDisplayRequired(since: number): void {
    const released = this.#releasedAt;
    const read = this.#o.displayRequired;
    if (!read || released === null || this.#checkedRelease === released || since < DESKTOP_IDLE_WINDOWS_SETTLE_S) return;
    this.#checkedRelease = released;
    void read().then(
      (required) => {
        // The user came back (or the release ended) meanwhile: the answer belongs to that release only.
        if (!this.#stretch || this.#releasedAt !== released) return;
        if (required) {
          this.#o.log.info('another application keeps the display on; the screen capture opens again');
          this.#othersUntil = this.#now() + Math.max(DESKTOP_IDLE_MIN_S, this.#timeout ?? DESKTOP_IDLE_FALLBACK_S) * 1000;
        }
        this.#others = required;
      },
      () => undefined,
    );
  }

  #readInhibitors(): void {
    const at = this.#now();
    if (this.#inflight || at < this.#nextInhibitorRead) return;
    this.#inflight = true;
    this.#nextInhibitorRead = at + DESKTOP_IDLE_RECHECK_MS;
    void this.#othersInhibit().then((holder) => {
      this.#inflight = false;
      // The user came back meanwhile: the stretch is over, and its answer with it.
      if (!this.#stretch) return;
      if (holder !== null && holder !== this.#othersLabel) {
        this.#o.log.info(`another application keeps the display on (${holder}); the screen capture stays open`);
        this.#othersLabel = holder;
      }
      this.#others = holder !== null;
    });
  }

  /** macOS: another process's display-sleep assertion (otherDisplayAssertion), null when none or unreadable. */
  async #macDisplayHolder(): Promise<string | null> {
    const r = await this.#o.run('pmset', ['-g', 'assertions'], { timeoutMs: 3000 });
    if (!r.ok) return null;
    return otherDisplayAssertion(parsePmsetAssertions(r.stdout), this.#o.selfPid ?? process.pid, this.#o.selfExe);
  }

  /**
   * The first inhibitor other than ours that holds the session's idle, as inhibitorLabel; null when there is none or
   * the list cannot be read.
   */
  async #othersInhibit(): Promise<string | null> {
    if (this.#windows) return null;
    if (this.#mac) return this.#macDisplayHolder();
    const run = this.#o.run;
    const list = await run('gdbus', ['call', ...SM, '--object-path', '/org/gnome/SessionManager', '--method', 'org.gnome.SessionManager.GetInhibitors'], { timeoutMs: 2000 });
    if (!list.ok) return null;
    let paths: string[];
    try {
      const v = parseGVariant(list.stdout.trim());
      const arr = Array.isArray(v) ? v[0] : null;
      paths = Array.isArray(arr) ? arr.filter((p): p is string => typeof p === 'string') : [];
    } catch {
      return null;
    }
    const self = basename(this.#o.selfExe);
    for (const path of paths) {
      const call = (method: string) => run('gdbus', ['call', ...SM, '--object-path', path, '--method', `org.gnome.SessionManager.Inhibitor.${method}`], { timeoutMs: 2000 });
      const [app, flags] = await Promise.all([call('GetAppId'), call('GetFlags')]);
      if (!app.ok || !flags.ok) continue; // gone meanwhile
      try {
        const id = first(parseGVariant(app.stdout.trim()));
        const f = first(parseGVariant(flags.stdout.trim()));
        if (typeof f !== 'number' || (f & INHIBIT_IDLE) === 0) continue;
        if (typeof id === 'string' && (id === this.#o.selfExe || basename(id) === self)) continue;
        // Only for the log: a reason that cannot be read leaves it out.
        const reason = await call('GetReason');
        let why: unknown = null;
        try {
          why = reason.ok ? first(parseGVariant(reason.stdout.trim())) : null;
        } catch {
          // no reason
        }
        return inhibitorLabel(id, why, path);
      } catch {
        // unreadable entry: not counted
      }
    }
    return null;
  }
}

/**
 * macOS: `pmset -g assertions`' first display-sleep assertion of another process, as `process (pid N): "name"`; ours
 * (`selfPid`) and our helpers' (names starting with the executable's) are skipped. null when there is none or the list
 * cannot be read.
 */
export function otherDisplayAssertion(assertions: readonly PowerAssertion[], selfPid: number, selfExe: string): string | null {
  const self = basename(selfExe);
  for (const a of assertions) {
    if (!MAC_DISPLAY_ASSERTIONS.has(a.type)) continue;
    if (a.pid === selfPid || (self !== '' && a.process.startsWith(self))) continue;
    const who = `${a.process.trim() || 'unnamed process'} (pid ${a.pid})`;
    return a.name.trim() !== '' ? `${who}: "${a.name.trim()}"` : who;
  }
  return null;
}

/**
 * An inhibitor for the log: `app id: "reason"`. An empty or unreadable app id is shown as the inhibitor's object path,
 * an empty or unreadable reason is left out.
 */
export function inhibitorLabel(appId: unknown, reason: unknown, path: string): string {
  const app = typeof appId === 'string' && appId.trim() !== '' ? appId.trim() : `unnamed inhibitor ${path}`;
  return typeof reason === 'string' && reason.trim() !== '' ? `${app}: "${reason.trim()}"` : app;
}

function first(v: unknown): unknown {
  return Array.isArray(v) ? v[0] : v;
}
