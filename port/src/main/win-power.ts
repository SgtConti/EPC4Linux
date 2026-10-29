// Windows build: does anything keep the display on? (desktop-idle.ts DesktopIdleOptions.displayRequired)
//
// CallNtPowerInformation(SystemExecutionState) gives the system's combined execution state, readable without
// administrator rights (unlike the per-application list of powercfg /requests). ES_DISPLAY_REQUIRED is set while any
// thread or power request requires the display: a video player playing, a presentation, or Chromium's own wake lock
// during a desktop capture, which is why desktop-idle.ts only asks after it closed the capture.

import type { Logger } from '../backend/types.ts';

/** POWER_INFORMATION_LEVEL SystemExecutionState. */
const SYSTEM_EXECUTION_STATE = 16;
export const ES_DISPLAY_REQUIRED = 0x2;

/** The execution state flags (the koffi binding below; tests pass a fake). */
export type ExecutionStateReader = () => number;

export async function loadExecutionStateReader(): Promise<ExecutionStateReader> {
  const koffi = (await import('koffi')).default;
  const powrprof = koffi.load('powrprof.dll');
  const callNtPowerInformation = powrprof.func(
    'int32_t __stdcall CallNtPowerInformation(int32_t InformationLevel, void *InputBuffer, uint32_t InputBufferLength, _Out_ uint32_t *OutputBuffer, uint32_t OutputBufferLength)',
  );
  return () => {
    const state = [0];
    const status = Number(callNtPowerInformation(SYSTEM_EXECUTION_STATE, null, 0, state, 4));
    if (status !== 0) throw new Error(`CallNtPowerInformation(SystemExecutionState) failed: NTSTATUS 0x${(status >>> 0).toString(16)}`);
    return state[0];
  };
}

/** DesktopIdleOptions.displayRequired: false when the state cannot be read (then nothing else is assumed to need the display). */
export function displayRequiredProbe(log: Logger, load: () => Promise<ExecutionStateReader> = loadExecutionStateReader): () => Promise<boolean> {
  let reader: Promise<ExecutionStateReader | null> | null = null;
  return async () => {
    reader ??= load().catch((e: unknown) => {
      log.warn(`System execution state unavailable (${e instanceof Error ? e.message : String(e)}); other applications' display requests are not seen`);
      return null;
    });
    const read = await reader;
    if (!read) return false;
    try {
      return (read() & ES_DISPLAY_REQUIRED) !== 0;
    } catch (e) {
      log.debug((e as Error).message);
      return false;
    }
  };
}
