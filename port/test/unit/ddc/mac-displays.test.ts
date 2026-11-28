// The macOS build's display source (ddc/mac-displays.ts) and discovery over it: connectors from the I/O Registry, no
// i2c buses, the VIA USB-DDC bridge as the only DDC/CI path.

import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverMonitors } from '../../../src/backend/ddc/discovery.ts';
import { NO_DELAY_TIMINGS } from '../../../src/backend/ddc/channel.ts';
import { MAC_CF_RANGE_STRUCT, MAC_DISPLAY_PROTOTYPES, macConnectorName, macConnectors, scanMacDisplays, type MacDisplayApi } from '../../../src/backend/ddc/mac-displays.ts';
import { SimulatedMonitor, createMockI2cSyscalls, mockViaDeviceSpec } from '../../../src/backend/ddc/transports/mock.ts';
import { FakeUsbBackend } from '../../../src/backend/usb/fake-backend.ts';
import { USER_34M2C8600 } from '../../fixtures/user-monitor.ts';

test('I/O Registry displays become connectors: ordered by route and entry id, no bus, an empty EDID is null', async () => {
  assert.equal(macConnectorName({ route: 'DCPAVServiceProxy', entryId: 0x1000004a1n }), 'DCPAVServiceProxy-1000004a1');
  const edid = Uint8Array.from([0, 255, 255, 255, 255, 255, 255, 0, 1]);
  const api: MacDisplayApi = {
    displays: () => [
      { route: 'IODisplayConnect', entryId: 0x200n, edid: new Uint8Array(0) },
      { route: 'DCPAVServiceProxy', entryId: 0x30n, edid },
      { route: 'DCPAVServiceProxy', entryId: 0x10n, edid: null },
    ],
  };
  const connectors = await scanMacDisplays(api);
  assert.deepEqual(connectors, [
    { name: 'DCPAVServiceProxy-10', card: 'macos', status: 'connected', edid: null },
    { name: 'DCPAVServiceProxy-30', card: 'macos', status: 'connected', edid },
    { name: 'IODisplayConnect-200', card: 'macos', status: 'connected', edid: null },
  ]);
  assert.ok(connectors.every((c) => !('bus' in c)), 'no i2c bus on macOS');
  assert.deepEqual(macConnectors([]), []);
});

test('the same EDID found by both routes is listed once', () => {
  const edid = Uint8Array.from([0, 255, 255, 255, 255, 255, 255, 0, 7]);
  const connectors = macConnectors([
    { route: 'IODisplayConnect', entryId: 5n, edid: Uint8Array.from(edid) },
    { route: 'DCPAVServiceProxy', entryId: 9n, edid },
    { route: 'DCPAVServiceProxy', entryId: 11n, edid: Uint8Array.from([0, 255, 255, 255, 255, 255, 255, 0, 8]) },
  ]);
  assert.deepEqual(connectors.map((c) => c.name), ['DCPAVServiceProxy-9', 'DCPAVServiceProxy-b']);
});

test('discovery over the macOS source: the VIA bridge pairs by EDID name, USB-DDC is the only transport', async () => {
  const monitor = new SimulatedMonitor(USER_34M2C8600);
  const usb = new FakeUsbBackend();
  usb.attach(mockViaDeviceSpec(monitor));
  const ene = usb.attach({ vendorId: 0x0cf2, productId: 0xa201, busNumber: 3, portNumbers: [2, 1], handler: { controlIn: () => new Uint8Array(0), controlOut: () => undefined } });
  const opened: string[] = [];
  const i2c = createMockI2cSyscalls({});
  const found = await discoverMonitors({
    displays: () => scanMacDisplays({ displays: () => [{ route: 'DCPAVServiceProxy', entryId: 0x1000004a1n, edid: monitor.edid }] }),
    probeUnlinkedBuses: false,
    sysfsRoot: '/nonexistent-sysfs',
    usb,
    i2c: { ...i2c, open: (p) => (opened.push(p), i2c.open(p)) },
    channel: { timings: NO_DELAY_TIMINGS, processLock: null },
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].key, 'AU00000000001');
  assert.equal(found[0].connector, 'DCPAVServiceProxy-1000004a1');
  assert.equal(found[0].edid?.monitorName, 'PHL 34M2C8600');
  assert.deepEqual(found[0].transports.map((t) => t.id), ['via:usb:3-2.4']);
  assert.equal(found[0].ene?.id, ene.id);
  assert.deepEqual(opened, [], 'no i2c device is opened');
  for (const t of found[0].transports) await t.close();
});

test('every declaration of the I/O Registry binding parses with koffi (the frameworks themselves load only on macOS)', () => {
  const koffi = createRequire(import.meta.url)('koffi') as { struct: (name: string, def: object) => unknown; proto: (decl: string) => unknown };
  koffi.struct(MAC_CF_RANGE_STRUCT, { location: 'long', length: 'long' });
  const all = Object.values(MAC_DISPLAY_PROTOTYPES).flatMap((group) => Object.values(group) as string[]);
  assert.equal(all.length, 17);
  for (const decl of all) assert.doesNotThrow(() => koffi.proto(decl), decl);
});
