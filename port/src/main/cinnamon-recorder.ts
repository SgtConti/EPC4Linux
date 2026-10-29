// Follow-video on Cinnamon Wayland (capture-host.ts), first choice: Cinnamon's own screen recorder, with a GStreamer
// pipeline that scales each frame to the 50×40 grid inside Cinnamon and writes it to this process.
//
// Cinnamon 6.4 on Wayland has no ScreenCast portal (capture-sources.ts "ScreenCast portal check"), so Chromium gets
// no stream. The compositor process does have the recorder behind Ctrl+Alt+Shift+R (Cinnamon.Recorder,
// cinnamon-recorder.c), and it takes any GStreamer pipeline. It is started through org.Cinnamon.Eval, which runs
// JavaScript in Cinnamon for any client of the session bus:
//   1. this process listens on a Unix socket in a private directory under $XDG_RUNTIME_DIR (the temporary directory
//      when the socket's path would not fit a sockaddr_un there);
//   2. RECORDER_START_JS connects to it with Gio, writes a header naming the launch (recorderHeader), and starts a
//      Cinnamon.Recorder of the primary monitor, without the cursor, whose pipeline (RECORDER_PIPELINE) writes into
//      that connection; the recorder puts its source and a videoconvert in front;
//   3. each frame arrives as 50×40 BGRx (RECORDER_FRAME_BYTES) and goes to the sink as RGBA. A connection whose header
//      names an earlier launch is drained, so frames of a recorder that was replaced never reach the sink.
// Measured 2026-10-24 on Cinnamon 6.4.10 (3440×1440, Radeon RX 9070): the recorder reads a frame back on Muffin's
// main thread after a stage paint, ~5.5 ms (~3.7 ms of it fixed, so a smaller area hardly helps); the scaling runs
// on a GStreamer thread (~1.2 ms, every pixel averaged). No PNG is encoded, so where the screenshot service
// (screenshot-capture.ts) kept Cinnamon at ~97% of a core for 6 frames per second, the recorder gives 25 at ~12% above
// what compositing the screen costs anyway. It captures after repaints only, so a still screen costs nothing and sends
// a frame a second (the recorder's own MAXIMUM_PAUSE_TIME redraw).
//
// Frame rate: the recorder keeps 3/4 of 1/framerate between two frames and drops the paints in between, so the
// framerate asked for an interval is round(750 / interval) (recorderFramerate): High (40 ms) → 19, 25 frames per
// second; Normal (100 ms) → 8, 10.7; Low (300 ms) → 3, 4; paused (1000 ms) → 1, 1.3. The framerate is fixed while the
// recorder runs, so a new one restarts it (a new connection; the old one is drained). A dropped paint that was the
// last before the screen went still (a window switched, a video paused) would only be captured by that 1 s redraw, so
// the injected code repaints once more recorderTrailMs after the last paint, which the recorder then takes.
//
// Lifetime and failures:
//   - the injected code keeps its state in globalThis.__evniaFollowVideo, and a start first stops what is there, so
//     an app that died never leaves a second recorder behind; stop() runs RECORDER_STOP_JS;
//   - Cinnamon shuts its end of the socket down 1 s after it stopped a running recorder and closes it only after 10 s:
//     the pipeline drains on its own after close(), the shutdown fails any write still blocked on the socket, and a
//     streaming thread must never write into whatever reuses the descriptor. This side reads a connection it no longer
//     wants to its end (RECORDER_DRAIN_MS at most), so the recorder ends cleanly instead of with a write error;
//   - when this process closes the socket (it crashed), the recorder's write fails, the recorder stops itself and
//     the injected watchdog releases the socket: Cinnamon never keeps recording for nobody;
//   - a monitor change stops the recorder (its area and frame size are fixed while it runs), from an idle callback, not
//     inside the signal while Muffin reconfigures (the stop paints a last frame). That and any other end of a stream
//     that had frames restart it after RECORDER_RETRY_MS, doubling up to RECORDER_RETRY_MAX_MS while restarts fail; the
//     frames resume on their own. A launch that sends frames counts as working whatever its Eval reply says (gdbus may
//     time out on a busy Cinnamon after the recorder started);
//   - the first start fails (false) when Eval is refused or throws, the recorder does not start (a GStreamer element
//     missing), or no frame came within RECORDER_FIRST_FRAME_MS: capture-host.ts then uses the screenshot service.
// Every stop leaves "Recording stopped" and four GLib criticals in ~/.xsession-errors: cinnamon-recorder.c adds the
// recording to the recent files even when its pipeline wrote no file. They are harmless.

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaptureFrame, Logger } from '../backend/types.ts';
import { realTimers, type EffectTimers } from '../backend/ambiglow/timers.ts';
import { clampFrameInterval, FRAME_HEIGHT, FRAME_WIDTH } from '../capture/protocol.ts';
import type { CommandResult, CommandRunner } from './child-process.ts';
import { gvariantString, parseGVariant } from './gvariant.ts';

