// Cinnamon screen recorder source of follow-video (src/main/cinnamon-recorder.ts): the injected code and its quoting,
// the Eval reply, the BGRx → RGBA swap, and the source against a fake Cinnamon that connects to the real socket.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { createLogger, type LogSink, silentSink } from '../../../src/backend/core/log.ts';
import type { CaptureFrame } from '../../../src/backend/types.ts';
import type { CommandResult } from '../../../src/main/child-process.ts';
import {
  bgrxToRgba,
  cinnamonEvalArgs,
  CinnamonRecorderSource,
  evalReply,
  parseRecorderHeader,
  RECORDER_DRAIN_MS,
  RECORDER_FIRST_FRAME_MS,
  RECORDER_FRAME_BYTES,
  RECORDER_PIPELINE,
  RECORDER_RETRY_MS,
  RECORDER_START_JS,
  RECORDER_STOP_JS,
  recorderFramerate,
  recorderHeader,
  recorderStartCode,
  recorderTrailMs,
  SOCKET_PATH_MAX,
  socketBaseDir,
} from '../../../src/main/cinnamon-recorder.ts';
import { parseGVariant } from '../../../src/main/gvariant.ts';
import { ManualTimers } from '../ambiglow/helpers.ts';

const log = createLogger('test', silentSink);
const runtimeDir = mkdtempSync(join(tmpdir(), 'evnia-rec-test-'));
after(() => rmSync(runtimeDir, { recursive: true, force: true }));

/** Waits (in real time: the sockets are real) until `cond` holds. */
async function until(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 30));

/** One frame of a single colour as the pipeline writes it (BGRx, the x byte undefined). */
function bgrxFrame(r: number, g: number, b: number): Buffer {
  const f = Buffer.alloc(RECORDER_FRAME_BYTES);
  for (let i = 0; i < f.length; i += 4) {
    f[i] = b;
    f[i + 1] = g;
    f[i + 2] = r;
    f[i + 3] = 7;
  }
  return f;
}

const rgb = (f: CaptureFrame) => [f.data[0], f.data[1], f.data[2], f.data[3]];

/**
 * How the fake answers a start: ok; refused (Eval off); gdbus-error; not-started (the recorder failed before connecting);
 * closed-not-started (connected and sent the header, then the recorder failed: the connection closes before the
 * reply); frame-then-timeout (the recorder runs and sends a frame, but gdbus times out); split-header (the header in
 * two writes).
 */
type Answer = 'ok' | 'refused' | 'gdbus-error' | 'not-started' | 'closed-not-started' | 'frame-then-timeout' | 'split-header';

/** A connection to `path` as the injected code makes it: the header of `launch` first (in two writes when `split`). */
async function connectAs(path: string, header: string, split = false): Promise<Socket> {
  const conn = await new Promise<Socket>((resolve, reject) => {
    const c = connect(path, () => resolve(c));
    c.on('error', reject);
  });
  conn.on('error', () => undefined);
  if (split) {
    conn.write(header.slice(0, 5));
    await settle();
    conn.write(header.slice(5));
  } else conn.write(header);
  return conn;
}

/**
 * Cinnamon as the source sees it, org.Cinnamon.Eval through gdbus: a start stops the previous recorder (its connection
 * ends a little later), connects to the socket, sends the header and answers; a stop ends the last connection (unless
 * `keepOnStop`).
 */
class FakeCinnamon {
  readonly evals: Array<{ kind: 'start'; path: string; fps: number; header: string } | { kind: 'stop' }> = [];
  readonly conns: Socket[] = [];
  readonly answers: Answer[] = [];
  keepOnStop = false;

