// Follow-audio on Windows and macOS: the level of what the default output device plays (09 §8; audio-monitor.ts is the
// Linux counterpart, which records the sink monitor with parec).
//
// The vendor captured the default render endpoint with NAudio's WasapiLoopbackCapture (AudioSyncController.cs, 09
// §8.1). Chromium has the same WASAPI loopback: getDisplayMedia in a hidden window, answered with the primary screen
// and `audio: 'loopback'` (Windows only), whose video track the page stops at once (src/capture/page.ts startAudio).
// macOS has the same `audio: 'loopback'` through Core Audio's process taps (macOS 14.2 and later), once main enables
// Chromium's MacCatapLoopbackAudioForScreenShare feature (src/main/index.ts); the first start asks the user for
// "Screen & System Audio Recording" (NSAudioCaptureUsageDescription in the bundle's Info.plist).
// The page posts the mono mean of every 2048 frames at 48 kHz; every 40 ms the latest 2048 samples go through the
// vendor DFT and ConvertToSingleData (audio-level.ts), as on Linux. Like the video capture, the window has its own
// in-memory session, guarded like every other (network-guard.ts), so the permission and display-media handler never
// apply to the vendor renderer.
//
// start() resolves true on the first samples, false when the window, the loopback stream or the samples do not come
// within startTimeoutMs. Afterwards a stream that ends or goes quiet for watchdogMs (Chromium keeps posting
// silence while nothing plays, so quiet means broken) is opened again, with a backoff while it keeps failing.
// Deviation: the vendor answered 0 while the default endpoint was muted (it watched the endpoint volume through Core
// Audio). Loopback is captured before the endpoint volume and mute, and this port has no Core Audio binding, so while
// the output is muted the lights keep following what plays.

import { pathToFileURL } from 'node:url';
import { BrowserWindow, desktopCapturer, ipcMain, screen, session, type IpcMainEvent, type Session } from 'electron';
import type { Logger } from '../backend/types.ts';
import type { AudioPayload, StartAudioCommand } from '../capture/protocol.ts';
import { AUDIO_FFT_SIZE, AUDIO_INTERVAL_MS, dftData, levelFromSpectrum } from './audio-level.ts';
import { DEFAULT_AUDIO_MONITOR_TIMING, type LevelCallback, MONITOR_SAMPLE_RATE, MonoRing } from './audio-monitor.ts';
import { pickScreenSource } from './capture-sources.ts';
import { hardenWebContents, installNetworkGuard } from './network-guard.ts';
import type { AppPaths } from './paths.ts';
import { INTERNAL_CHANNELS } from './shared/channels.ts';

export const AUDIO_CAPTURE_PARTITION = 'evnia-audio-capture';

export interface LoopbackAudioTiming {
  /** start() resolves false without samples by then (the first start also brings up the window). */
  startTimeoutMs: number;
  /** No samples for this long → the stream is opened again. */
  watchdogMs: number;
  /** First delay before a failed stream is opened again; doubles while it keeps failing. */
  restartDelayMs: number;
  restartDelayMaxMs: number;
}

export const DEFAULT_LOOPBACK_TIMING: LoopbackAudioTiming = {
  startTimeoutMs: 10_000,
  watchdogMs: DEFAULT_AUDIO_MONITOR_TIMING.watchdogMs,
  restartDelayMs: DEFAULT_AUDIO_MONITOR_TIMING.restartDelayMs,
  restartDelayMaxMs: DEFAULT_AUDIO_MONITOR_TIMING.restartDelayMaxMs,
};

export interface LoopbackAudioOptions {
  paths: AppPaths;
  log: Logger;
  timing?: Partial<LoopbackAudioTiming>;
}

export class LoopbackAudioCapture {
  readonly #o: LoopbackAudioOptions;
  readonly #timing: LoopbackAudioTiming;
  readonly #ring = new MonoRing(AUDIO_FFT_SIZE, 1);
  #session: Session | null = null;
  #win: BrowserWindow | null = null;
  /** Session number of the current start (0: none); messages of other numbers are dropped. */
  #current = 0;
  #next = 0;
  #onLevel: LevelCallback | null = null;
  #settle: ((ok: boolean) => void) | null = null;
  #ticker: ReturnType<typeof setInterval> | null = null;
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  #lastSamplesAt = 0;
  #failures = 0;
  #running = false;

