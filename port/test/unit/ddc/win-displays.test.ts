// The Windows build's display source (ddc/win-displays.ts) and discovery over it: connectors from the Monitor device
// class, no i2c buses, the VIA USB-DDC bridge as the only DDC/CI path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverMonitors } from '../../../src/backend/ddc/discovery.ts';
import { NO_DELAY_TIMINGS } from '../../../src/backend/ddc/channel.ts';
import { SimulatedMonitor, createMockI2cSyscalls, mockViaDeviceSpec } from '../../../src/backend/ddc/transports/mock.ts';
import { monitorConnectorName, scanWindowsDisplays, windowsConnectors, type WindowsDisplayApi } from '../../../src/backend/ddc/win-displays.ts';
import { FakeUsbBackend } from '../../../src/backend/usb/fake-backend.ts';
import { USER_34M2C8600 } from '../../fixtures/user-monitor.ts';

const INSTANCE = 'DISPLAY\\PHLC29F\\5&1A2B3C4D&0&UID4352';

test('present monitors become connectors: instance id without DISPLAY\\, no bus, a missing EDID is null', async () => {
  assert.equal(monitorConnectorName(INSTANCE), 'PHLC29F\\5&1A2B3C4D&0&UID4352');
  assert.equal(monitorConnectorName('display\\X\\1'), 'X\\1');
  const edid = Uint8Array.from([0, 255, 255, 255, 255, 255, 255, 0]);
  const api: WindowsDisplayApi = {
    presentMonitors: () => [
      { instanceId: 'DISPLAY\\ZZZ0001\\1', edid: new Uint8Array(0) },
      { instanceId: INSTANCE, edid },
    ],
  };
  const connectors = await scanWindowsDisplays(api);
  assert.deepEqual(connectors, [
    { name: 'PHLC29F\\5&1A2B3C4D&0&UID4352', card: 'windows', status: 'connected', edid },
    { name: 'ZZZ0001\\1', card: 'windows', status: 'connected', edid: null },
  ]);
  assert.ok(connectors.every((c) => !('bus' in c)), 'no i2c bus on Windows');
  assert.deepEqual(windowsConnectors([]), []);
});

test('discovery over the Windows source: the VIA bridge pairs by EDID name, USB-DDC is the only transport', async () => {
  const monitor = new SimulatedMonitor(USER_34M2C8600);
  const usb = new FakeUsbBackend();
  usb.attach(mockViaDeviceSpec(monitor));
  const ene = usb.attach({ vendorId: 0x0cf2, productId: 0xa201, busNumber: 3, portNumbers: [2, 1], handler: { controlIn: () => new Uint8Array(0), controlOut: () => undefined } });
  const opened: string[] = [];
  const i2c = createMockI2cSyscalls({});
  const found = await discoverMonitors({
    displays: () => scanWindowsDisplays({ presentMonitors: () => [{ instanceId: INSTANCE, edid: monitor.edid }] }),
    probeUnlinkedBuses: false,
    sysfsRoot: '/nonexistent-sysfs',
    usb,
    i2c: { ...i2c, open: (p) => (opened.push(p), i2c.open(p)) },
    channel: { timings: NO_DELAY_TIMINGS, processLock: null },
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].key, 'AU00000000001');
  assert.equal(found[0].connector, 'PHLC29F\\5&1A2B3C4D&0&UID4352');
  assert.equal(found[0].edid?.monitorName, 'PHL 34M2C8600');
  assert.deepEqual(found[0].transports.map((t) => t.id), ['via:usb:3-2.4']);
  assert.equal(found[0].ene?.id, ene.id);
  assert.deepEqual(opened, [], 'no i2c device is opened');
  for (const t of found[0].transports) await t.close();
});

test('discovery over the Windows source: without the USB cable there is no DDC/CI path', async () => {
  const monitor = new SimulatedMonitor(USER_34M2C8600);
  const found = await discoverMonitors({
    displays: async () => windowsConnectors([{ instanceId: INSTANCE, edid: monitor.edid }]),
    probeUnlinkedBuses: false,
    usb: new FakeUsbBackend(),
    i2c: createMockI2cSyscalls({}),
    channel: { timings: NO_DELAY_TIMINGS, processLock: null },
  });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].transports, []);
});
