// Follow-video on Cinnamon Wayland when Cinnamon's screen recorder does not start (cinnamon-recorder.ts,
// capture-host.ts): Cinnamon's org.gnome.Shell.Screenshot, polled.
//
// Cinnamon 6.4 on Wayland has no xdg-desktop-portal backend that implements ScreenCast (xapp and gtk only;
// capture-sources.ts "ScreenCast portal check") and Muffin offers no ScreenCast D-Bus API of its own, so
// getDisplayMedia cannot get a stream there. Under XWayland (the /usr/bin launcher runs the app with
// --ozone-platform=x11 on Cinnamon Wayland) an X11 desktop source only sees XWayland windows. Besides its screen
// recorder (cinnamon-recorder.ts, the first choice), Cinnamon offers the screenshot service that gnome-screenshot uses:
//   gdbus call --session --dest org.gnome.Shell.Screenshot --object-path /org/gnome/Shell/Screenshot
//              --method org.gnome.Shell.Screenshot.Screenshot false false '<file>'
// (include_cursor, flash, filename; it replies (true, '<file>') once the PNG is written). The whole stage is
// written as a PNG: Muffin's main thread only reads the stage back (~6 ms at 3440×1440), the PNG encoding runs on
// a worker thread of Cinnamon (~140 ms, measured 2026-10-24), so the desktop does not stutter while it polls. The
// shots go to a private directory under $XDG_RUNTIME_DIR that is removed when the source stops.
//
// Pacing: one shot at a time, the next one starting `intervalMs` after the previous one started but never sooner
// than SCREENSHOT_MIN_GAP_MS after it finished. A shot takes ~140 ms, so every speed faster than that (Normal,
// High) gets about 6 frames per second; Low (300 ms) and the paused rate (1000 ms) keep theirs.
// Failures: the first shot decides the start (false: the backend's FollowVideo logs it and keeps the last frame).
// After that a failed shot (Cinnamon restarting after a crash, a D-Bus timeout) is retried with a backoff of
// SCREENSHOT_RETRY_MS doubling up to SCREENSHOT_RETRY_MAX_MS, logged once, and the stream goes on when Cinnamon
// answers again: Cinnamon restarts itself, so the session is never given up.

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptureFrame, Logger } from '../backend/types.ts';
import { realTimers, type EffectTimers } from '../backend/ambiglow/timers.ts';
import type { CommandResult, CommandRunner } from './child-process.ts';
import { gvariantString } from './gvariant.ts';

export const SCREENSHOT_SERVICE = 'org.gnome.Shell.Screenshot';
/** Least pause between the end of one shot and the start of the next (keeps one Cinnamon worker from running flat out). */
export const SCREENSHOT_MIN_GAP_MS = 30;
/** A shot that has not answered after this long counts as failed. */
export const SCREENSHOT_TIMEOUT_MS = 5000;
export const SCREENSHOT_RETRY_MS = 500;
export const SCREENSHOT_RETRY_MAX_MS = 10_000;

export function screenshotArgs(file: string): readonly string[] {
  return [
    'call',
    '--session',
    '--dest',
    SCREENSHOT_SERVICE,
    '--object-path',
    '/org/gnome/Shell/Screenshot',
    '--method',
    `${SCREENSHOT_SERVICE}.Screenshot`,
    'false', // include_cursor
    'false', // flash
    gvariantString(file),
  ];
}

