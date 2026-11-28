// Connected displays and their EDID on macOS: the first step of discovery.ts (20 §2.3 step 1) for the macOS build.
//
// Linux reads /sys/class/drm and the Windows build the Monitor device class (win-displays.ts). macOS keeps the EDID the
// graphics driver read in the I/O Registry, in a different place on each kind of Mac:
//   Intel          every IODisplayConnect service has an IODisplay child whose "IODisplayEDID" property is the EDID
//                  (IORegistryEntrySearchCFProperty, recursive);
//   Apple silicon  every display port has a DCPAVServiceProxy service; for the external ones ("Location" = "External")
//                  IOAVServiceCopyEDID returns the EDID. That call is private API of IOKit.framework, the one display
//                  utilities such as m1ddc use; when the symbol is missing, this route is skipped.
// Both routes run on every Mac (each finds nothing on the other kind); the same EDID found twice is listed once.
//
// There is no i2c bus to go with them: like the Windows build, the macOS build talks DDC/CI over the monitor's VIA
// USB-DDC bridge only, so the connectors carry no `bus`.
//
// The calls go through koffi, loaded on first use. They only read the registry (and, on Apple silicon, the EDID the
// display coprocessor cached), so they never stall the event loop noticeably.

import type { DrmConnector } from './discovery.ts';

/** One display found in the I/O Registry: which route found it, its registry entry id, and its EDID. */
export interface MacDisplayDevice {
  route: 'IODisplayConnect' | 'DCPAVServiceProxy';
  entryId: bigint;
  edid: Uint8Array | null;
}

/** What scanMacDisplays needs from macOS (the koffi binding below; tests pass a fake). */
export interface MacDisplayApi {
  displays(): MacDisplayDevice[];
}