  readonly run = async (command: string, args: readonly string[]): Promise<CommandResult> => {
    assert.equal(command, 'gdbus');
    assert.deepEqual(args.slice(0, -1), cinnamonEvalArgs('').slice(0, -1));
    const code = parseGVariant(args.at(-1)!) as string;
    if (code === RECORDER_STOP_JS) {
      this.evals.push({ kind: 'stop' });
      const last = this.conns.at(-1);
      if (last && !this.keepOnStop) setTimeout(() => last.end(), 5);
      return { ok: true, stdout: `(true, '{"stopped":true}')\n` };
    }
    assert.ok(code.startsWith(RECORDER_START_JS), 'start or stop code only');
    const o = JSON.parse(code.slice(RECORDER_START_JS.length + 1, -1)) as { path: string; fps: number; pipeline: string; header: string };
    assert.equal(o.pipeline, RECORDER_PIPELINE);
    this.evals.push({ kind: 'start', path: o.path, fps: o.fps, header: o.header });
    const answer = this.answers.shift() ?? 'ok';
    if (answer === 'gdbus-error') return { ok: false, stdout: '', error: 'GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown' };
    if (answer === 'refused') return { ok: true, stdout: `(false, '{"message":"Eval is off"}')\n` };
    if (answer === 'not-started') return { ok: true, stdout: `(true, '{"ok":false,"error":"Error: the recorder did not start"}')\n` };
    const previous = this.conns.at(-1);
    if (previous) setTimeout(() => previous.end(), 5);
    let conn: Socket;
    try {
      conn = await connectAs(o.path, o.header, answer === 'split-header');
    } catch (e) {
      return { ok: true, stdout: `(false, '{"message":"Could not connect: ${String((e as Error).message).replace(/'/g, '')}"}')\n` };
    }
    this.conns.push(conn);
    if (answer === 'closed-not-started') {
      conn.end();
      await settle();
      return { ok: true, stdout: `(true, '{"ok":false,"error":"Error: the recorder did not start"}')\n` };
    }
    if (answer === 'frame-then-timeout') {
      conn.write(bgrxFrame(5, 5, 5));
      await settle();
      return { ok: false, stdout: '', error: 'timed out' };
    }
    return { ok: true, stdout: `(true, '{"ok":true,"width":3440,"height":1440,"fps":${o.fps}}')\n` };
  };

  get last(): Socket {
    return this.conns.at(-1)!;
  }

  get starts(): Array<{ path: string; fps: number; header: string }> {
    return this.evals.flatMap((e) => (e.kind === 'start' ? [e] : []));
  }
}

function makeSource(firstFrameMs?: number) {
  const cinnamon = new FakeCinnamon();
  const timers = new ManualTimers();
  const logged: string[] = [];
  const sink: LogSink = (level, _scope, args) => logged.push(`${level} ${args.map(String).join(' ')}`);
  const source = new CinnamonRecorderSource({ log: createLogger('test', sink, 'debug'), run: cinnamon.run, runtimeDir, timers, firstFrameMs });
  return { source, timers, cinnamon, logged };
}

test('recorderFramerate: the recorder keeps 3/4 of 1/framerate between frames, so 750 / interval', () => {
  assert.deepEqual([33, 40, 100, 300, 1000, 10_000].map(recorderFramerate), [23, 19, 8, 3, 1, 1]);
  assert.equal(recorderFramerate(5), 23, 'clamped to the fastest interval');
  // the repaint after the last paint comes after the recorder's least spacing, for every interval
  for (let ms = 33; ms <= 1500; ms++) {
    const fps = recorderFramerate(ms);
    assert.ok(recorderTrailMs(fps) > 750 / fps, `${ms} ms`);
  }
  assert.deepEqual([19, 8, 1].map(recorderTrailMs), [45, 99, 755]);
});

