// CaptureHost (src/backend/types.ts) for follow-video and follow-audio (09 §7-8, ARCHITECTURE "Linux
// integration").
//
// Video runs on a hidden BrowserWindow in its own in-memory session, so media permissions and the
// display-media handler never apply to the vendor renderer. startVideo creates the window and
// stopVideo destroys it, which also ends the PipeWire/portal session on Wayland. Commands run through
// executeJavaScript with userGesture=true (getDisplayMedia requires transient activation). Frames come
// back over the capture preload, tagged with the session of the start that produced them.
//
// Video source: X11 → the primary display's desktopCapturer source (the vendor captured
// Screen.PrimaryScreen, 09 §7.1). Wayland → getDisplayMedia; the handler below asks desktopCapturer,
// which goes through the xdg-desktop-portal ScreenCast dialog (PipeWire). `useSystemPicker` is set
// for platforms where Electron supports it; on Linux the portal is the system picker. Once the user
// granted a screen, later requests of this run are answered with that source again, so the portal can
// restore the session without a new dialog (capture-sources.ts ScreenGrant). A desktop whose portal has no
// ScreenCast backend fails the start before a window opens, with a warning that names the cause
// (capture-sources.ts "ScreenCast portal check"). On Cinnamon the start uses Cinnamon's own screen recorder instead
// (cinnamon-recorder.ts), and when that does not start, Cinnamon's screenshot service (screenshot-capture.ts); neither
// needs a window.
//
// Sequencing (capture-slot.ts): stopVideo() or a newer startVideo() cancels a start that is still in
// flight, and frames of a cancelled or superseded session are dropped. The page applies the same rule
// to its own awaits (src/capture/page.ts), so no stream outlives its stop. A start that has not
// succeeded within VIDEO_START_TIMEOUT_MS (a portal dialog left open) resolves false and releases the
// window, which withdraws the dialog.
//
// Retune (setVideoInterval, the Follow video speed tiers and their pause): the current session, running or still
// starting, changes its frame interval in place (page command setVideoInterval: the sampling interval,
// applyConstraints on the track), so a speed change never opens a new session, i.e. never a new portal dialog on
// Wayland. Intervals are clamped to 33..10000 ms (protocol.ts clampFrameInterval; High asks for 40 ms). The page
// samples each source frame as it arrives (src/capture/page.ts).
//
// Audio is recorded outside Chromium, which cannot open a sink monitor (audio-monitor.ts). The Windows build records
// the default output device through Chromium's WASAPI loopback instead, in a hidden window of its own (loopback-audio.ts).

import { pathToFileURL } from 'node:url';
import { BrowserWindow, desktopCapturer, ipcMain, nativeImage, screen, session, systemPreferences, type IpcMainEvent, type Session } from 'electron';
import type { CaptureFrame, CaptureHost, Logger } from '../backend/types.ts';
import {
  clampFrameInterval,
  FRAME_HEIGHT,
  FRAME_WIDTH,
  MIN_FRAME_INTERVAL_MS,
  type FramePayload,
  type SetVideoIntervalCommand,
  type StartVideoCommand,
} from '../capture/protocol.ts';
import { type AudioMonitorOptions, type LevelCallback, PulseMonitorCapture } from './audio-monitor.ts';
import { CaptureSlot, withTimeout } from './capture-slot.ts';
import type { CommandRunner } from './child-process.ts';
import { pickScreenSource, SCREENCAST_PORTAL_ARGS, screenCastPortalProblem, screenCastPortalState, ScreenGrant } from './capture-sources.ts';
import { CinnamonRecorderSource, recorderFramerate } from './cinnamon-recorder.ts';
import { LoopbackAudioCapture } from './loopback-audio.ts';
import { hardenWebContents, installNetworkGuard } from './network-guard.ts';
import type { AppPaths } from './paths.ts';
import { bgraToRgba, primaryCrop, ScreenshotVideoSource } from './screenshot-capture.ts';
import { INTERNAL_CHANNELS } from './shared/channels.ts';

