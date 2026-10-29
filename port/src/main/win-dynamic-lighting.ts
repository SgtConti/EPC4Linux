// Windows Dynamic Lighting for the Ambiglow page (09 §12; the vendor's DynamicLightingUtil.cs:9-26).
//
// Windows 11 can drive HID LampArray devices itself, and the ENE controller's HID interface (mi_01) is very likely one
// (09 §12), so with "Dynamic Lighting" on, Windows and this app would both set the LEDs. The vendor's page polls
// Effect_CheckDynamicLightingEnabled every 2 s and shows "To configure Ambiglow, disable Dynamic Lighting in Windows
// Settings." while it answers 1; Effect_OpenDynamicLightingSetting opens that settings page. The answer is the
// vendor's: HKCU\Software\Microsoft\Lighting\AmbientLightingEnabled as 1/0, or -1 when the value does not exist (the
// page then stops polling for good, so the first answer must already be the real one: the host function is async and
// waits for the koffi binding, loaded on first use). RegGetValueW itself takes microseconds.

import type { Logger } from '../backend/types.ts';

/** The vendor's answer when the registry value is absent (or cannot be read). */
export const DYNAMIC_LIGHTING_ABSENT = -1;
export const DYNAMIC_LIGHTING_SETTINGS_URI = 'ms-settings:personalization-lighting';

/** Reads the DWORD, null when it does not exist (the koffi binding below; tests pass a fake). */
export type DynamicLightingReader = () => number | null;

/** Effect_CheckDynamicLightingEnabled's Tag from the registry value: 1 when on, 0 when off, -1 when absent. */
export function dynamicLightingState(read: DynamicLightingReader, log?: Logger): number {
  let value: number | null;
  try {
    value = read();
  } catch (e) {
    log?.debug(`AmbientLightingEnabled unreadable: ${(e as Error).message}`);
    return DYNAMIC_LIGHTING_ABSENT;
  }
  if (value === null) return DYNAMIC_LIGHTING_ABSENT;
  return value === 0 ? 0 : 1;
}

/** HKEY_CURRENT_USER as a sign-extended handle value ((HKEY)(ULONG_PTR)(LONG)0x80000001). */
const HKEY_CURRENT_USER = -0x7fffffff;
const RRF_RT_REG_DWORD = 0x10;
const ERROR_SUCCESS = 0;

/** RegGetValueW(HKCU, Software\Microsoft\Lighting, AmbientLightingEnabled) through koffi. */
export async function loadDynamicLightingReader(): Promise<DynamicLightingReader> {
  const koffi = (await import('koffi')).default;
  const advapi32 = koffi.load('advapi32.dll');
  const regGetValue = advapi32.func(
    'int32_t __stdcall RegGetValueW(intptr_t hkey, const char16_t *lpSubKey, const char16_t *lpValue, uint32_t dwFlags, void *pdwType, _Out_ uint32_t *pvData, _Inout_ uint32_t *pcbData)',
  );
  return () => {
    const data = [0];
    const size = [4];
    const status = Number(regGetValue(HKEY_CURRENT_USER, 'Software\\Microsoft\\Lighting', 'AmbientLightingEnabled', RRF_RT_REG_DWORD, null, data, size));
    return status === ERROR_SUCCESS ? data[0] : null;
  };
}

/** HostServices.getDynamicLightingEnabled of the Windows build: the reader is loaded once, by the first call. */
export class DynamicLightingProbe {
  readonly #log: Logger;
  readonly #load: () => Promise<DynamicLightingReader>;
  #reader: Promise<DynamicLightingReader | null> | null = null;

  constructor(log: Logger, load: () => Promise<DynamicLightingReader> = loadDynamicLightingReader) {
    this.#log = log;
    this.#load = load;
  }

  async enabled(): Promise<number> {
    this.#reader ??= this.#load().catch((e: unknown) => {
      this.#log.warn(`Dynamic Lighting state unavailable (${e instanceof Error ? e.message : String(e)})`);
      return null;
    });
    const read = await this.#reader;
    return read ? dynamicLightingState(read, this.#log) : DYNAMIC_LIGHTING_ABSENT;
  }
}