test('the injected code compiles, takes its arguments as JSON and survives the GVariant quoting', () => {
  const path = `/run/user/1000/evnia-recorder-x/it's "a"\n.sock`;
  const code = recorderStartCode(path, 19, 3);
  // compiled, not run: imports, global and the Cinnamon modules exist in Cinnamon only
  assert.doesNotThrow(() => new Function(`return ${code};`));
  assert.doesNotThrow(() => new Function(`return ${RECORDER_STOP_JS};`));
  assert.ok(code.startsWith(RECORDER_START_JS));
  assert.deepEqual(JSON.parse(code.slice(RECORDER_START_JS.length + 1, -1)), { path, fps: 19, trail: 45, pipeline: RECORDER_PIPELINE, header: 'EVNIAREC00000003' });
  const arg = cinnamonEvalArgs(code).at(-1)!;
  assert.ok(!arg.includes('\n'), 'one line for gdbus');
  assert.equal(parseGVariant(arg), code);
  assert.deepEqual(cinnamonEvalArgs('x').slice(0, -1), ['call', '--session', '--dest', 'org.Cinnamon', '--object-path', '/org/Cinnamon', '--method', 'org.Cinnamon.Eval']);
  assert.equal(
    RECORDER_PIPELINE,
    'queue leaky=downstream max-size-buffers=1 max-size-bytes=0 max-size-time=0 ! videoscale method=bilinear2 add-borders=false ' +
      '! video/x-raw,format=BGRx,width=50,height=40 ! fdsink fd=%FD% sync=false async=false',
  );
  assert.equal(RECORDER_FRAME_BYTES, 8000);
});

test('socketBaseDir: the runtime directory unless the socket path would not fit a sockaddr_un', () => {
  assert.equal(socketBaseDir('/run/user/1000', '/tmp'), '/run/user/1000');
  const fits = `/r/${'x'.repeat(SOCKET_PATH_MAX - '/r//evnia-recorder-XXXXXX/frames.sock'.length)}`;
  assert.equal(socketBaseDir(fits, '/tmp'), fits);
  assert.equal(socketBaseDir(`${fits}y`, '/tmp'), '/tmp');
});

test('the launch header: magic and 8 digits, nothing else', () => {
  assert.equal(recorderHeader(12), 'EVNIAREC00000012');
  assert.equal(parseRecorderHeader(Buffer.from(recorderHeader(12))), 12);
  assert.equal(parseRecorderHeader(Buffer.from('EVNIAREC0000001x')), null);
  assert.equal(parseRecorderHeader(Buffer.from('XVNIAREC00000012')), null);
  assert.equal(parseRecorderHeader(Buffer.from('EVNIAREC000012')), null);
});

test('evalReply: the JSON the code returned, or why there is none', () => {
  assert.deepEqual(evalReply({ ok: true, stdout: `(true, '{"ok":true,"fps":8}')\n` }), { ok: true, value: { ok: true, fps: 8 } });
  assert.deepEqual(evalReply({ ok: true, stdout: "(true, '')\n" }), { ok: true, value: undefined });
  const threw = evalReply({ ok: true, stdout: `(false, '{"message":"ReferenceError: Main is not defined"}')\n` });
  assert.match(threw.ok ? '' : threw.error, /failed in Cinnamon: .*Main is not defined/);
  assert.deepEqual(evalReply({ ok: false, stdout: '', error: 'ENOENT' }), { ok: false, error: 'ENOENT' });
  assert.equal(evalReply({ ok: true, stdout: 'Error: no reply' }).ok, false);
  assert.equal(evalReply({ ok: true, stdout: "(true, 'not json')" }).ok, false);
  assert.equal(evalReply({ ok: true, stdout: '(uint32 5,)' }).ok, false);
});

test('bgrxToRgba swaps red and blue and makes the pixels opaque', () => {
  assert.deepEqual([...bgrxToRgba(new Uint8Array([0, 0, 255, 0, 10, 20, 30, 99]))], [255, 0, 0, 255, 30, 20, 10, 255]);
});

