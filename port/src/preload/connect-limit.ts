// A time limit for opening the page's WebSocket, the SignalR connection to the hub on 127.0.0.1.
//
// A firewall that judges each connection by its program (Portmaster and OpenSnitch on Linux) can drop one connection
// for good, also on loopback. Chromium then waits until the kernel gives up on it, 2 min 16 s in the case seen
// (2026-12-22, first start of linux.11), and the window shows its loading screen for that long, although the next
// connection gets through. The vendor's client tries again 2 s after a failed start (class Jc, connect), so an attempt
// that does not open in time is closed here, which it sees as failed.

/** Long enough for a main process that is busy at start; the hub normally answers within 30 ms. */
export const HUB_CONNECT_LIMIT_MS = 5000;

/**
 * Replaces the page's WebSocket by one that closes itself when it is still connecting after `ms`. Runs in the page
 * (contextBridge.executeInMainWorld sends the function's source): nothing outside its body may be used.
 */
export function limitConnectTime(ms: number): void {
  const Native = globalThis.WebSocket;
  globalThis.WebSocket = class WebSocket extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const timer = setTimeout(() => {
        if (this.readyState !== Native.CONNECTING) return;
        const log = (globalThis as { __electronLog?: { warn?: (...args: unknown[]) => void } }).__electronLog;
        log?.warn?.(`the connection to the backend did not open within ${ms} ms (a firewall?); trying a new one`);
        this.close();
      }, ms);
      const done = () => clearTimeout(timer);
      this.addEventListener('open', done);
      this.addEventListener('close', done);
    }
  };
}