/** The connector name of a display: its route and registry entry id ("DCPAVServiceProxy-1000004a1"). */
export function macConnectorName(d: Pick<MacDisplayDevice, 'route' | 'entryId'>): string {
  return `${d.route}-${d.entryId.toString(16)}`;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * The displays as discovery connectors, ordered by route and entry id (deterministic across scans). A display without
 * an EDID is listed with `edid: null`, which discovery logs and skips like a DRM connector without one; an EDID that an
 * earlier entry already has is dropped.
 */
export function macConnectors(devices: readonly MacDisplayDevice[]): DrmConnector[] {
  const ordered = [...devices].sort((a, b) => (a.route !== b.route ? (a.route < b.route ? -1 : 1) : a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
  const seen: Uint8Array[] = [];
  const out: DrmConnector[] = [];
  for (const d of ordered) {
    const edid = d.edid && d.edid.length > 0 ? d.edid : null;
    if (edid && seen.some((s) => sameBytes(s, edid))) continue;
    if (edid) seen.push(edid);
    out.push({ name: macConnectorName(d), card: 'macos', status: 'connected', edid });
  }
  return out;
}

/** The binding, loaded once (koffi type names are process-wide, so a second load would collide). */
let defaultApi: Promise<MacDisplayApi> | null = null;

/** DiscoveryOptions.displays for the macOS build: the displays connected now, with their EDID. */
export async function scanMacDisplays(api?: MacDisplayApi): Promise<DrmConnector[]> {
  const source = api ?? (await (defaultApi ??= loadMacDisplayApi()));
  return macConnectors(source.displays());
}

// ───────────────────────────── koffi binding ─────────────────────────────

const IOKIT = '/System/Library/Frameworks/IOKit.framework/IOKit';
const CORE_FOUNDATION = '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation';
/** kIOMainPortDefault (kIOMasterPortDefault before macOS 12): MACH_PORT_NULL. */
const IO_MAIN_PORT_DEFAULT = 0;
const KERN_SUCCESS = 0;
const IO_REGISTRY_ITERATE_RECURSIVELY = 1;
const CF_STRING_ENCODING_UTF8 = 0x08000100;
/** EDID base block plus up to 255 extension blocks. */
const MAX_EDID_BYTES = 256 * 128;

/** CFRange, passed by value to CFDataGetBytes: two CFIndex (long, 64-bit on macOS). */
export const MAC_CF_RANGE_STRUCT = 'EVNIA_CF_RANGE';

/**
 * The C declarations of the binding (koffi syntax), by framework. `avService` is private API of IOKit.framework on Apple
 * silicon, optional. The unit tests parse every one with koffi.proto, so a typo fails on Linux already.
 */
export const MAC_DISPLAY_PROTOTYPES = Object.freeze({
  iokit: {
    serviceMatching: 'void *IOServiceMatching(const char *name)',
    // consumes the matching dictionary
    getMatchingServices: 'int IOServiceGetMatchingServices(uint32_t mainPort, void *matching, _Out_ uint32_t *existing)',
    iteratorNext: 'uint32_t IOIteratorNext(uint32_t iterator)',
    objectRelease: 'int IOObjectRelease(uint32_t object)',
    entryId: 'int IORegistryEntryGetRegistryEntryID(uint32_t entry, _Out_ uint64_t *entryID)',
    createProperty: 'void *IORegistryEntryCreateCFProperty(uint32_t entry, void *key, void *allocator, uint32_t options)',
    searchProperty: 'void *IORegistryEntrySearchCFProperty(uint32_t entry, const char *plane, void *key, void *allocator, uint32_t options)',
  },
  avService: {
    create: 'void *IOAVServiceCreateWithService(void *allocator, uint32_t service)',
    copyEdid: 'int IOAVServiceCopyEDID(void *service, _Out_ void **edid)',
  },
  cf: {
    stringCreate: 'void *CFStringCreateWithCString(void *allocator, const char *cStr, uint32_t encoding)',
    release: 'void CFRelease(void *cf)',
    getTypeId: 'unsigned long CFGetTypeID(void *cf)',
    dataTypeId: 'unsigned long CFDataGetTypeID()',
    stringTypeId: 'unsigned long CFStringGetTypeID()',
    dataLength: 'long CFDataGetLength(void *data)',
    dataBytes: `void CFDataGetBytes(void *data, ${MAC_CF_RANGE_STRUCT} range, void *buffer)`,
    stringGet: 'bool CFStringGetCString(void *string, void *buffer, long size, uint32_t encoding)',
  },
});

/** The koffi binding of the IOKit and CoreFoundation calls above. Throws when koffi or the frameworks cannot be loaded. */
export async function loadMacDisplayApi(): Promise<MacDisplayApi> {
  const koffi = (await import('koffi')).default;
  const iokit = koffi.load(IOKIT);
  const cf = koffi.load(CORE_FOUNDATION);
  koffi.struct(MAC_CF_RANGE_STRUCT, { location: 'long', length: 'long' });
  const P = MAC_DISPLAY_PROTOTYPES;

  const serviceMatching = iokit.func(P.iokit.serviceMatching);
  const getMatchingServices = iokit.func(P.iokit.getMatchingServices);
  const iteratorNext = iokit.func(P.iokit.iteratorNext);
  const objectRelease = iokit.func(P.iokit.objectRelease);
  const entryId = iokit.func(P.iokit.entryId);
  const createProperty = iokit.func(P.iokit.createProperty);
  const searchProperty = iokit.func(P.iokit.searchProperty);
  // Apple silicon only (private, IOKit.framework): absent on older systems, in which case that route is skipped.
  let avCreate: ((allocator: null, service: number) => unknown) | null = null;
  let avCopyEdid: ((service: unknown, edid: unknown[]) => number) | null = null;
  try {
    avCreate = iokit.func(P.avService.create);
    avCopyEdid = iokit.func(P.avService.copyEdid);
  } catch {
    avCreate = null;
    avCopyEdid = null;
  }

  const cfStringCreate = cf.func(P.cf.stringCreate);
  const cfRelease = cf.func(P.cf.release);
  const cfGetTypeId = cf.func(P.cf.getTypeId);
  const cfDataTypeId = Number(cf.func(P.cf.dataTypeId)());
  const cfStringTypeId = Number(cf.func(P.cf.stringTypeId)());
  const cfDataLength = cf.func(P.cf.dataLength);
  const cfDataBytes = cf.func(P.cf.dataBytes);
  const cfStringGet = cf.func(P.cf.stringGet);

  const keys = new Map<string, unknown>();
  const key = (name: string): unknown => {
    let k = keys.get(name);
    if (!k) {
      k = cfStringCreate(null, name, CF_STRING_ENCODING_UTF8);
      if (!k) throw new Error(`CFStringCreateWithCString(${name}) failed`);
      keys.set(name, k);
    }
    return k;
  };
  /** Bytes of a CFData (released here), null when it is no CFData or empty. */
  const takeData = (ref: unknown): Uint8Array | null => {
    if (!ref) return null;
    try {
      if (Number(cfGetTypeId(ref)) !== cfDataTypeId) return null;
      const length = Number(cfDataLength(ref));
      if (!(length > 0) || length > MAX_EDID_BYTES) return null;
      const buffer = Buffer.alloc(length);
      cfDataBytes(ref, { location: 0, length }, buffer);
      return new Uint8Array(buffer);
    } finally {
      cfRelease(ref);
    }
  };
  /** Text of a CFString (released here), null when it is no CFString. */
  const takeString = (ref: unknown): string | null => {
    if (!ref) return null;
    try {
      if (Number(cfGetTypeId(ref)) !== cfStringTypeId) return null;
      const buffer = Buffer.alloc(256);
      if (!cfStringGet(ref, buffer, buffer.length, CF_STRING_ENCODING_UTF8)) return null;
      return buffer.toString('utf8').replace(/\0.*$/s, '');
    } finally {
      cfRelease(ref);
    }
  };
  /** Every service of an IOKit class, released after `fn`. */
  const eachService = (className: string, fn: (service: number) => void): void => {
    const matching = serviceMatching(className);
    if (!matching) return;
    const iterator = [0];
    if (getMatchingServices(IO_MAIN_PORT_DEFAULT, matching, iterator) !== KERN_SUCCESS) return;
    try {
      for (let service = Number(iteratorNext(iterator[0])); service !== 0; service = Number(iteratorNext(iterator[0]))) {
        try {
          fn(service);
        } finally {
          objectRelease(service);
        }
      }
    } finally {
      objectRelease(iterator[0]);
    }
  };
  const idOf = (service: number): bigint => {
    const id: (number | bigint)[] = [0];
    return entryId(service, id) === KERN_SUCCESS ? BigInt(id[0]) : BigInt(service);
  };

  return {
    displays(): MacDisplayDevice[] {
      const out: MacDisplayDevice[] = [];
      // Intel: IODisplayConnect → IODisplay child's IODisplayEDID.
      eachService('IODisplayConnect', (service) => {
        const edid = takeData(searchProperty(service, 'IOService', key('IODisplayEDID'), null, IO_REGISTRY_ITERATE_RECURSIVELY));
        out.push({ route: 'IODisplayConnect', entryId: idOf(service), edid });
      });
      // Apple silicon: the external DCPAVServiceProxy ports (the built-in panel has no EDID to read this way).
      if (avCreate && avCopyEdid) {
        const create = avCreate;
        const copyEdid = avCopyEdid;
        eachService('DCPAVServiceProxy', (service) => {
          if (takeString(createProperty(service, key('Location'), null, 0)) !== 'External') return;
          const av = create(null, service);
          if (!av) return;
          try {
            const edid = [null as unknown];
            const status = copyEdid(av, edid);
            out.push({ route: 'DCPAVServiceProxy', entryId: idOf(service), edid: status === KERN_SUCCESS ? takeData(edid[0]) : null });
          } finally {
            cfRelease(av);
          }
        });
      }
      return out;
    },
  };
}
