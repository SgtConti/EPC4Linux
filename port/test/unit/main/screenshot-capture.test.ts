// Cinnamon screenshot fallback of follow-video (src/main/screenshot-capture.ts): the gdbus call, the crop to the
// primary display, the BGRA → RGBA swap, and the poller's pacing, retries and stop.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createLogger, silentSink } from '../../../src/backend/core/log.ts';
import type { CaptureFrame } from '../../../src/backend/types.ts';
import type { CommandResult } from '../../../src/main/child-process.ts';
import {
  bgraToRgba,
  primaryCrop,
  SCREENSHOT_MIN_GAP_MS,
  SCREENSHOT_RETRY_MS,
  screenshotArgs,
  screenshotWritten,
  ScreenshotVideoSource,
} from '../../../src/main/screenshot-capture.ts';
import { ManualTimers } from '../ambiglow/helpers.ts';

const log = createLogger('test', silentSink);
const runtimeDir = mkdtempSync(join(tmpdir(), 'evnia-shot-test-'));
after(() => rmSync(runtimeDir, { recursive: true, force: true }));

const flush = () => new Promise<void>((r) => setImmediate(r));
const frame = (n: number): CaptureFrame => ({ width: 50, height: 40, data: new Uint8ClampedArray(8000).fill(n), timestamp: n });

test('screenshotArgs: Cinnamon Screenshot without cursor or flash, the file as a quoted GVariant string', () => {
  const args = screenshotArgs("/run/user/1000/evnia-capture-x/it's.png");
  assert.deepEqual(args.slice(0, 8), [
    'call',
    '--session',
    '--dest',
    'org.gnome.Shell.Screenshot',
    '--object-path',
    '/org/gnome/Shell/Screenshot',
    '--method',
    'org.gnome.Shell.Screenshot.Screenshot',
  ]);
  assert.deepEqual(args.slice(8), ['false', 'false', "'/run/user/1000/evnia-capture-x/it\\'s.png'"]);
});

test('screenshotWritten: only a (true, …) reply', () => {
  assert.equal(screenshotWritten({ ok: true, stdout: "(true, '/run/user/1000/a.png')\n" }), true);
  assert.equal(screenshotWritten({ ok: true, stdout: "(false, '')\n" }), false);
  assert.equal(screenshotWritten({ ok: false, stdout: '', error: 'ServiceUnknown' }), false);
});

test('primaryCrop: whole image for one display; the primary part of a two-display layout, in any scale', () => {
  const one = { x: 0, y: 0, width: 3440, height: 1440 };
  assert.equal(primaryCrop([one], one, { width: 3440, height: 1440 }), null);
  const left = { x: 0, y: 0, width: 1920, height: 1080 };
  const right = { x: 1920, y: 0, width: 3440, height: 1440 };
  assert.deepEqual(primaryCrop([left, right], right, { width: 5360, height: 1440 }), { x: 1920, y: 0, width: 3440, height: 1440 });
  // the layout in logical pixels (scale 2), the image in physical ones
  assert.deepEqual(primaryCrop([left, right], left, { width: 10720, height: 2880 }), { x: 0, y: 0, width: 3840, height: 2160 });
});

test('bgraToRgba swaps red and blue', () => {
  assert.deepEqual([...bgraToRgba(new Uint8Array([0, 0, 255, 255, 10, 20, 30, 40]))], [255, 0, 0, 255, 30, 20, 10, 40]);
});

/** A poller over a scripted gdbus: each shot answers with the next result (default: written). */
function makeSource(script: Array<CommandResult | 'hang'> = [], shotMs = 0) {
  const timers = new ManualTimers();
  const calls: string[][] = [];
  const hung: Array<(r: CommandResult) => void> = [];
  const run = (_cmd: string, args: readonly string[]) => {
    calls.push([...args]);
    timers.now += shotMs;
    const next = script.shift() ?? { ok: true, stdout: "(true, '')" };
    if (next === 'hang') return new Promise<CommandResult>((r) => hung.push(r));
    return Promise.resolve(next);
  };
  let decoded = 0;
  const source = new ScreenshotVideoSource({ log, run, decode: () => frame(++decoded), runtimeDir, timers, now: () => timers.now });
  return { source, timers, calls, hung };
}