/** Where the injected code keeps its state in Cinnamon (globalThis). */
export const RECORDER_STATE_KEY = '__evniaFollowVideo';
/** One frame as the pipeline writes it: FRAME_WIDTH × FRAME_HEIGHT BGRx. */
export const RECORDER_FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT * 4;
/** A started recorder that has not sent a frame after this long failed (it sends one within ~0.3 s). */
export const RECORDER_FIRST_FRAME_MS = 3000;
/** An Eval call that has not answered after this long failed. */
export const RECORDER_EVAL_TIMEOUT_MS = 5000;
export const RECORDER_RETRY_MS = 500;
export const RECORDER_RETRY_MAX_MS = 10_000;
/** A connection no longer wanted is destroyed after this long if Cinnamon has not closed it (it does after 2 s). */
export const RECORDER_DRAIN_MS = 5000;
/** The longest path a Unix socket can have (sockaddr_un.sun_path, less its NUL). */
export const SOCKET_PATH_MAX = 107;
const SOCKET_DIR_PREFIX = 'evnia-recorder-';
const SOCKET_NAME = 'frames.sock';
/** What a connection starts with: RECORDER_HEADER_MAGIC and the launch, 8 digits (recorderHeader). */
export const RECORDER_HEADER_MAGIC = 'EVNIAREC';
export const RECORDER_HEADER_BYTES = 16;

/**
 * The recorder's pipeline after its source and videoconvert (BGRx at the monitor's resolution): a leaky one-frame
 * queue, so a slow reader drops frames instead of piling them up in Cinnamon's memory; the multi-tap scaler, which
 * averages every pixel into the grid (the 2-tap default samples a few); the grid without borders, like the capture
 * page's drawImage; the connection to this process (%FD%, filled in by the injected code).
 */
export const RECORDER_PIPELINE =
  'queue leaky=downstream max-size-buffers=1 max-size-bytes=0 max-size-time=0 ' +
  '! videoscale method=bilinear2 add-borders=false ' +
  `! video/x-raw,format=BGRx,width=${FRAME_WIDTH},height=${FRAME_HEIGHT} ` +
  '! fdsink fd=%FD% sync=false async=false';

/**
 * Runs in Cinnamon (org.Cinnamon.Eval) with { path, fps, trail, pipeline, header }: stops a recorder an earlier start
 * left, connects to `path`, writes `header` (ASCII), records the primary monitor into the connection, and answers
 * { ok, width, height, fps } or { ok: false, error }. See the file header for the watchdog, the repaint `trail` ms after
 * the last paint, the monitor change and the delayed close.
 */