/** Whether the reply of a Screenshot call says the file was written. */
export function screenshotWritten(r: CommandResult): boolean {
  return r.ok && /^\(true,/.test(r.stdout.trim());
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The part of a whole-stage screenshot of `imageSize` that shows the primary display, or null when it is the
 * whole image (one display). The display layout is scaled uniformly onto the image, so the rectangle follows
 * the layout whether the displays' bounds are in logical or physical pixels.
 */
export function primaryCrop(displays: readonly Rect[], primary: Rect, imageSize: { width: number; height: number }): Rect | null {
  if (displays.length <= 1) return null;
  const left = Math.min(...displays.map((d) => d.x));
  const top = Math.min(...displays.map((d) => d.y));
  const right = Math.max(...displays.map((d) => d.x + d.width));
  const bottom = Math.max(...displays.map((d) => d.y + d.height));
  if (right <= left || bottom <= top) return null;
  const sx = imageSize.width / (right - left);
  const sy = imageSize.height / (bottom - top);
  const x = Math.max(0, Math.round((primary.x - left) * sx));
  const y = Math.max(0, Math.round((primary.y - top) * sy));
  const width = Math.min(imageSize.width - x, Math.round(primary.width * sx));
  const height = Math.min(imageSize.height - y, Math.round(primary.height * sy));
  if (width <= 0 || height <= 0) return null;
  if (x === 0 && y === 0 && width === imageSize.width && height === imageSize.height) return null;
  return { x, y, width, height };
}

/** Skia's N32 bitmap (BGRA on Linux, nativeImage.toBitmap) as the RGBA of a CaptureFrame. */
export function bgraToRgba(bgra: Uint8Array): Uint8ClampedArray {
  const out = new Uint8ClampedArray(bgra.length);
  for (let i = 0; i + 3 < bgra.length; i += 4) {
    out[i] = bgra[i + 2]!;
    out[i + 1] = bgra[i + 1]!;
    out[i + 2] = bgra[i]!;
    out[i + 3] = bgra[i + 3]!;
  }
  return out;
}

export interface ScreenshotSourceOptions {
  log: Logger;
  run: CommandRunner;
  /** The PNG at `file` as a grid frame (Electron: nativeImage), or null when it cannot be read. */
  decode: (file: string) => CaptureFrame | null;
  /** Where the private shot directory is made ($XDG_RUNTIME_DIR). */
  runtimeDir: string;
  timers?: EffectTimers;
  now?: () => number;
}

interface Stream {
  readonly session: number;
  readonly sink: (f: CaptureFrame) => void;
  intervalMs: number;
  dir: string | null;
  timer: unknown;
  /** The shot in flight, so a stop removes the directory only after Cinnamon wrote to it. */
  shot: Promise<boolean> | null;
  /** When the last shot started and ended (the pacing of a retune). */
  lastStart: number;
  lastEnd: number;
  failures: number;
}

export class ScreenshotVideoSource {
  readonly #o: ScreenshotSourceOptions;
  readonly #timers: EffectTimers;
  readonly #now: () => number;
  #stream: Stream | null = null;

  constructor(o: ScreenshotSourceOptions) {
    this.#o = o;
    this.#timers = o.timers ?? realTimers;
    this.#now = o.now ?? Date.now;
  }

  /** Takes the first shot; true when it gave a frame and `session` is still the running one. */
  async start(session: number, intervalMs: number, sink: (f: CaptureFrame) => void): Promise<boolean> {
    this.stop();
    const stream: Stream = { session, sink, intervalMs, dir: null, timer: null, shot: null, lastStart: 0, lastEnd: 0, failures: 0 };
    this.#stream = stream;
    try {
      stream.dir = await mkdtemp(join(this.#o.runtimeDir, 'evnia-capture-'));
    } catch (e) {
      this.#o.log.warn('Screen capture (Cinnamon screenshots): no private directory for the shots', e);
      this.#end(stream);
      return false;
    }
    if (this.#stream !== stream) {
      void this.#removeDir(stream);
      return false;
    }
    const ok = await this.#shoot(stream, true);
    if (this.#stream !== stream) return false;
    if (!ok) {
      this.#end(stream);
      return false;
    }
    return true;
  }

  setInterval(intervalMs: number): void {
    const stream = this.#stream;
    if (!stream || stream.intervalMs === intervalMs) return;
    stream.intervalMs = intervalMs;
    // A slow wait (paused: 1 s) is cut short when the speed goes up; a shot in flight schedules the next itself.
    if (stream.timer !== null && stream.failures === 0) {
      this.#timers.clearTimeout(stream.timer);
      stream.timer = null;
      this.#next(stream, this.#delay(stream));
    }
  }

  get running(): number | null {
    return this.#stream?.session ?? null;
  }

  stop(): void {
    const stream = this.#stream;
    if (stream) this.#end(stream);
  }

  #end(stream: Stream): void {
    if (this.#stream === stream) this.#stream = null;
    if (stream.timer !== null) this.#timers.clearTimeout(stream.timer);
    stream.timer = null;
    void this.#removeDir(stream);
  }

  async #removeDir(stream: Stream): Promise<void> {
    const dir = stream.dir;
    if (!dir) return;
    stream.dir = null;
    await stream.shot?.catch(() => false);
    await rm(dir, { recursive: true, force: true }).catch((e: unknown) => this.#o.log.debug('Removing the screenshot directory failed', e));
  }

  /** The wait before the next shot: `intervalMs` after the last one started, at least the gap after it ended. */
  #delay(stream: Stream): number {
    const now = this.#now();
    return Math.max(stream.lastStart + stream.intervalMs - now, stream.lastEnd + SCREENSHOT_MIN_GAP_MS - now, 0);
  }

  /** One shot of `stream`, its frame to the sink; then the next one is scheduled (not after a failed first shot). */
  async #shoot(stream: Stream, first = false): Promise<boolean> {
    const dir = stream.dir;
    if (!dir || this.#stream !== stream) return false;
    stream.lastStart = this.#now();
    const file = join(dir, 'screen.png');
    const shot = this.#grab(file);
    stream.shot = shot;
    const ok = await shot;
    if (stream.shot === shot) stream.shot = null;
    if (this.#stream !== stream) return false;
    const frame = ok ? this.#decode(file) : null;
    stream.lastEnd = this.#now();
    if (frame) {
      if (stream.failures > 0) this.#o.log.info('Screen capture (Cinnamon screenshots): shots work again');
      stream.failures = 0;
      try {
        stream.sink(frame);
      } catch (e) {
        this.#o.log.warn('Screen capture (Cinnamon screenshots): the frame callback failed', e);
      }
      this.#next(stream, this.#delay(stream));
      return true;
    }
    if (first) return false;
    stream.failures++;
    if (stream.failures === 1) this.#o.log.warn('Screen capture (Cinnamon screenshots): a shot failed; retrying');
    this.#next(stream, Math.min(SCREENSHOT_RETRY_MAX_MS, SCREENSHOT_RETRY_MS * 2 ** (stream.failures - 1)));
    return false;
  }

  #next(stream: Stream, delayMs: number): void {
    if (this.#stream !== stream) return;
    stream.timer = this.#timers.setTimeout(() => {
      stream.timer = null;
      void this.#shoot(stream);
    }, delayMs);
  }

  async #grab(file: string): Promise<boolean> {
    const r = await this.#o.run('gdbus', screenshotArgs(file), { timeoutMs: SCREENSHOT_TIMEOUT_MS });
    if (!screenshotWritten(r)) this.#o.log.debug('Cinnamon screenshot failed', r.error ?? r.stdout);
    return screenshotWritten(r);
  }

  #decode(file: string): CaptureFrame | null {
    try {
      return this.#o.decode(file);
    } catch (e) {
      this.#o.log.debug('Decoding the screenshot failed', e);
      return null;
    }
  }
}