test('ScreenshotVideoSource: the first shot decides the start, then shots follow at the interval', async () => {
  const { source, timers, calls } = makeSource();
  const frames: number[] = [];
  assert.equal(await source.start(7, 300, (f) => frames.push(f.timestamp)), true);
  assert.equal(source.running, 7);
  assert.deepEqual(frames, [1]);
  const dir = calls[0]!.at(-1)!.slice(1, -1).replace(/\/screen\.png$/, '');
  assert.ok(existsSync(dir), 'private shot directory exists while running');
  timers.advance(299);
  await flush();
  assert.equal(calls.length, 1);
  timers.advance(1);
  await flush();
  assert.deepEqual(frames, [1, 2]);
  source.stop();
  assert.equal(source.running, null);
  for (let i = 0; i < 100 && existsSync(dir); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(existsSync(dir), false, 'the directory is removed on stop');
  timers.advance(10_000);
  await flush();
  assert.equal(calls.length, 2, 'no shot after stop');
});

test('ScreenshotVideoSource: a fast interval waits the minimum gap after each shot', async () => {
  const { source, timers, calls } = makeSource([], 140); // a shot takes 140 ms, longer than the interval
  assert.equal(await source.start(1, 40, () => undefined), true);
  assert.equal(timers.pending, 1);
  timers.advance(SCREENSHOT_MIN_GAP_MS - 1);
  await flush();
  assert.equal(calls.length, 1);
  timers.advance(1);
  await flush();
  assert.equal(calls.length, 2);
  source.stop();
});

test('ScreenshotVideoSource: a failed first shot fails the start without a retry', async () => {
  const { source, timers, calls } = makeSource([{ ok: false, stdout: '', error: 'ServiceUnknown' }]);
  assert.equal(await source.start(1, 100, () => undefined), false);
  assert.equal(source.running, null);
  assert.equal(timers.pending, 0);
  timers.advance(60_000);
  await flush();
  assert.equal(calls.length, 1);
});

test('ScreenshotVideoSource: later failures back off and the stream resumes when Cinnamon answers again', async () => {
  const fail: CommandResult = { ok: false, stdout: '', error: 'ServiceUnknown' };
  const { source, timers, calls } = makeSource([{ ok: true, stdout: "(true, '')" }, fail, fail]);
  const frames: number[] = [];
  assert.equal(await source.start(1, 100, (f) => frames.push(f.timestamp)), true);
  timers.advance(100);
  await flush(); // shot 2 fails → retry after SCREENSHOT_RETRY_MS
  timers.advance(SCREENSHOT_RETRY_MS);
  await flush(); // shot 3 fails → retry after twice that
  timers.advance(SCREENSHOT_RETRY_MS * 2 - 1);
  await flush();
  assert.equal(calls.length, 3);
  timers.advance(1);
  await flush();
  assert.equal(calls.length, 4);
  assert.deepEqual(frames, [1, 2]);
  assert.equal(source.running, 1);
  source.stop();
});

test('ScreenshotVideoSource: a speed-up cuts a slow wait short', async () => {
  const { source, timers, calls } = makeSource();
  assert.equal(await source.start(1, 1000, () => undefined), true);
  timers.advance(100);
  source.setInterval(100);
  timers.advance(0);
  await flush();
  assert.equal(calls.length, 2);
  source.stop();
});

test('ScreenshotVideoSource: a stop during the first shot resolves false and delivers nothing', async () => {
  const { source, hung } = makeSource(['hang']);
  const frames: number[] = [];
  const started = source.start(1, 100, (f) => frames.push(f.timestamp));
  while (hung.length === 0) await flush(); // the shot starts once its (real) directory exists
  source.stop();
  hung[0]!({ ok: true, stdout: "(true, '')" });
  assert.equal(await started, false);
  assert.deepEqual(frames, []);
});