export const RECORDER_START_JS = `(function (o) {
  const { Gio, GLib, Cinnamon } = imports.gi;
  const Main = imports.ui.main;
  const KEY = '${RECORDER_STATE_KEY}';
  if (globalThis[KEY]) globalThis[KEY].stop();
  const pm = Main.layoutManager.primaryMonitor;
  if (!pm) return { ok: false, error: 'no primary monitor' };
  const s = { stopped: false, timers: [], monitors: 0, paint: 0, trailing: 0 };
  let conn = null;
  let rec = null;
  const later = (ms, fn) => {
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      s.timers = s.timers.filter((t) => t !== id);
      fn();
      return GLib.SOURCE_REMOVE;
    });
    s.timers.push(id);
  };
  const idle = (fn) => {
    const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      s.timers = s.timers.filter((t) => t !== id);
      fn();
      return GLib.SOURCE_REMOVE;
    });
    s.timers.push(id);
  };
  s.stop = () => {
    if (s.stopped) return;
    s.stopped = true;
    s.timers.forEach((id) => GLib.source_remove(id));
    s.timers = [];
    if (s.trailing) GLib.source_remove(s.trailing);
    if (s.paint) global.stage.disconnect(s.paint);
    if (s.monitors) Main.layoutManager.disconnect(s.monitors);
    if (globalThis[KEY] === s) delete globalThis[KEY];
    const recording = rec !== null && rec.is_recording();
    if (recording) rec.close();
    const c = conn;
    if (c === null) return;
    if (!recording) {
      c.close(null);
      return;
    }
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
      try { c.get_socket().shutdown(true, true); } catch (e) {}
      return GLib.SOURCE_REMOVE;
    });
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10000, () => {
      try { c.close(null); } catch (e) {}
      return GLib.SOURCE_REMOVE;
    });
  };
  globalThis[KEY] = s;
  try {
    conn = new Gio.SocketClient().connect(Gio.UnixSocketAddress.new(o.path), null);
    conn.get_output_stream().write_all(Uint8Array.from(o.header, (ch) => ch.charCodeAt(0)), null);
    rec = new Cinnamon.Recorder({ stage: global.stage, display: global.display });
    rec.set_draw_cursor(false);
    rec.set_framerate(o.fps);
    rec.set_area(pm.x, pm.y, pm.width, pm.height);
    rec.set_pipeline(o.pipeline.replace('%FD%', String(conn.get_socket().get_fd())));
    const started = rec.record();
    if (!(Array.isArray(started) ? started[0] : started)) throw new Error('the recorder did not start');
  } catch (e) {
    s.stop();
    return { ok: false, error: String(e) };
  }
  later(250, () => global.stage.queue_redraw());
  const watch = () => {
    if (rec.is_recording()) later(1000, watch);
    else s.stop();
  };
  later(1000, watch);
  let forced = false;
  s.paint = global.stage.connect('after-paint', () => {
    if (forced) {
      forced = false;
      return;
    }
    if (s.trailing) GLib.source_remove(s.trailing);
    s.trailing = GLib.timeout_add(GLib.PRIORITY_DEFAULT, o.trail, () => {
      s.trailing = 0;
      forced = true;
      global.stage.queue_redraw();
      return GLib.SOURCE_REMOVE;
    });
  });
  s.monitors = Main.layoutManager.connect('monitors-changed', () => idle(() => s.stop()));
  return { ok: true, width: pm.width, height: pm.height, fps: o.fps };
})`;

/** Runs in Cinnamon: stops the recorder of the last start, if it still runs. */
export const RECORDER_STOP_JS = `(function () {
  const s = globalThis['${RECORDER_STATE_KEY}'];
  if (s) s.stop();
  return { stopped: !!s };
})()`;

/** The framerate to ask of the recorder for frames every `intervalMs` (see the header). */
export function recorderFramerate(intervalMs: number): number {
  return Math.min(30, Math.max(1, Math.round(750 / clampFrameInterval(intervalMs))));
}

