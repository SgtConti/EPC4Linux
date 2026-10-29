// Connected displays and their EDID on Windows: the first step of discovery.ts (20 §2.3 step 1) for the Windows build.
//
// Linux reads /sys/class/drm. On Windows every attached monitor is a device of the Monitor setup class
// (GUID_DEVCLASS_MONITOR) whose hardware key "Device Parameters" holds the EDID the graphics driver read, the place the
// vendor's MonitorUtil pairing reads it from (08 §3.7, 20 R4). SetupDiGetClassDevs(DIGCF_PRESENT) lists only the
// monitors present now; a monitor that was unplugged keeps its registry entry but is not present.
//
// There is no i2c bus to go with them: the Windows build talks DDC/CI over the monitor's VIA USB-DDC bridge only (the
// path the vendor used for all of its traffic on this monitor, 20 R1), so the connectors carry no `bus`.
//
// The four SetupAPI and two registry calls go through koffi, loaded on first use; they are synchronous but only read
// the registry (microseconds), so they never stall the event loop noticeably.

import type { DrmConnector } from './discovery.ts';

/** One present monitor device: its device instance id and the EDID of its "Device Parameters" key (null when missing). */
export interface WindowsMonitorDevice {
  instanceId: string;
  edid: Uint8Array | null;
}

/** What scanWindowsDisplays needs from Windows (the koffi binding below; tests pass a fake). */
export interface WindowsDisplayApi {
  presentMonitors(): WindowsMonitorDevice[];
}

/** The connector name of a monitor: its device instance id without the "DISPLAY\" enumerator ("PHLC29F\5&…&UID4352"). */
export function monitorConnectorName(instanceId: string): string {
  return instanceId.replace(/^DISPLAY\\/i, '');
}

/**
 * The present monitors as discovery connectors, in instance-id order (deterministic across scans). A monitor without
 * an EDID value is listed with `edid: null`, which discovery logs and skips like a DRM connector without one.
 */
export function windowsConnectors(devices: readonly WindowsMonitorDevice[]): DrmConnector[] {
  return [...devices]
    .sort((a, b) => (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0))
    .map((d) => ({
      name: monitorConnectorName(d.instanceId),
      card: 'windows',
      status: 'connected',
      edid: d.edid && d.edid.length > 0 ? d.edid : null,
    }));
}

/** The binding, loaded once (koffi type names are process-wide, so a second load would collide). */
let defaultApi: Promise<WindowsDisplayApi> | null = null;

/** DiscoveryOptions.displays for the Windows build: the monitors present now, with their EDID. */
export async function scanWindowsDisplays(api?: WindowsDisplayApi): Promise<DrmConnector[]> {
  const source = api ?? (await (defaultApi ??= loadWindowsDisplayApi()));
  return windowsConnectors(source.presentMonitors());
}

// ───────────────────────────── koffi binding ─────────────────────────────

/** {4d36e96e-e325-11ce-bfc1-08002be10318}, the Monitor device setup class. */
const GUID_DEVCLASS_MONITOR = { Data1: 0x4d36e96e, Data2: 0xe325, Data3: 0x11ce, Data4: [0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18] };
const DIGCF_PRESENT = 0x2;
const DICS_FLAG_GLOBAL = 1;
const DIREG_DEV = 1;
const KEY_READ = 0x20019;
const ERROR_SUCCESS = 0;
const ERROR_MORE_DATA = 234;
const INVALID_HANDLE_VALUE = -1;
/** EDID base block plus up to 255 extension blocks. */
const MAX_EDID_BYTES = 256 * 128;
const MAX_INSTANCE_ID_CHARS = 512;