test('CinnamonRecorderSource: a recorder on a private socket; its frames come as RGBA, whole frames only', async () => {
  const { source, cinnamon } = makeSource();
  const frames: CaptureFrame[] = [];
  const started = source.start(7, 100, (f) => frames.push(f));
  await until(() => cinnamon.conns.length === 1, 'the connection');
  const { path, fps } = cinnamon.starts[0]!;
  assert.equal(fps, 8);
  assert.equal(dirname(dirname(path)), runtimeDir);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700, 'private directory');
  cinnamon.last.write(bgrxFrame(200, 100, 50));
  assert.equal(await started, true);
  assert.equal(source.running, 7);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.width, 50);
  assert.equal(frames[0]!.height, 40);
  assert.equal(frames[0]!.data.length, 8000);
  assert.deepEqual(rgb(frames[0]!), [200, 100, 50, 255]);

  // a frame in two pieces, then two frames at once (only the newer one is needed)
  const split = bgrxFrame(1, 2, 3);
  cinnamon.last.write(split.subarray(0, 3000));
  await settle();
  assert.equal(frames.length, 1, 'no partial frame');
  cinnamon.last.write(split.subarray(3000));
  await until(() => frames.length === 2, 'the split frame');
  assert.deepEqual(rgb(frames[1]!), [1, 2, 3, 255]);
  cinnamon.last.write(Buffer.concat([bgrxFrame(9, 9, 9), bgrxFrame(10, 20, 30)]));
  await until(() => rgb(frames.at(-1)!)[0] === 10, 'the newest frame');
  assert.ok(frames.every((f) => f.data.every((v, i) => v === f.data[i % 4])), 'every frame aligned');

  source.stop();
  assert.equal(source.running, null);
  await until(() => cinnamon.evals.at(-1)?.kind === 'stop', 'the stop Eval');
  await until(() => !existsSync(dirname(path)), 'the directory removed');
  await until(() => cinnamon.last.closed, 'the connection closed');
  assert.equal(cinnamon.starts.length, 1);
});

test('CinnamonRecorderSource: a refused Eval, a recorder that does not start or no frame fail the start', async () => {
  for (const answer of ['refused', 'gdbus-error', 'not-started'] as const) {
    const { source, cinnamon, timers } = makeSource();
    cinnamon.answers.push(answer);
    assert.equal(await source.start(1, 100, () => assert.fail('no frame')), false, answer);
    assert.equal(source.running, null);
    assert.equal(timers.pending, 0, `${answer}: no timer left`);
    await until(() => !existsSync(dirname(cinnamon.starts[0]!.path)), 'the directory removed');
  }

  // started, but silent: the first-frame timeout
  const { source, cinnamon, timers } = makeSource();
  const started = source.start(1, 100, () => assert.fail('no frame'));
  await until(() => cinnamon.conns.length === 1 && timers.pending === 1, 'the first-frame timeout');
  timers.advance(RECORDER_FIRST_FRAME_MS - 1);
  await settle();
  assert.equal(source.running, 1, 'still waiting');
  timers.advance(1);
  assert.equal(await started, false);
  await until(() => cinnamon.evals.at(-1)?.kind === 'stop', 'the recorder stopped in Cinnamon');
  await until(() => cinnamon.last.closed, 'the connection closed');
});

test('CinnamonRecorderSource: a recording that stops is restarted, with a backoff while restarts fail', async () => {
  const { source, cinnamon, timers } = makeSource();
  const frames: CaptureFrame[] = [];
  const started = source.start(3, 40, (f) => frames.push(f));
  await until(() => cinnamon.conns.length === 1, 'the connection');
  cinnamon.last.write(bgrxFrame(1, 1, 1));
  assert.equal(await started, true);
  assert.equal(cinnamon.starts[0]!.fps, 19);

  // Cinnamon ends the recording (a monitor change): restarted after RECORDER_RETRY_MS
  cinnamon.answers.push('gdbus-error', 'refused');
  cinnamon.last.end();
  await until(() => timers.pending === 1, 'the restart delay');
  timers.advance(RECORDER_RETRY_MS - 1);
  await settle();
  assert.equal(cinnamon.starts.length, 1);
  timers.advance(1);
  await until(() => cinnamon.starts.length === 2 && timers.pending === 1, 'restart 1 failed, the next one scheduled');
  timers.advance(RECORDER_RETRY_MS * 2 - 1);
  await settle();
  assert.equal(cinnamon.starts.length, 2, 'backed off');
  timers.advance(1);
  await until(() => cinnamon.starts.length === 3 && timers.pending === 1, 'restart 2 failed');
  timers.advance(RECORDER_RETRY_MS * 4);
  await until(() => cinnamon.conns.length === 2, 'restart 3 connected');
  cinnamon.last.write(bgrxFrame(4, 5, 6));
  await until(() => frames.length === 2, 'frames again');
  assert.deepEqual(rgb(frames[1]!), [4, 5, 6, 255]);
  assert.equal(source.running, 3);

  // a restart that fails right away is retried at the first delay again: the frames reset the backoff
  cinnamon.answers.push('gdbus-error');
  cinnamon.last.end();
  await until(() => timers.pending === 1, 'the restart delay');
  timers.advance(RECORDER_RETRY_MS);
  await until(() => cinnamon.starts.length === 5 && timers.pending === 1, 'the failed restart');
  timers.advance(RECORDER_RETRY_MS * 2);
  await until(() => cinnamon.starts.length === 6, 'retried after twice the first delay');
  source.stop();
  await until(() => cinnamon.last.closed, 'the connection closed');
});