/** Where the private socket directory goes: `runtimeDir`, or `fallback` when the socket's path would be too long there. */
export function socketBaseDir(runtimeDir: string, fallback: string = tmpdir()): string {
  return Buffer.byteLength(join(runtimeDir, `${SOCKET_DIR_PREFIX}XXXXXX`, SOCKET_NAME)) <= SOCKET_PATH_MAX ? runtimeDir : fallback;
}

/** How long after the last paint the injected code repaints once more: just past the recorder's least frame spacing. */
export function recorderTrailMs(fps: number): number {
  return Math.ceil(750 / fps) + 5;
}

/** The first bytes of the connection of `launch`. */
export function recorderHeader(launch: number): string {
  return `${RECORDER_HEADER_MAGIC}${String(launch % 1e8).padStart(8, '0')}`;
}

/** The launch a connection's first RECORDER_HEADER_BYTES name, or null when they are not a header. */
export function parseRecorderHeader(bytes: Uint8Array): number | null {
  const text = Buffer.from(bytes).toString('latin1');
  if (text.length !== RECORDER_HEADER_BYTES || !text.startsWith(RECORDER_HEADER_MAGIC)) return null;
  const digits = text.slice(RECORDER_HEADER_MAGIC.length);
  return /^\d{8}$/.test(digits) ? Number(digits) : null;
}

/** The Eval code of `launch`: a recorder sending to the socket at `path`. */
export function recorderStartCode(path: string, fps: number, launch: number): string {
  const args = { path, fps, trail: recorderTrailMs(fps), pipeline: RECORDER_PIPELINE, header: recorderHeader(launch) };
  return `${RECORDER_START_JS}(${JSON.stringify(args)})`;
}

/** gdbus arguments of org.Cinnamon.Eval(code). */
export function cinnamonEvalArgs(code: string): readonly string[] {
  return ['call', '--session', '--dest', 'org.Cinnamon', '--object-path', '/org/Cinnamon', '--method', 'org.Cinnamon.Eval', gvariantString(code)];
}

/** The value the Eval'd code returned (its JSON), or why there is none. */
export function evalReply(r: CommandResult): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!r.ok) return { ok: false, error: r.error ?? 'gdbus failed' };
  const text = r.stdout.trim();
  let reply: unknown;
  try {
    reply = parseGVariant(text);
  } catch {
    return { ok: false, error: `unreadable reply ${text.slice(0, 120)}` };
  }
  if (!Array.isArray(reply) || typeof reply[0] !== 'boolean' || typeof reply[1] !== 'string') return { ok: false, error: `unexpected reply ${text.slice(0, 120)}` };
  if (!reply[0]) return { ok: false, error: `the code failed in Cinnamon: ${reply[1].slice(0, 200)}` };
  try {
    return { ok: true, value: reply[1] === '' ? undefined : JSON.parse(reply[1]) };
  } catch {
    return { ok: false, error: `unreadable result ${reply[1].slice(0, 120)}` };
  }
}

/** The BGRx the pipeline writes as the RGBA of a CaptureFrame (opaque). */
export function bgrxToRgba(bgrx: Uint8Array): Uint8ClampedArray {
  const out = new Uint8ClampedArray(bgrx.length);
  for (let i = 0; i + 3 < bgrx.length; i += 4) {
    out[i] = bgrx[i + 2]!;
    out[i + 1] = bgrx[i + 1]!;
    out[i + 2] = bgrx[i]!;
    out[i + 3] = 255;
  }
  return out;
}

export interface CinnamonRecorderOptions {
  log: Logger;
  run: CommandRunner;
  /** Where the private socket directory is made ($XDG_RUNTIME_DIR). */
  runtimeDir: string;
  timers?: EffectTimers;
  /** RECORDER_FIRST_FRAME_MS (tests). */
  firstFrameMs?: number;
}