export const CAPTURE_PARTITION = 'evnia-capture';
/** Fastest frame interval accepted (33 ms, about 30 fps; src/capture/protocol.ts clampFrameInterval). */
export { MIN_FRAME_INTERVAL_MS };
/** A video start still pending after this long (portal dialog left open) resolves false. */
export const VIDEO_START_TIMEOUT_MS = 60_000;

export interface CaptureHostOptions {
  paths: AppPaths;
  log: Logger;
  /** Wayland session: capture through the ScreenCast portal (getDisplayMedia). */
  wayland: boolean;
  /** Wayland: asks the portal for ScreenCast before a start; without it Chromium's own error is all there is. */
  run?: CommandRunner;
  /** XDG_CURRENT_DESKTOP, for the ScreenCast warning. */
  desktop?: string;
  /**
   * Cinnamon Wayland: when the portal has no ScreenCast, Cinnamon's screen recorder (cinnamon-recorder.ts), else its
   * screenshot service (screenshot-capture.ts); their private directories are made in `runtimeDir` ($XDG_RUNTIME_DIR).
   * Needs `run`.
   */
  cinnamonCapture?: { runtimeDir: string };
  /** Overrides for the follow-audio recorder (tests). */
  audio?: Omit<AudioMonitorOptions, 'log'>;
  /** The Windows build: follow-audio through WASAPI loopback (loopback-audio.ts) instead of parec. */
  loopbackAudio?: boolean;
  videoStartTimeoutMs?: number;
}

/** The follow-audio recorder: parec (audio-monitor.ts) or WASAPI loopback (loopback-audio.ts). */
interface AudioLevelSource {
  start(onLevel: LevelCallback): Promise<boolean>;
  stop(): void;
  dispose?(): void;
}

type FrameCallback = (f: CaptureFrame) => void;

/** The callbacks of one startVideo call. */
interface VideoSink {
  frame: FrameCallback;
  ended: (() => void) | undefined;
}

/** What the backend asked of the video half (mock-probe.ts shows it to the e2e walkthrough). */
export interface CaptureVideoStats {
  /** startVideo calls since construction (each one a new session: a portal dialog on Wayland). */
  starts: number;
  /** setVideoInterval calls that retuned a session. */
  retunes: number;
  /** The frame interval of the current session (clamped), or null while nothing is captured. */
  intervalMs: number | null;
}

export class ElectronCaptureHost implements CaptureHost {
  readonly #o: CaptureHostOptions;
  readonly #video = new CaptureSlot<VideoSink>();
  readonly #audio: AudioLevelSource;
  /** Wayland: the screen the user granted in this run. */
  readonly #grant = new ScreenGrant();
  /** Cinnamon Wayland without a ScreenCast portal: Cinnamon's screen recorder, else null. */
  readonly #recorder: CinnamonRecorderSource | null;
  /** …and its screenshot service, when the recorder does not start; else null. */
  readonly #screenshots: ScreenshotVideoSource | null;
  /** The Cinnamon capture was announced in the log (once per run). */
  #cinnamonAnnounced = false;
  /** macOS: the screen recording permission status last logged (#logScreenAccess). */
  #screenAccess: string | null = null;
  #session: Session | null = null;
  #win: BrowserWindow | null = null;
  #opening: Promise<BrowserWindow | null> | null = null;
  /** The interval the current video session wants (its start may still be in flight). */
  #interval: { session: number; ms: number } | null = null;
  #starts = 0;
  #retunes = 0;
  /** The ScreenCast portal answered once: it stays (a backend does not go away while the session lasts). */
  #portalOk = false;
  /** The last ScreenCast warning logged, so a repeated start does not log it again. */
  #portalWarning: string | null = null;