test('CinnamonRecorderSource: a new framerate restarts the recorder; the old connection is drained', async () => {
  const { source, cinnamon } = makeSource();
  const frames: CaptureFrame[] = [];
  const started = source.start(1, 100, (f) => frames.push(f));
  await until(() => cinnamon.conns.length === 1, 'the connection');
  cinnamon.last.write(bgrxFrame(1, 1, 1));
  assert.equal(await started, true);
  const old = cinnamon.last;

  source.setInterval(99); // framerate 8 as well
  await settle();
  assert.equal(cinnamon.starts.length, 1, 'same framerate, same recorder');

  source.setInterval(40);
  await until(() => cinnamon.conns.length === 2, 'the new recorder');
  assert.equal(cinnamon.starts[1]!.fps, 19);
  assert.equal(cinnamon.starts[1]!.path, cinnamon.starts[0]!.path, 'the same socket');
  if (!old.writableEnded) old.write(bgrxFrame(66, 66, 66)); // the old recorder's last frame
  cinnamon.last.write(bgrxFrame(2, 2, 2));
  await until(() => frames.length === 2, 'a frame of the new recorder');
  await settle();
  assert.deepEqual(
    frames.map((f) => f.data[0]),
    [1, 2],
    "the old recorder's frames are dropped",
  );
  await until(() => old.closed, 'the old connection ended');

  // a connection that names an earlier launch is never read as frames
  const stray = await connectAs(cinnamon.starts[1]!.path, cinnamon.starts[0]!.header);
  stray.write(bgrxFrame(77, 77, 77));
  cinnamon.last.write(bgrxFrame(3, 3, 3));
  await until(() => frames.length === 3, 'a frame of the current recorder');
  await settle();
  assert.deepEqual(
    frames.map((f) => f.data[0]),
    [1, 2, 3],
  );
  source.stop();
  await until(() => cinnamon.last.closed, 'the connection closed');
  stray.destroy();
});

test('CinnamonRecorderSource: a stop during the start, and a connection Cinnamon never closes', async () => {
  const { source, cinnamon, timers } = makeSource();
  const started = source.start(1, 100, () => assert.fail('no frame after the stop'));
  await until(() => cinnamon.starts.length === 1, 'the start Eval');
  source.stop();
  assert.equal(await started, false);
  await until(() => cinnamon.evals.at(-1)?.kind === 'stop', 'the stop Eval, after the start');
  assert.deepEqual(
    cinnamon.evals.map((e) => e.kind),
    ['start', 'stop'],
  );

  // Cinnamon keeps the connection: it is destroyed after RECORDER_DRAIN_MS
  cinnamon.keepOnStop = true;
  const second = source.start(2, 100, () => undefined);
  await until(() => cinnamon.conns.length === 2, 'the connection');
  cinnamon.last.write(bgrxFrame(1, 1, 1));
  assert.equal(await second, true);
  source.stop();
  await until(() => cinnamon.evals.at(-1)?.kind === 'stop', 'the stop Eval');
  await settle();
  assert.equal(cinnamon.last.closed, false, 'drained until Cinnamon closes it');
  timers.advance(RECORDER_DRAIN_MS);
  await until(() => cinnamon.last.closed, 'destroyed after the drain time');
});