/** The koffi binding of the SetupAPI and registry calls above. Throws when koffi or the DLLs cannot be loaded. */
export async function loadWindowsDisplayApi(): Promise<WindowsDisplayApi> {
  const koffi = (await import('koffi')).default;
  const setupapi = koffi.load('setupapi.dll');
  const advapi32 = koffi.load('advapi32.dll');
  const GUID = koffi.struct('EVNIA_MONITOR_CLASS_GUID', { Data1: 'uint32_t', Data2: 'uint16_t', Data3: 'uint16_t', Data4: koffi.array('uint8_t', 8) });
  const SP_DEVINFO_DATA = koffi.struct('EVNIA_SP_DEVINFO_DATA', { cbSize: 'uint32_t', ClassGuid: GUID, DevInst: 'uint32_t', Reserved: 'uintptr_t' });
  const getClassDevs = setupapi.func('intptr_t __stdcall SetupDiGetClassDevsW(const EVNIA_MONITOR_CLASS_GUID *ClassGuid, const char16_t *Enumerator, intptr_t hwndParent, uint32_t Flags)');
  const enumDeviceInfo = setupapi.func('int __stdcall SetupDiEnumDeviceInfo(intptr_t DeviceInfoSet, uint32_t MemberIndex, _Inout_ EVNIA_SP_DEVINFO_DATA *DeviceInfoData)');
  const getInstanceId = setupapi.func(
    'int __stdcall SetupDiGetDeviceInstanceIdW(intptr_t DeviceInfoSet, EVNIA_SP_DEVINFO_DATA *DeviceInfoData, void *DeviceInstanceId, uint32_t DeviceInstanceIdSize, _Out_ uint32_t *RequiredSize)',
  );
  const openDevRegKey = setupapi.func(
    'intptr_t __stdcall SetupDiOpenDevRegKey(intptr_t DeviceInfoSet, EVNIA_SP_DEVINFO_DATA *DeviceInfoData, uint32_t Scope, uint32_t HwProfile, uint32_t KeyType, uint32_t samDesired)',
  );
  const destroyList = setupapi.func('int __stdcall SetupDiDestroyDeviceInfoList(intptr_t DeviceInfoSet)');
  const queryValue = advapi32.func(
    'int32_t __stdcall RegQueryValueExW(intptr_t hKey, const char16_t *lpValueName, void *lpReserved, _Out_ uint32_t *lpType, void *lpData, _Inout_ uint32_t *lpcbData)',
  );
  const closeKey = advapi32.func('int32_t __stdcall RegCloseKey(intptr_t hKey)');

  const readEdid = (set: number, info: object): Uint8Array | null => {
    const key = Number(openDevRegKey(set, info, DICS_FLAG_GLOBAL, 0, DIREG_DEV, KEY_READ));
    if (key === INVALID_HANDLE_VALUE || key === 0) return null;
    try {
      let size = 256;
      for (;;) {
        const data = Buffer.alloc(size);
        const type = [0];
        const length = [size];
        const status = Number(queryValue(key, 'EDID', null, type, data, length));
        if (status === ERROR_MORE_DATA && length[0] > size && length[0] <= MAX_EDID_BYTES) {
          size = length[0];
          continue;
        }
        if (status !== ERROR_SUCCESS || length[0] === 0) return null;
        return new Uint8Array(data.subarray(0, Math.min(length[0], size)));
      }
    } finally {
      closeKey(key);
    }
  };

  return {
    presentMonitors(): WindowsMonitorDevice[] {
      const set = Number(getClassDevs(GUID_DEVCLASS_MONITOR, null, 0, DIGCF_PRESENT));
      if (set === INVALID_HANDLE_VALUE || set === 0) throw new Error('SetupDiGetClassDevs(GUID_DEVCLASS_MONITOR) failed');
      const out: WindowsMonitorDevice[] = [];
      try {
        for (let i = 0; ; i++) {
          const info = { cbSize: koffi.sizeof(SP_DEVINFO_DATA), ClassGuid: { Data1: 0, Data2: 0, Data3: 0, Data4: [0, 0, 0, 0, 0, 0, 0, 0] }, DevInst: 0, Reserved: 0 };
          if (!enumDeviceInfo(set, i, info)) break; // ERROR_NO_MORE_ITEMS
          const id = Buffer.alloc(MAX_INSTANCE_ID_CHARS * 2);
          const required = [0];
          if (!getInstanceId(set, info, id, MAX_INSTANCE_ID_CHARS, required)) continue;
          const instanceId = id.toString('utf16le').replace(/\0.*$/s, '');
          out.push({ instanceId, edid: readEdid(set, info) });
        }
      } finally {
        destroyList(set);
      }
      return out;
    },
  };
}