  constructor(o: LoopbackAudioOptions) {
    this.#o = o;
    this.#timing = { ...DEFAULT_LOOPBACK_TIMING, ...o.timing };
    ipcMain.on(INTERNAL_CHANNELS.captureAudio, this.#samples);
    ipcMain.on(INTERNAL_CHANNELS.captureStatus, this.#status);
  }

  /** CaptureHost.startAudio: true once samples arrive. A start supersedes (and resolves false for) the previous one. */
  start(onLevel: LevelCallback): Promise<boolean> {
    this.stop();
    this.#onLevel = onLevel;
    this.#failures = 0;
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.#o.log.warn(`Follow-audio unavailable: no loopback audio within ${this.#timing.startTimeoutMs} ms`);
        this.stop();
      }, this.#timing.startTimeoutMs);
      this.#settle = (ok) => {
        clearTimeout(timeout);
        this.#settle = null;
        resolve(ok);
      };
      void this.#open();
    });
  }

  stop(): void {
    this.#settle?.(false);
    this.#running = false;
    this.#onLevel = null;
    this.#current = 0;
    if (this.#ticker) clearInterval(this.#ticker);
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#ticker = this.#restartTimer = null;
    this.#ring.clear();
    this.#destroyWindow();
  }

  dispose(): void {
    this.stop();
    ipcMain.removeListener(INTERNAL_CHANNELS.captureAudio, this.#samples);
    ipcMain.removeListener(INTERNAL_CHANNELS.captureStatus, this.#status);
  }

  /** A new stream in a fresh window (the first start, or a restart after a failure). */
  async #open(): Promise<void> {
    const id = ++this.#next;
    this.#current = id;
    this.#lastSamplesAt = Date.now(); // the watchdog counts from the open
    this.#destroyWindow();
    const win = await this.#window();
    if (this.#current !== id) return;
    if (!win) {
      this.#failed('the audio capture page did not load');
      return;
    }
    const cmd: StartAudioCommand = { session: id, sampleRate: MONITOR_SAMPLE_RATE, bufferSize: AUDIO_FFT_SIZE };
    let ok = false;
    try {
      ok = (await win.webContents.executeJavaScript(`window.evniaCapture.startAudio(${JSON.stringify(cmd)})`, true)) === true;
    } catch (e) {
      if (this.#current === id) this.#o.log.warn('Audio capture command failed', e);
    }
    if (this.#current === id && !ok) this.#failed('no loopback audio stream');
  }

  /** The current stream failed: before the first samples the start fails, afterwards it is opened again later. */
  #failed(why: string): void {
    this.#destroyWindow();
    if (!this.#running) {
      this.#o.log.warn(`Follow-audio unavailable: ${why}`);
      this.stop();
      return;
    }
    if (this.#restartTimer) return;
    const delay = Math.min(this.#timing.restartDelayMs * 2 ** this.#failures, this.#timing.restartDelayMaxMs);
    this.#o.log.warn(`Follow-audio: ${why}; capturing again in ${delay} ms`);
    this.#failures++;
    this.#current = 0;
    this.#ring.clear();
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (this.#running) void this.#open();
    }, delay);
  }

  #fromWindow(e: IpcMainEvent): boolean {
    return this.#win !== null && !this.#win.isDestroyed() && e.sender === this.#win.webContents;
  }

  readonly #samples = (e: IpcMainEvent, p: AudioPayload): void => {
    if (!this.#fromWindow(e) || p?.session !== this.#current || this.#current === 0) return;
    const samples: unknown = p.samples;
    if (!(samples instanceof Float32Array) || samples.length === 0) return;
    this.#lastSamplesAt = Date.now();
    this.#failures = 0;
    this.#ring.push(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
    if (!this.#running) {
      this.#running = true;
      this.#o.log.info(`Follow-audio capturing the default output device (${process.platform === 'darwin' ? 'Core Audio tap' : 'WASAPI loopback'})`);
      this.#settle?.(true);
      this.#ticker = setInterval(() => this.#tick(), AUDIO_INTERVAL_MS);
    }
  };

  readonly #status = (e: IpcMainEvent, sessionId: unknown, kind: unknown, detail: unknown): void => {
    if (!this.#fromWindow(e) || sessionId !== this.#current) return;
    const k = String(kind);
    if (k === 'audio-started') this.#o.log.info(`capture ${k}${detail ? `: ${String(detail)}` : ''}`);
    else if (k === 'audio-ended' || k === 'audio-error') this.#failed(String(detail || k));
  };

  #tick(): void {
    if (!this.#running) return;
    if (this.#current !== 0 && Date.now() - this.#lastSamplesAt > this.#timing.watchdogMs) {
      this.#failed(`no loopback samples for ${this.#timing.watchdogMs} ms`);
      return;
    }
    try {
      const spectrum = dftData(this.#ring.snapshot(), MONITOR_SAMPLE_RATE);
      this.#onLevel?.(levelFromSpectrum(spectrum), Float32Array.from(spectrum));
    } catch (e) {
      this.#o.log.error('Follow-audio level callback failed', e);
    }
  }

  #captureSession(): Session {
    if (this.#session) return this.#session;
    const ses = session.fromPartition(AUDIO_CAPTURE_PARTITION);
    installNetworkGuard(ses, {
      log: this.#o.log,
      hubPort: () => null,
      fileRoots: [this.#o.paths.appRoot],
      mayCapture: (wc) => this.#win !== null && !this.#win.isDestroyed() && wc === this.#win.webContents,
    });
    ses.setDisplayMediaRequestHandler((_request, callback) => {
      const answer = (streams: Parameters<typeof callback>[0]) => {
        try {
          callback(streams);
        } catch (e) {
          this.#o.log.debug('Display media request already gone', e);
        }
      };
      desktopCapturer
        .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
        .then((sources) => {
          const source = pickScreenSource(sources, screen.getPrimaryDisplay().id);
          if (!source) this.#o.log.warn('Loopback audio: no screen source to attach the audio to');
          answer(source ? { video: source, audio: 'loopback' } : {});
        })
        .catch((e: unknown) => {
          this.#o.log.warn('Loopback audio: desktopCapturer failed', e);
          answer({});
        });
    });
    this.#session = ses;
    return ses;
  }

  async #window(): Promise<BrowserWindow | null> {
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
      if (this.#win === win) this.#failed(`audio capture page process gone (${details.reason})`);
    });
    try {
      await win.loadFile(paths.captureHtml);
    } catch (e) {
      if (this.#win === win) log.error('Audio capture page failed to load', e);
      return null;
    }
    return this.#win === win && !win.isDestroyed() ? win : null;
  }

  #destroyWindow(): void {
    const win = this.#win;
    this.#win = null;
    if (win && !win.isDestroyed()) win.destroy();
  }
}