test('CinnamonRecorderSource: frames win over a failed Eval reply; one failure counts once; the reply names it', async () => {
  // gdbus times out after the recorder started and sent a frame: the recorder keeps running
  {
    const { source, cinnamon, timers } = makeSource();
    cinnamon.answers.push('frame-then-timeout');
    const frames: CaptureFrame[] = [];
    assert.equal(await source.start(1, 100, (f) => frames.push(f)), true);
    await settle();
    assert.equal(timers.pending, 0, 'no restart, no first-frame timeout');
    cinnamon.last.write(bgrxFrame(6, 6, 6));
    await until(() => frames.length === 2, 'more frames');
    assert.equal(cinnamon.starts.length, 1);
    source.stop();
    await until(() => cinnamon.last.closed, 'the connection closed');
  }
  // the first start: connection closed before the reply, which says why
  {
    const { source, cinnamon, logged } = makeSource();
    cinnamon.answers.push('closed-not-started');
    assert.equal(await source.start(1, 100, () => assert.fail('no frame')), false);
    assert.ok(logged.some((l) => l.startsWith('warn') && l.includes('the recorder did not start')), logged.join('\n'));
  }
  // a restart that fails that way is one failure: the next try comes after twice the first delay, not four times
  {
    const { source, cinnamon, timers } = makeSource();
    const started = source.start(1, 100, () => undefined);
    await until(() => cinnamon.conns.length === 1, 'the connection');
    cinnamon.last.write(bgrxFrame(1, 1, 1));
    assert.equal(await started, true);
    cinnamon.answers.push('closed-not-started');
    cinnamon.last.end();
    await until(() => timers.pending === 1, 'the restart delay');
    timers.advance(RECORDER_RETRY_MS);
    await until(() => cinnamon.starts.length === 2 && timers.pending === 1, 'the failed restart');
    timers.advance(RECORDER_RETRY_MS * 2);
    await until(() => cinnamon.starts.length === 3, 'retried after twice the first delay');
    source.stop();
    await until(() => cinnamon.last.closed, 'the connection closed');
  }
});

test('CinnamonRecorderSource: a speed change before the socket listens, a split header, no frame after a stop', async () => {
  const { source, cinnamon } = makeSource();
  cinnamon.answers.push('split-header');
  cinnamon.keepOnStop = true;
  const frames: CaptureFrame[] = [];
  const started = source.start(1, 100, (f) => frames.push(f));
  source.setInterval(40); // the socket does not listen yet: the start's launch takes it
  await until(() => cinnamon.conns.length === 1, 'the connection');
  assert.deepEqual(
    cinnamon.starts.map((e) => e.fps),
    [19],
    'one launch, at the new framerate, never one with an empty path',
  );
  cinnamon.last.write(bgrxFrame(8, 8, 8));
  assert.equal(await started, true);
  source.stop();
  await until(() => cinnamon.evals.at(-1)?.kind === 'stop', 'the stop Eval');
  cinnamon.last.write(bgrxFrame(9, 9, 9)); // the recorder's last frame, after the stop
  await settle();
  assert.deepEqual(
    frames.map((f) => f.data[0]),
    [8],
  );
  cinnamon.last.destroy();
});

/**
 * The injected code run in Node against stand-ins of what it uses in Cinnamon: GLib's timeouts on a manual clock, Gio's
 * socket client, Cinnamon.Recorder, the stage and the layout manager.
 */