interface Stream {
  readonly session: number;
  readonly sink: (f: CaptureFrame) => void;
  intervalMs: number;
  dir: string | null;
  server: Server | null;
  socketPath: string;
  /** The connection of the current launch (its header read); every other one is drained. */
  conn: Socket | null;
  /** Every connection of this stream, drained when it ends. */
  readonly sockets: Set<Socket>;
  /** The start of a frame that has not fully arrived. */
  partial: Buffer;
  /** Launches so far: the reply or timeout of an older one is ignored. */
  launch: number;
  /** Frames of the current launch. */
  frames: number;
  /** The Eval reply of the current launch was handled. */
  replied: boolean;
  /** The current launch's connection closed before its first frame and before the reply, which then decides. */
  closedEarly: boolean;
  /** Launches in a row that gave no frame. */
  failures: number;
  /** The first-frame timeout or the restart delay. */
  timer: unknown;
  /** start()'s answer, until the first frame or the first failure. */
  started: ((ok: boolean) => void) | null;
  /** A recorder was started in Cinnamon for this stream (the end then stops it). */
  evaluated: boolean;
  ended: boolean;
}

const NO_BYTES = Buffer.alloc(0);

export class CinnamonRecorderSource {
  readonly #o: CinnamonRecorderOptions;
  readonly #timers: EffectTimers;
  #stream: Stream | null = null;
  /** Eval calls run one after the other, so a stop never overtakes the start before it. */
  #evals: Promise<unknown> = Promise.resolve();

  constructor(o: CinnamonRecorderOptions) {
    this.#o = o;
    this.#timers = o.timers ?? realTimers;
  }