  constructor(o: CaptureHostOptions) {
    this.#o = o;
    this.#audio = o.loopbackAudio
      ? new LoopbackAudioCapture({ paths: o.paths, log: o.log.child('audio') })
      : new PulseMonitorCapture({ ...o.audio, log: o.log.child('audio') });
    const cinnamon = o.wayland && o.run && o.cinnamonCapture ? { log: o.log, run: o.run, runtimeDir: o.cinnamonCapture.runtimeDir } : null;
    this.#recorder = cinnamon ? new CinnamonRecorderSource(cinnamon) : null;
    this.#screenshots = cinnamon ? new ScreenshotVideoSource({ ...cinnamon, decode: decodeScreenshot }) : null;
    ipcMain.on(INTERNAL_CHANNELS.captureFrame, this.#frame);
    ipcMain.on(INTERNAL_CHANNELS.captureStatus, this.#status);
  }

  startVideo(intervalMs: number, onFrame: FrameCallback, onEnded?: () => void): Promise<boolean> {
    const session = this.#video.begin({ frame: onFrame, ended: onEnded });
    this.#starts++;
    this.#interval = { session, ms: clampFrameInterval(intervalMs) };
    const timeoutMs = this.#o.videoStartTimeoutMs ?? VIDEO_START_TIMEOUT_MS;
    return withTimeout(this.#startVideo(session, intervalMs), timeoutMs, () => {
      if (this.#video.isCurrent(session)) {
        this.#o.log.warn(`Screen capture did not start within ${timeoutMs} ms; giving up`);
        this.#grant.failed();
        this.stopVideo();
      }
      return false;
    });
  }

  stopVideo(): void {
    this.#video.stop();
    this.#interval = null;
    this.#recorder?.stop();
    this.#screenshots?.stop();
    this.#destroyWindow();
  }

  /**
   * CaptureHost.setVideoInterval (the Follow video speed tiers): the current session, running or still starting,
   * samples every `intervalMs` from now on, in the same stream (no new session, no portal dialog). A start still in
   * flight sends the new interval with its page command, or the page applies it when its stream is up.
   */
  setVideoInterval(intervalMs: number): void {
    const session = this.#video.current;
    const wanted = this.#interval;
    if (session === null || wanted === null || wanted.session !== session) return;
    const ms = clampFrameInterval(intervalMs);
    if (ms === wanted.ms) return;
    wanted.ms = ms;
    this.#retunes++;
    this.#o.log.info(`Screen capture interval ${ms} ms (same session)`);
    if (this.#recorder?.running === session) {
      this.#recorder.setInterval(ms);
      return;
    }
    if (this.#screenshots?.running === session) {
      this.#screenshots.setInterval(ms);
      return;
    }
    const win = this.#win;
    if (!win || win.isDestroyed() || this.#opening) return; // the start sends the latest interval
    const cmd: SetVideoIntervalCommand = { session, intervalMs: ms };
    void this.#run(win, `window.evniaCapture.setVideoInterval(${JSON.stringify(cmd)})`, false);
  }

  /** What the backend asked of the video half so far (mock mode: the e2e walkthrough's probe). */
  get videoStats(): CaptureVideoStats {
    const session = this.#video.current;
    const wanted = this.#interval;
    return { starts: this.#starts, retunes: this.#retunes, intervalMs: session !== null && wanted?.session === session ? wanted.ms : null };
  }

  startAudio(onLevel: LevelCallback): Promise<boolean> {
    return this.#audio.start(onLevel);
  }

  stopAudio(): void {
    this.#audio.stop();
  }

  dispose(): void {
    this.stopVideo();
    this.stopAudio();
    this.#audio.dispose?.();
    ipcMain.removeListener(INTERNAL_CHANNELS.captureFrame, this.#frame);
    ipcMain.removeListener(INTERNAL_CHANNELS.captureStatus, this.#status);
  }

  async #startVideo(session: number, intervalMs: number): Promise<boolean> {
    if (this.#o.wayland && !(await this.#screenCastPortal())) {
      if (!this.#video.isCurrent(session)) return false;
      return this.#recorder ? this.#startCinnamon(session, intervalMs) : this.#failed(session);
    }
    if (!this.#video.isCurrent(session)) return false;
    const win = await this.#window();
    if (!this.#video.isCurrent(session)) return false;
    if (!win) return this.#failed(session);
    const sourceId = this.#o.wayland ? null : await this.#primaryScreenSource();
    if (!this.#video.isCurrent(session)) return false;
    if (!this.#o.wayland && !sourceId) {
      this.#o.log.warn('No screen source available for capture');
      return this.#failed(session);
    }
    const cmd: StartVideoCommand = {
      session,
      // the latest interval of this session: a setVideoInterval during the window/source awaits wins
      intervalMs: this.#interval?.session === session ? this.#interval.ms : clampFrameInterval(intervalMs),
      sourceId,
      width: FRAME_WIDTH,
      height: FRAME_HEIGHT,
    };
    const ok = await this.#run(win, `window.evniaCapture.startVideo(${JSON.stringify(cmd)})`, false);
    if (!this.#video.isCurrent(session)) return false;
    return ok === true ? true : this.#failed(session);
  }

  /** The interval `session` wants now (a setVideoInterval may have come during an await), else `fallback`. */
  #wantedMs(session: number, fallback: number): number {
    return this.#interval?.session === session ? this.#interval.ms : clampFrameInterval(fallback);
  }

  /**
   * The portal cannot capture (Cinnamon Wayland): Cinnamon's screen recorder (cinnamon-recorder.ts), and when that does
   * not start, Cinnamon's screenshot service (screenshot-capture.ts).
   */
  async #startCinnamon(session: number, intervalMs: number): Promise<boolean> {
    if (!this.#cinnamonAnnounced) {
      this.#o.log.info("Screen capture: no ScreenCast portal on this Cinnamon Wayland session; Follow Video uses Cinnamon's own screen recorder instead");
      this.#cinnamonAnnounced = true;
    }
    const recorder = this.#recorder!;
    const ms = this.#wantedMs(session, intervalMs);
    const ok = await recorder.start(session, ms, (f) => this.#video.sink(session)?.frame(f));
    if (!this.#video.isCurrent(session)) {
      if (recorder.running === session) recorder.stop();
      return false;
    }
    if (!ok) {
      this.#o.log.info("Screen capture: Cinnamon's screen recorder did not start; using Cinnamon's screenshot service (about 6 frames per second at most)");
      return this.#startScreenshots(session, intervalMs);
    }
    const wanted = this.#wantedMs(session, ms);
    if (wanted !== ms) recorder.setInterval(wanted);
    this.#o.log.info(`capture video-started: Cinnamon's screen recorder, a frame every ${wanted} ms (recorder framerate ${recorderFramerate(wanted)})`);
    return true;
  }

  /** Cinnamon's recorder did not start: frames from its screenshot service (screenshot-capture.ts). */
  async #startScreenshots(session: number, intervalMs: number): Promise<boolean> {
    const shots = this.#screenshots!;
    const ms = this.#wantedMs(session, intervalMs);
    const ok = await shots.start(session, ms, (f) => this.#video.sink(session)?.frame(f));
    if (!this.#video.isCurrent(session)) {
      if (shots.running === session) shots.stop();
      return false;
    }
    if (!ok) {
      this.#o.log.warn(`${this.#portalWarning ?? 'Screen capture unavailable'}; neither Cinnamon's screen recorder nor its screenshot service answered`);
      this.#video.release(session);
      return false;
    }
    // a setVideoInterval during the first shot
    const wanted = this.#wantedMs(session, ms);
    if (wanted !== ms) shots.setInterval(wanted);
    this.#o.log.info(`capture video-started: Cinnamon screenshots every ${wanted} ms (at most about 6 per second)`);
    return true;
  }

  /** The current start failed: nothing else needs the window, and a reused Wayland grant is dropped. */
  #failed(session: number): false {
    this.#grant.failed();
    this.#video.release(session);
    this.#destroyWindow();
    return false;
  }

  #fromCaptureWindow(e: IpcMainEvent): boolean {
    return this.#win !== null && !this.#win.isDestroyed() && e.sender === this.#win.webContents;
  }

  readonly #frame = (e: IpcMainEvent, p: FramePayload): void => {
    if (!this.#fromCaptureWindow(e) || typeof p?.session !== 'number') return;
    const sink = this.#video.sink(p.session);
    if (!sink) return;
    const bytes: unknown = p.data;
    if (!(bytes instanceof Uint8Array || bytes instanceof Uint8ClampedArray) || bytes.length !== p.width * p.height * 4) return;
    const data = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    sink.frame({ width: p.width, height: p.height, data, timestamp: p.timestamp });
  };

  readonly #status = (e: IpcMainEvent, sessionId: unknown, kind: unknown, detail: unknown): void => {
    if (!this.#fromCaptureWindow(e) || typeof sessionId !== 'number' || !this.#video.isCurrent(sessionId)) return;
    const k = String(kind);
    const msg = `capture ${k}${detail ? `: ${String(detail)}` : ''}`;
    if (k === 'video-started') {
      this.#o.log.info(msg);
      this.#grant.started();
    } else if (k === 'video-retuned') this.#o.log.info(msg);
    else this.#o.log.warn(msg);
    if (k === 'video-ended') {
      const sink = this.#video.sink(sessionId);
      this.#grant.ended();
      this.stopVideo();
      this.#ended(sink);
    }
  };

  /** Tells the backend that its capture ended by itself (CaptureHost.startVideo onEnded). */
  #ended(sink: VideoSink | null): void {
    try {
      sink?.ended?.();
    } catch (e) {
      this.#o.log.warn('Capture: the ended callback failed', e);
    }
  }

  /** Whether the portal can be asked for a screen (true when that cannot be determined). */
  async #screenCastPortal(): Promise<boolean> {
    if (this.#portalOk || !this.#o.run) return true;
    const state = screenCastPortalState(await this.#o.run('gdbus', SCREENCAST_PORTAL_ARGS));
    const problem = screenCastPortalProblem(state, this.#o.desktop);
    if (!problem) {
      if (this.#portalWarning) this.#o.log.info('Screen capture: the ScreenCast portal is available again');
      this.#portalWarning = null;
      this.#portalOk = state === 'available';
      return true;
    }
    // with the Cinnamon capture the warning is only logged when that fails too (#startScreenshots)
    if (problem !== this.#portalWarning && !this.#recorder) this.#o.log.warn(problem);
    this.#portalWarning = problem;
    return false;
  }

  async #primaryScreenSource(): Promise<string | null> {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      if (process.platform === 'darwin') this.#logScreenAccess();
      return pickScreenSource(sources, screen.getPrimaryDisplay().id)?.id ?? null;
    } catch (e) {
      this.#o.log.warn('desktopCapturer failed', e);
      return null;
    }
  }

  /**
   * macOS: without the Screen Recording permission the capture shows only the wallpaper and the menu bar, so the
   * colours would follow the desktop picture. The first capture asks for it (getSources); the log says what to do when
   * it was refused. Logged once per status.
   */
  #logScreenAccess(): void {
    let status: string;
    try {
      status = systemPreferences.getMediaAccessStatus('screen');
    } catch {
      return;
    }
    if (status === 'granted' || status === this.#screenAccess) return;
    this.#screenAccess = status;
    const how = 'allow this app in System Settings → Privacy & Security → Screen & System Audio Recording, then quit and restart it';
    if (status === 'not-determined') this.#o.log.info(`Screen recording permission not decided yet: macOS asks now; ${how}`);
    else this.#o.log.warn(`Screen recording permission is "${status}": Follow video sees only the desktop picture; ${how}`);
  }

  #captureSession(): Session {
    if (this.#session) return this.#session;
    const ses = session.fromPartition(CAPTURE_PARTITION);
    installNetworkGuard(ses, {
      log: this.#o.log,
      hubPort: () => null,
      // the capture page and its script (capture/ in the app tree); no other file of the disk
      fileRoots: [this.#o.paths.appRoot],
      mayCapture: (wc) => this.#win !== null && !this.#win.isDestroyed() && wc === this.#win.webContents,
    });
    ses.setDisplayMediaRequestHandler(
      (_request, callback) => {
        const answer = (streams: Parameters<typeof callback>[0]) => {
          try {
            callback(streams);
          } catch (e) {
            // The requesting page was destroyed (stopVideo) while the portal dialog was open.
            this.#o.log.debug('Display media request already gone', e);
          }
        };
        const granted = this.#grant.reuse();
        if (granted) {
          this.#o.log.info('Screen capture: reusing the screen granted earlier in this run');
          answer({ video: granted });
          return;
        }
        desktopCapturer
          .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
          .then((sources) => {
            const source = pickScreenSource(sources, screen.getPrimaryDisplay().id);
            if (source) this.#grant.picked(source);
            else this.#o.log.warn('Screen capture was not granted (no source selected)');
            answer(source ? { video: source } : {});
          })
          .catch((e: unknown) => {
            this.#o.log.warn('Screen capture portal failed', e);
            answer({});
          });
      },
      { useSystemPicker: true },
    );
    this.#session = ses;
    return ses;
  }

  /** The loaded capture window; a destroy during the load makes the next call open a new one. */
  #window(): Promise<BrowserWindow | null> {
    if (this.#win && !this.#win.isDestroyed() && !this.#opening) return Promise.resolve(this.#win);
    if (!this.#opening) {
      const opening: Promise<BrowserWindow | null> = this.#open().finally(() => {
        if (this.#opening === opening) this.#opening = null;
      });
      this.#opening = opening;
    }
    return this.#opening;
  }

  async #open(): Promise<BrowserWindow | null> {
    const { paths, log } = this.#o;
    const win = new BrowserWindow({
      show: false,
      width: 320,
      height: 240,
      skipTaskbar: true,
      webPreferences: {
        preload: paths.capturePreload,
        session: this.#captureSession(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
        devTools: false,
      },
    });
    const url = pathToFileURL(paths.captureHtml).href;
    hardenWebContents(win.webContents, () => [url], log);
    this.#win = win;
    win.once('closed', () => {
      if (this.#win === win) this.#win = null;
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      if (this.#win !== win) return;
      log.warn('Capture page process gone; follow-video stopped', details.reason);
      const session = this.#video.current;
      const sink = session === null ? null : this.#video.sink(session);
      this.stopVideo();
      this.#ended(sink);
    });
    try {
      await win.loadFile(paths.captureHtml);
    } catch (e) {
      if (this.#win === win) {
        log.error('Capture page failed to load', e);
        this.#destroyWindow();
      }
      return null;
    }
    return this.#win === win && !win.isDestroyed() ? win : null;
  }

  async #run<T>(win: BrowserWindow, code: string, fallback: T): Promise<T> {
    if (win.isDestroyed()) return fallback;
    try {
      return (await win.webContents.executeJavaScript(code, true)) as T;
    } catch (e) {
      if (!win.isDestroyed()) this.#o.log.warn('Capture command failed', e);
      return fallback;
    }
  }

  #destroyWindow(): void {
    const win = this.#win;
    this.#win = null;
    this.#opening = null;
    if (win && !win.isDestroyed()) win.destroy();
  }
}

/** A whole-stage Cinnamon screenshot as the grid frame of the primary display (screenshot-capture.ts). */
function decodeScreenshot(file: string): CaptureFrame | null {
  const image = nativeImage.createFromPath(file);
  if (image.isEmpty()) return null;
  const crop = primaryCrop(
    screen.getAllDisplays().map((d) => d.bounds),
    screen.getPrimaryDisplay().bounds,
    image.getSize(),
  );
  const grid = (crop ? image.crop(crop) : image).resize({ width: FRAME_WIDTH, height: FRAME_HEIGHT, quality: 'best' });
  const size = grid.getSize();
  const bitmap = grid.toBitmap();
  if (size.width !== FRAME_WIDTH || size.height !== FRAME_HEIGHT || bitmap.length !== FRAME_WIDTH * FRAME_HEIGHT * 4) return null;
  return { width: FRAME_WIDTH, height: FRAME_HEIGHT, data: bgraToRgba(bitmap), timestamp: Date.now() };
}