function fakeCinnamonRuntime() {
  const calls: string[] = [];
  let now = 0;
  let nextId = 1;
  const timeouts = new Map<number, { at: number; fn: () => boolean }>();
  const GLib = {
    PRIORITY_DEFAULT: 0,
    PRIORITY_DEFAULT_IDLE: 200,
    SOURCE_REMOVE: false,
    timeout_add: (_prio: number, ms: number, fn: () => boolean) => {
      const id = nextId++;
      timeouts.set(id, { at: now + ms, fn });
      return id;
    },
    idle_add: (_prio: number, fn: () => boolean) => GLib.timeout_add(_prio, 0, fn),
    source_remove: (id: number) => {
      assert.ok(timeouts.delete(id), `source_remove of an unknown source ${id}`);
      return true;
    },
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timeouts].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at;
      timeouts.delete(due[0]);
      due[1].fn();
    }
    now = end;
  };
  const signals = <T extends string>(owner: string) => {
    const handlers = new Map<number, { name: T; fn: () => void }>();
    return {
      connect: (name: T, fn: () => void) => {
        const id = nextId++;
        handlers.set(id, { name, fn });
        calls.push(`${owner}.connect ${name}`);
        return id;
      },
      disconnect: (id: number) => {
        assert.ok(handlers.delete(id), `${owner}.disconnect of an unknown handler`);
        calls.push(`${owner}.disconnect`);
      },
      emit: (name: T) => [...handlers.values()].filter((h) => h.name === name).forEach((h) => h.fn()),
      get count() {
        return handlers.size;
      },
    };
  };
  const stage = { ...signals<'after-paint'>('stage'), queue_redraw: () => calls.push('queue_redraw') };
  const layoutManager = { ...signals<'monitors-changed'>('layout'), primaryMonitor: { x: 1920, y: 0, width: 3440, height: 1440 } as object | null };
  const state = { recording: false, connectError: null as Error | null, recordResult: [true, null] as unknown };
  class Recorder {
    constructor(props: object) {
      calls.push(`Recorder ${Object.keys(props).join(',')}`);
    }
    set_draw_cursor = (v: boolean) => calls.push(`draw_cursor ${v}`);
    set_framerate = (v: number) => calls.push(`framerate ${v}`);
    set_area = (...a: number[]) => calls.push(`area ${a.join(',')}`);
    set_pipeline = (p: string) => calls.push(`pipeline ${p}`);
    record = () => {
      calls.push('record');
      state.recording = (state.recordResult as unknown[])[0] === true;
      return state.recordResult;
    };
    is_recording = () => state.recording;
    close = () => {
      calls.push('rec.close');
      state.recording = false;
    };
  }
  const Gio = {
    UnixSocketAddress: { new: (path: string) => ({ path }) },
    SocketClient: class {
      connect(address: { path: string }) {
        if (state.connectError) throw state.connectError;
        calls.push(`connect ${address.path}`);
        return {
          get_output_stream: () => ({ write_all: (bytes: Uint8Array) => calls.push(`write ${Buffer.from(bytes).toString('latin1')}`) }),
          get_socket: () => ({ get_fd: () => 42, shutdown: (r: boolean, w: boolean) => calls.push(`shutdown ${r},${w}`) }),
          close: () => calls.push('conn.close'),
        };
      }
    },
  };
  const imports = { gi: { Gio, GLib, Cinnamon: { Recorder } }, ui: { main: { layoutManager } } };
  const global = { stage, display: {} };
  const evaluate = (code: string): unknown => new Function('imports', 'global', `return ${code};`)(imports, global);
  const take = () => calls.splice(0);
  return { evaluate, advance, take, stage, layoutManager, state, pendingTimeouts: () => timeouts.size };
}

const KEY = '__evniaFollowVideo';