  /** Starts the recorder; true once its first frame went to `sink` and `session` is still the running one. */
  async start(session: number, intervalMs: number, sink: (f: CaptureFrame) => void): Promise<boolean> {
    this.stop();
    const stream: Stream = {
      session,
      sink,
      intervalMs,
      dir: null,
      server: null,
      socketPath: '',
      conn: null,
      sockets: new Set(),
      partial: NO_BYTES,
      launch: 0,
      frames: 0,
      replied: false,
      closedEarly: false,
      failures: 0,
      timer: null,
      started: null,
      evaluated: false,
      ended: false,
    };
    this.#stream = stream;
    try {
      stream.dir = await mkdtemp(join(socketBaseDir(this.#o.runtimeDir), SOCKET_DIR_PREFIX));
      if (!stream.ended) {
        stream.socketPath = join(stream.dir, SOCKET_NAME);
        stream.server = await this.#listen(stream);
      }
    } catch (e) {
      if (!stream.ended) this.#o.log.warn("Screen capture (Cinnamon's recorder): no socket for the frames", e);
      this.#end(stream);
      return false;
    }
    if (stream.ended) {
      this.#release(stream);
      return false;
    }
    const ok = await new Promise<boolean>((resolve) => {
      stream.started = resolve;
      void this.#launch(stream);
    });
    if (!ok) this.#end(stream);
    return ok && !stream.ended;
  }

  /** A new frame interval: the recorder restarts when its framerate changes. */
  setInterval(intervalMs: number): void {
    const stream = this.#stream;
    if (!stream || stream.intervalMs === intervalMs) return;
    const before = recorderFramerate(stream.intervalMs);
    stream.intervalMs = intervalMs;
    // before the socket listens, the start's own launch takes the new interval
    if (stream.server !== null && recorderFramerate(intervalMs) !== before) void this.#launch(stream);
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
    if (!stream.ended) {
      stream.ended = true;
      if (stream.timer !== null) this.#timers.clearTimeout(stream.timer);
      stream.timer = null;
      const started = stream.started;
      stream.started = null;
      started?.(false);
      if (stream.evaluated) {
        void this.#eval(RECORDER_STOP_JS).then((r) => {
          const reply = evalReply(r);
          if (!reply.ok) this.#o.log.debug("Stopping Cinnamon's recorder failed", reply.error);
        });
      }
      stream.conn = null;
      for (const socket of stream.sockets) this.#drain(socket);
      stream.sockets.clear();
    }
    this.#release(stream);
  }

  /** Closes the server and removes the directory of an ended stream (again after an await that made one). */
  #release(stream: Stream): void {
    const server = stream.server;
    stream.server = null;
    server?.close();
    const dir = stream.dir;
    stream.dir = null;
    if (dir) void rm(dir, { recursive: true, force: true }).catch((e: unknown) => this.#o.log.debug('Removing the recorder socket directory failed', e));
  }

  #listen(stream: Stream): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => this.#connected(stream, socket));
      server.once('error', reject);
      server.listen(stream.socketPath, () => {
        server.off('error', reject);
        server.on('error', (e) => this.#o.log.debug('Recorder socket error', e));
        resolve(server);
      });
    });
  }

  /** Cinnamon connected: the connection becomes the current one once its header names the current launch. */
  #connected(stream: Stream, socket: Socket): void {
    if (stream.ended) {
      socket.destroy();
      return;
    }
    stream.sockets.add(socket);
    let head: Buffer | null = NO_BYTES;
    socket.on('data', (chunk: Buffer) => {
      if (stream.conn === socket) {
        this.#data(stream, chunk);
        return;
      }
      if (head === null) return; // drained
      head = Buffer.concat([head, chunk]);
      if (head.length < RECORDER_HEADER_BYTES) return;
      const launch = parseRecorderHeader(head.subarray(0, RECORDER_HEADER_BYTES));
      const rest = head.subarray(RECORDER_HEADER_BYTES);
      head = null;
      if (stream.ended || launch !== stream.launch) {
        this.#drain(socket);
        return;
      }
      if (stream.conn) this.#drain(stream.conn);
      stream.conn = socket;
      stream.partial = NO_BYTES;
      stream.frames = 0;
      if (rest.length > 0) this.#data(stream, rest);
    });
    socket.on('error', (e) => this.#o.log.debug('Recorder connection error', e));
    socket.on('close', () => {
      stream.sockets.delete(socket);
      if (stream.conn !== socket) return;
      stream.conn = null;
      this.#closed(stream);
    });
  }

  /**
   * A connection whose frames are no longer wanted: read to its end (Cinnamon closes it once its recorder drained,
   * see the header), destroyed after RECORDER_DRAIN_MS if that does not happen.
   */
  #drain(socket: Socket): void {
    const timer = this.#timers.setTimeout(() => socket.destroy(), RECORDER_DRAIN_MS);
    socket.once('close', () => this.#timers.clearTimeout(timer));
  }

  /** Complete frames to the sink, the newest of a chunk only (an app that fell behind skips the older ones). */
  #data(stream: Stream, chunk: Buffer): void {
    const bytes = stream.partial.length > 0 ? Buffer.concat([stream.partial, chunk]) : chunk;
    const n = Math.floor(bytes.length / RECORDER_FRAME_BYTES);
    if (n === 0) {
      stream.partial = bytes;
      return;
    }
    stream.partial = Buffer.from(bytes.subarray(n * RECORDER_FRAME_BYTES));
    const first = stream.frames === 0;
    stream.frames += n;
    if (first) {
      if (stream.timer !== null) this.#timers.clearTimeout(stream.timer);
      stream.timer = null;
      if (stream.failures > 0) this.#o.log.info("Screen capture (Cinnamon's recorder): recording again");
      stream.failures = 0;
      const started = stream.started;
      stream.started = null;
      started?.(true);
    }
    const frame: CaptureFrame = {
      width: FRAME_WIDTH,
      height: FRAME_HEIGHT,
      data: bgrxToRgba(bytes.subarray((n - 1) * RECORDER_FRAME_BYTES, n * RECORDER_FRAME_BYTES)),
      timestamp: Date.now(),
    };
    try {
      stream.sink(frame);
    } catch (e) {
      this.#o.log.warn("Screen capture (Cinnamon's recorder): the frame callback failed", e);
    }
  }

  /** The current launch's connection ended. */
  #closed(stream: Stream): void {
    if (stream.ended) return;
    if (stream.frames === 0) {
      // the launch's Eval reply, when still to come, decides (its error says more than the closed connection)
      if (stream.replied) this.#failed(stream, 'Cinnamon closed the connection before the first frame');
      else stream.closedEarly = true;
      return;
    }
    // the recorder stopped: a monitor change, a pipeline error, Cinnamon restarted
    this.#o.log.info("Screen capture (Cinnamon's recorder): the recording stopped; restarting it");
    this.#retry(stream);
  }

  /** (Re)starts the recorder in Cinnamon; the first frame, the first-frame timeout or the end of the connection decide. */
  async #launch(stream: Stream): Promise<void> {
    const launch = ++stream.launch;
    if (stream.timer !== null) this.#timers.clearTimeout(stream.timer);
    stream.timer = null;
    stream.frames = 0;
    stream.replied = false;
    stream.closedEarly = false;
    if (stream.conn) this.#drain(stream.conn);
    stream.conn = null;
    stream.evaluated = true;
    const reply = evalReply(await this.#eval(recorderStartCode(stream.socketPath, recorderFramerate(stream.intervalMs), launch)));
    if (stream.ended || stream.launch !== launch) return;
    stream.replied = true;
    const value = reply.ok ? (reply.value as { ok?: unknown; error?: unknown } | null | undefined) : null;
    const error = reply.ok ? (value?.ok === true ? null : String(value?.error ?? 'no answer')) : reply.error;
    if (stream.frames > 0) {
      // the recorder sends frames: it runs, whatever the reply says
      if (error !== null) this.#o.log.debug(`Cinnamon's recorder sends frames; its start reply failed: ${error}`);
      return;
    }
    if (error !== null || stream.closedEarly) {
      this.#failed(stream, error ?? 'Cinnamon closed the connection before the first frame');
      return;
    }
    if (stream.timer !== null) this.#timers.clearTimeout(stream.timer);
    const ms = this.#o.firstFrameMs ?? RECORDER_FIRST_FRAME_MS;
    stream.timer = this.#timers.setTimeout(() => {
      stream.timer = null;
      if (!stream.ended && stream.launch === launch && stream.frames === 0) this.#failed(stream, `no frame within ${ms} ms`);
    }, ms);
  }

  /** A launch gave no frame: the first start fails (the screenshot service takes over), a restart is retried. */
  #failed(stream: Stream, why: string): void {
    if (stream.timer !== null) this.#timers.clearTimeout(stream.timer);
    stream.timer = null;
    if (stream.conn) this.#drain(stream.conn);
    stream.conn = null;
    const started = stream.started;
    if (started) {
      stream.started = null;
      this.#o.log.warn(`Screen capture (Cinnamon's recorder) unavailable: ${why}`);
      started(false);
      return;
    }
    stream.failures++;
    if (stream.failures === 1) this.#o.log.warn(`Screen capture (Cinnamon's recorder): restarting failed (${why}); retrying`);
    else this.#o.log.debug(`Cinnamon's recorder: restart ${stream.failures} failed (${why})`);
    this.#retry(stream);
  }

  #retry(stream: Stream): void {
    if (stream.timer !== null) this.#timers.clearTimeout(stream.timer);
    const delay = Math.min(RECORDER_RETRY_MAX_MS, RECORDER_RETRY_MS * 2 ** stream.failures);
    stream.timer = this.#timers.setTimeout(() => {
      stream.timer = null;
      if (!stream.ended) void this.#launch(stream);
    }, delay);
  }

  #eval(code: string): Promise<CommandResult> {
    const call = this.#evals
      .then(() => this.#o.run('gdbus', cinnamonEvalArgs(code), { timeoutMs: RECORDER_EVAL_TIMEOUT_MS }))
      .catch((e: unknown): CommandResult => ({ ok: false, stdout: '', error: String(e) }));
    this.#evals = call;
    return call;
  }
}
