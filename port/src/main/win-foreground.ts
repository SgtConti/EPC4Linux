// HostServices.getForegroundAppPath for the Windows build (13 §4.3; X11ForegroundTracker in foreground-app.ts is
// the Linux counterpart, with the same current()/currentApp()/release()/dispose() shape).
//
// The vendor's CheckTopApp took the foreground window's process every second (SO:3295-3345). Here the same
// question goes to user32 and kernel32 through koffi: GetForegroundWindow → GetWindowThreadProcessId →
// OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) → QueryFullProcessImageNameW. Each call takes microseconds, so
// current() answers synchronously on every backend tick; nothing runs between ticks, and release() only forgets the
// last answer (the backend releases while no theme is bound to an app, theme/app-binding.ts AppBindingWatcher).
// Bindings are executables there, as in the vendor app, so only `exe` is reported (no WM_CLASS, no app id).
//
// Windows of this app belong to its browser process (process.pid), and focusing them keeps the last foreign app
// (the vendor bug of 13 §4.3 fixed like on Linux). koffi is loaded on the first call, so that call answers null.

import type { ForegroundApp } from '../backend/theme/app-binding.ts';
import type { Logger } from '../backend/types.ts';

/** The Windows calls the tracker makes (the koffi binding below; tests pass a fake). */
export interface ForegroundWindowApi {
  /** The process id owning the foreground window, or null when no window has the focus. */
  foregroundProcessId(): number | null;
  /** The full image path of a process, or null when it cannot be opened (protected or gone). */
  processImagePath(pid: number): string | null;
}

export interface WindowsForegroundTrackerOptions {
  log: Logger;
  /** Our own executable and process: windows of this app never replace the tracked foreground app. */
  selfExe: string;
  selfPid?: number;
  /** The Windows binding; default: loaded with koffi on first use. */
  api?: ForegroundWindowApi | (() => Promise<ForegroundWindowApi>);
}

export class WindowsForegroundTracker {
  readonly #log: Logger;
  readonly #selfExe: string;
  readonly #selfPid: number;
  #api: ForegroundWindowApi | null = null;
  #loading: Promise<void> | null = null;
  readonly #load: () => Promise<ForegroundWindowApi>;
  #unavailable = false;
  #current: ForegroundApp | null = null;

  constructor(opts: WindowsForegroundTrackerOptions) {
    this.#log = opts.log;
    this.#selfExe = opts.selfExe;
    this.#selfPid = opts.selfPid ?? process.pid;
    const api = opts.api;
    if (api && typeof api === 'object') this.#api = api;
    this.#load = typeof api === 'function' ? api : loadForegroundWindowApi;
  }

  /** HostServices.getForegroundAppPath. */
  current(): string | null {
    return this.currentApp()?.exe ?? null;
  }

  /** The ForegroundAppHost extension: the foreground executable (Windows reports no WM_CLASS or app id). */
  currentApp(): ForegroundApp | null {
    const api = this.#api;
    if (!api) {
      this.#startLoading();
      return null;
    }
    let pid: number | null;
    try {
      pid = api.foregroundProcessId();
    } catch (e) {
      this.#fail(e);
      return null;
    }
    if (pid === null || pid === 0 || pid === this.#selfPid) return this.#current;
    let exe: string | null = null;
    try {
      exe = api.processImagePath(pid);
    } catch (e) {
      this.#log.debug(`foreground process ${pid}: ${(e as Error).message}`);
    }
    if (exe === null || sameFile(exe, this.#selfExe)) return this.#current;
    if (this.#current?.exe === exe) return this.#current;
    this.#log.debug('Foreground app', exe);
    this.#current = { exe, wmClass: null, appId: null };
    return this.#current;
  }

  /** The ForegroundAppHost.releaseForegroundApp extension: forget the last answer (nothing runs between calls). */
  release(): void {
    if (this.#current === null) return;
    this.#current = null;
    this.#log.debug('Foreground app tracking paused (no app-bound theme)');
  }

  dispose(): void {
    this.#unavailable = true;
    this.#api = null;
    this.release();
  }

  #startLoading(): void {
    if (this.#loading || this.#unavailable) return;
    this.#loading = this.#load().then(
      (api) => {
        if (!this.#unavailable) this.#api = api;
      },
      (e: unknown) => this.#fail(e),
    );
  }

  #fail(e: unknown): void {
    if (this.#unavailable) return;
    this.#unavailable = true;
    this.#api = null;
    this.#log.warn(`Foreground app tracking unavailable (${e instanceof Error ? e.message : String(e)}); app-bound themes are inert`);
  }
}

/** Windows paths name the same file ignoring case. */
function sameFile(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

// ───────────────────────────── koffi binding ─────────────────────────────

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** QueryFullProcessImageNameW's buffer: the long-path limit in UTF-16 units. */
const MAX_IMAGE_PATH = 32_768;

/** user32/kernel32 through koffi. Throws when koffi or the DLLs cannot be loaded. */
export async function loadForegroundWindowApi(): Promise<ForegroundWindowApi> {
  const koffi = (await import('koffi')).default;
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const getForegroundWindow = user32.func('intptr_t __stdcall GetForegroundWindow()');
  const getWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *lpdwProcessId)');
  const openProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)');
  const queryImageName = kernel32.func('int __stdcall QueryFullProcessImageNameW(intptr_t hProcess, uint32_t dwFlags, void *lpExeName, _Inout_ uint32_t *lpdwSize)');
  const closeHandle = kernel32.func('int __stdcall CloseHandle(intptr_t hObject)');
  const buffer = Buffer.alloc(MAX_IMAGE_PATH * 2);
  return {
    foregroundProcessId(): number | null {
      const hwnd = Number(getForegroundWindow());
      if (hwnd === 0) return null;
      const pid = [0];
      return getWindowThreadProcessId(hwnd, pid) === 0 ? null : pid[0];
    },
    processImagePath(pid: number): string | null {
      const handle = Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
      if (handle === 0) return null;
      try {
        const size = [MAX_IMAGE_PATH];
        if (!queryImageName(handle, 0, buffer, size)) return null;
        return buffer.toString('utf16le', 0, size[0] * 2);
      } finally {
        closeHandle(handle);
      }
    },
  };
}