test('the injected code in Cinnamon: start, the repaint after the last paint, stop with the delayed close', () => {
  const rt = fakeCinnamonRuntime();
  try {
    assert.deepEqual(rt.evaluate(recorderStartCode('/run/user/1000/evnia-recorder-a/frames.sock', 8, 1)), { ok: true, width: 3440, height: 1440, fps: 8 });
    assert.deepEqual(rt.take(), [
      'connect /run/user/1000/evnia-recorder-a/frames.sock',
      'write EVNIAREC00000001',
      'Recorder stage,display',
      'draw_cursor false',
      'framerate 8',
      'area 1920,0,3440,1440',
      `pipeline ${RECORDER_PIPELINE.replace('%FD%', '42')}`,
      'record',
      'stage.connect after-paint',
      'layout.connect monitors-changed',
    ]);
    rt.advance(250);
    assert.deepEqual(rt.take(), ['queue_redraw'], 'a paint soon after the start');

    // paints: one repaint 99 ms (recorderTrailMs(8)) after the last of them, not after each
    rt.stage.emit('after-paint');
    rt.advance(50);
    rt.stage.emit('after-paint');
    rt.advance(98);
    assert.deepEqual(rt.take(), []);
    rt.advance(1);
    assert.deepEqual(rt.take(), ['queue_redraw']);
    rt.stage.emit('after-paint'); // that repaint: no further one
    rt.advance(5000);
    assert.deepEqual(rt.take(), [], 'a still screen stays still');

    // stop: the recorder closes now, the socket is shut down after 1 s and closed after 10 s
    assert.deepEqual(rt.evaluate(RECORDER_STOP_JS), { stopped: true });
    assert.deepEqual(rt.take(), ['stage.disconnect', 'layout.disconnect', 'rec.close']);
    assert.equal(KEY in globalThis, false);
    rt.advance(1000);
    assert.deepEqual(rt.take(), ['shutdown true,true']);
    rt.advance(8999);
    assert.deepEqual(rt.take(), []);
    rt.advance(1);
    assert.deepEqual(rt.take(), ['conn.close']);
    assert.equal(rt.pendingTimeouts(), 0);
    assert.equal(rt.stage.count + rt.layoutManager.count, 0, 'no handler left');
    assert.deepEqual(rt.evaluate(RECORDER_STOP_JS), { stopped: false });
  } finally {
    delete (globalThis as Record<string, unknown>)[KEY];
  }
});

test('the injected code in Cinnamon: the watchdog, a monitor change, a second start, failures', () => {
  const rt = fakeCinnamonRuntime();
  try {
    // the recorder stopped itself (its write failed): the watchdog releases the socket at once
    rt.evaluate(recorderStartCode('/p', 19, 1));
    rt.take();
    rt.advance(1000);
    assert.deepEqual(rt.take(), ['queue_redraw'], 'still recording: nothing');
    rt.state.recording = false;
    rt.advance(1000);
    assert.deepEqual(rt.take(), ['stage.disconnect', 'layout.disconnect', 'conn.close']);
    assert.equal(rt.pendingTimeouts(), 0);

    // a monitor change stops it like a stop, from an idle callback, not inside the signal
    rt.evaluate(recorderStartCode('/p', 19, 2));
    rt.take();
    rt.layoutManager.emit('monitors-changed');
    rt.layoutManager.emit('monitors-changed');
    assert.deepEqual(rt.take(), []);
    rt.advance(0);
    assert.deepEqual(rt.take(), ['stage.disconnect', 'layout.disconnect', 'rec.close']);
    rt.advance(10_000);
    assert.deepEqual(rt.take(), ['shutdown true,true', 'conn.close']);
    assert.equal(rt.pendingTimeouts(), 0);

    // a start stops what an earlier one left
    rt.evaluate(recorderStartCode('/p', 19, 3));
    rt.take();
    rt.evaluate(recorderStartCode('/p', 8, 4));
    assert.deepEqual(rt.take().slice(0, 4), ['stage.disconnect', 'layout.disconnect', 'rec.close', 'connect /p']);
    rt.evaluate(RECORDER_STOP_JS);
    rt.advance(10_000);
    rt.take();

    // failures answer { ok: false } and release what was made
    rt.state.recordResult = [false, null];
    assert.deepEqual(rt.evaluate(recorderStartCode('/p', 8, 5)), { ok: false, error: 'Error: the recorder did not start' });
    assert.deepEqual(rt.take().slice(-2), ['record', 'conn.close']);
    rt.state.connectError = new Error('Could not connect: No such file or directory');
    assert.deepEqual(rt.evaluate(recorderStartCode('/p', 8, 6)), { ok: false, error: 'Error: Could not connect: No such file or directory' });
    rt.layoutManager.primaryMonitor = null;
    assert.deepEqual(rt.evaluate(recorderStartCode('/p', 8, 7)), { ok: false, error: 'no primary monitor' });
    assert.equal(rt.pendingTimeouts(), 0);
    assert.equal(KEY in globalThis, false);
  } finally {
    delete (globalThis as Record<string, unknown>)[KEY];
  }
});
