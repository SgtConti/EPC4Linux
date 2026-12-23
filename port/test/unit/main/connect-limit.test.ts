// src/preload/connect-limit.ts: a connection to the hub that does not open is given up, so that the client tries again.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { limitConnectTime } from '../../../src/preload/connect-limit.ts';

/** The browser's WebSocket as far as the limit uses it: close() while connecting ends in 'error' and 'close'. */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  readyState = 0;
  closes = 0;
  readonly args: unknown[];
  constructor(...args: unknown[]) {
    super();
    this.args = args;
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  close(): void {
    this.closes++;
    this.readyState = 3;
    this.dispatchEvent(new Event('error'));
    this.dispatchEvent(new Event('close'));
  }
}

const page = globalThis as unknown as { WebSocket: unknown; __electronLog?: unknown };
const native = page.WebSocket;
const warnings: string[] = [];

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] });
  page.WebSocket = FakeSocket;
  page.__electronLog = { warn: (m: string) => warnings.push(m) };
  warnings.length = 0;
  // as executeInMainWorld runs it: from its source, without the module around it
  (new Function(`return (${limitConnectTime.toString()})`)() as typeof limitConnectTime)(5000);
});

afterEach(() => {
  mock.timers.reset();
  page.WebSocket = native;
  delete page.__electronLog;
});

const connect = (url: string) => new (page.WebSocket as typeof FakeSocket)(url);

test('a connection that stays unanswered is closed at the limit, once, with a log line', () => {
  const s = connect('ws://127.0.0.1:10010/EvniaHub?k=secret');
  assert.ok(s instanceof FakeSocket);
  assert.equal(s.args[0], 'ws://127.0.0.1:10010/EvniaHub?k=secret');
  let closed = 0;
  s.addEventListener('close', () => closed++);
  mock.timers.tick(4999);
  assert.equal(s.closes, 0);
  mock.timers.tick(1);
  assert.deepEqual([s.closes, closed], [1, 1]);
  mock.timers.tick(60_000);
  assert.equal(s.closes, 1);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /secret/, 'the token stays out of the log');
});

test('an open connection and one that failed by itself are left alone', () => {
  const opened = connect('ws://127.0.0.1:10010/');
  opened.open();
  const failed = connect('ws://127.0.0.1:10010/');
  failed.close();
  mock.timers.tick(60_000);
  assert.deepEqual([opened.closes, opened.readyState, failed.closes], [0, 1, 1]);
  assert.deepEqual(warnings, []);
});
