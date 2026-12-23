// The ambiglow service with the ENE controller present: the simulated 34M2C8600 display driver + the simulated
// ENE MCU on the same fake USB bus, Effect_* through the real dispatcher (api/effect.ts), register writes as the
// MCU received them, replies, notifications and persistence into the display profile.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { serialize } from '../../../src/backend/core/json.ts';
import { EneMode } from '../../../src/backend/ambiglow/ene-registers.ts';
import { parameterSetWrites, toEneParameterSet } from '../../../src/backend/ambiglow/ene-params.ts';
import { ENE_BURST_LOSS_WINDOW_MS, ENE_LOST_GRACE_MS, ENE_SETTLE_REAPPLY_MS, createAmbiglowService } from '../../../src/backend/ambiglow/service.ts';
import { FOLLOW_VIDEO_CADENCES, FOLLOW_VIDEO_PAUSED_CAPTURE_MS } from '../../../src/backend/ambiglow/follow-video.ts';
import { EventBus } from '../../../src/backend/core/events.ts';
import type { CoreServices } from '../../../src/backend/index.ts';
import { DisplayEffectInfo } from '../../../src/backend/monitor/model/effect.ts';
import { NOTIFY_EFFECT } from '../../../src/backend/monitor/display.ts';
import type { DisplayDevice } from '../../../src/backend/services.ts';
import { CapturingNotifier, setFrame } from '../monitor/helpers.ts';
import { captureLogger } from '../rpc/helpers.ts';
import { w } from '../ambiglow-ene/helpers.ts';
import { flush, rig, rgbaFrame, writesOnly, type Rig } from './helpers.ts';
import { vendorMenuText } from '../../fixtures/effect-menu.ts';

const sha256 = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
/** The capture interval of the user's profile: FollowVideo Speed 2 = Normal (follow-video.ts). */
const NORMAL_MS = FOLLOW_VIDEO_CADENCES[2].captureMs;

/** The ParameterSet the vendor sends for the display's current EffectInfo (method_17, sent once). */
function expectedParameterSet(r: Rig): string[] {
  const info = r.display.profile()!.EffectInfo!;
  return parameterSetWrites(toEneParameterSet(info)).map((x) => w(x.reg, ...x.data));
}

/** 09 §6.3 worked example (user's log 2026-09-25:741-742): FollowVideo, AllZones. */
const USER_FOLLOW_VIDEO = [
  w(0x0023, 0x04),
  ...[0xe021, 0xe031, 0xe041, 0xe051].map((reg) => w(reg, 0x0e)),
  ...[0xe020, 0xe030, 0xe040, 0xe050].map((reg) => w(reg, 0)),
  ...[0xe022, 0xe032, 0xe042, 0xe052].map((reg) => w(reg, 0)),
  ...[0xe023, 0xe033, 0xe043, 0xe053].map((reg) => w(reg, 0)),
  ...[0xe029, 0xe039, 0xe049, 0xe059].map((reg) => w(reg, 0)),
  ...[0xe980, 0xe983, 0xe986, 0xe989].map((reg) => w(reg, 0, 0, 0)),
  ...[0xe02f, 0xe03f, 0xe04f, 0xe05f].map((reg) => w(reg, 1)),
];

test('load with the ENE present: checkEne → ENE mode, the stored FollowVideo is pushed (09 §6.3) and the capture starts', async () => {
  const r = await rig();
  try {
    const data = r.display.profile()!;
    assert.equal(r.display.eneModel, '34M2C8600', 'CUSBENE6K7732.GetModelName("PHL 34M2C8600")');
    assert.equal(data.ENEEffectEnable, true);
    assert.equal(data.EffectInfo?.CurrEffect.Name, 'FollowVideo', 'the stored EffectInfo is kept (method_12 ENE branch)');
    const writes = writesOnly(r.eneSince(0));
    assert.deepEqual(writes, USER_FOLLOW_VIDEO, 'identification is read-only; then exactly the logged ParameterSet');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS]);
    assert.equal(r.service.followVideo.state, 'running');
    assert.equal(r.notifier.named(NOTIFY_EFFECT).length, 0, 'no plug notification at load (vendor: only on a USB change)');
    // A frame reaches the LEDs and the preview.
    r.capture.frame(rgbaFrame(() => [10, 20, 30]));
    r.timers.advance(100);
    await flush();
    assert.deepEqual([...r.mock!.state().frame.subarray(0, 3)], [10, 20, 30]);
    const leds = await r.call('Effect_GetLEDs', [100000]);
    assert.equal(leds.err_code, 0);
    assert.equal(leds.Tag.length, 46);
    assert.deepEqual(leds.Tag[45], { R: 10, G: 20, B: 30 });
  } finally {
    await r.cleanup();
  }
});

test('Effect_GetMenu with the ENE = 20-enum §6.1 byte for byte, except the FollowVideo Speed and Brightness sliders (deviation 17)', async () => {
  const r = await rig();
  try {
    const reply = await r.call('Effect_GetMenu', [100000]);
    assert.equal(reply.err_code, 0);
    assert.equal(reply.err_msg, '');
    const tag = serialize(reply.Tag, 'ui');
    assert.equal(sha256(vendorMenuText(tag)), '516cd5fad0f6938f314663ae956a79b845a816d272b7446b6bf605f77b290af2');
    const followVideo = reply.Tag.EffectList.find((i: { Effect: { Name: string } }) => i.Effect.Name === 'FollowVideo');
    assert.deepEqual([followVideo.SupSpeed, followVideo.MinSpeed, followVideo.MaxSpeed, followVideo.SpeedStep], [true, 1, 3, 1]);
    assert.deepEqual([followVideo.SupBrightness, followVideo.MinBrightness, followVideo.MaxBrightness, followVideo.BrightnessStep], [true, 1, 3, 1]);
  } finally {
    await r.cleanup();
  }
});

test('Effect_Change(Static): EffectInfo reply, ParameterSet for the stored Static detail, capture stopped, profile saved', async () => {
  const r = await rig();
  try {
    const m = r.eneMark();
    const saves = r.themes.saves;
    const reply = await r.call('Effect_Change', [100000, 7]);
    assert.equal(reply.err_code, 0);
    assert.deepEqual(reply.Tag.CurrEffect, { Name: 'Static', Text: '恒亮模式', Value: 7 });
    assert.equal(reply.Tag.EffectDetail.Effect.Name, 'Static');
    const writes = writesOnly(r.eneSince(m));
    assert.deepEqual(writes, expectedParameterSet(r));
    assert.equal(writes[1], w(0xe021, 0x02), 'stored Static detail is rainbow → StaticModeRainbow');
    assert.equal(r.capture.videoStops, 1);
    assert.equal(r.service.followVideo.state, 'stopped');
    assert.ok(r.themes.saves > saves);
    assert.match(r.themes.contents.get('100000|PHL 34M2C8600')!, /"CurrEffect":\{"Name":"Static","Text":"恒亮模式","Value":7\}/);
    const leds = await r.call('Effect_GetLEDs', [100000]);
    assert.deepEqual([leds.err_code, leds.err_msg], [9, 'not ene follow video or audio']);
  } finally {
    await r.cleanup();
  }
});

test('Effect_ColorChange: CurRGB (out-of-range → 0), rainbow and random off, static colour on the ENE', async () => {
  const r = await rig();
  try {
    await r.call('Effect_Change', [100000, 7]);
    const m = r.eneMark();
    const reply = await r.call('Effect_ColorChange', [100000, 255, 300, -1]);
    assert.equal(reply.err_code, 0);
    assert.deepEqual(reply.Tag.EffectDetail.CurRGB, { R: 255, G: 0, B: 0 });
    assert.equal(reply.Tag.EffectDetail.IsRainbowColor, false);
    const writes = writesOnly(r.eneSince(m));
    assert.equal(writes[1], w(0xe021, 0x01), 'StaticMode');
    assert.ok(writes.includes(w(0xe980, 0xff, 0, 0)));
    assert.deepEqual(r.mock!.state().groups[3]?.color, [255, 0, 0]);
  } finally {
    await r.cleanup();
  }
});

test('Effect_SpeedChange / Effect_BrightnessChange: stored, but no ParameterSet for FollowVideo/FollowAudio', async () => {
  const r = await rig();
  try {
    let m = r.eneMark();
    let reply = await r.call('Effect_SpeedChange', [100000, 3]);
    assert.equal(reply.Tag.EffectDetail.Speed, 3);
    reply = await r.call('Effect_BrightnessChange', [100000, 1]);
    assert.equal(reply.Tag.EffectDetail.Brightness, 1);
    assert.deepEqual(writesOnly(r.eneSince(m)), [], 'FollowVideo: vendor :1088-1121');
    await r.call('Effect_Change', [100000, 3]); // ColorShift
    m = r.eneMark();
    await r.call('Effect_SpeedChange', [100000, 3]);
    const writes = writesOnly(r.eneSince(m));
    assert.ok(writes.includes(w(0xe022, 0xfe)), 'speed High = 0xFE');
    m = r.eneMark();
    await r.call('Effect_BrightnessChange', [100000, 1]);
    assert.ok(writesOnly(r.eneSince(m)).includes(w(0xe029, 0x04)), 'brightness Bright = 0x04');
  } finally {
    await r.cleanup();
  }
});

/** The FollowVideo entry's Speed (or Brightness) in the saved display section (Theme/<T>/<P>.pcenter ProfileContent). */
function storedFollowVideoSpeed(r: Rig, member: 'Speed' | 'Brightness' = 'Speed'): number | undefined {
  const content = JSON.parse(r.themes.contents.get('100000|PHL 34M2C8600')!) as {
    EffectInfo: { EffectList: Array<{ Effect: { Value: number }; Speed: number; Brightness: number }> };
  };
  return content.EffectInfo.EffectList.find((d) => d.Effect.Value === 1)?.[member];
}

/** LED 45's colour (the last bottom LED; every LED samples the same colour of a solid frame) on the MCU. */
const lastLed = (r: Rig) => [...r.mock!.state().frame.subarray(135, 138)];

test('Effect_SpeedChange on FollowVideo retunes the running capture in place (High 40 ms, Low 300 + 100 ms tick): no new session, no ParameterSet, saved', async () => {
  const r = await rig();
  try {
    assert.equal(r.service.followVideo.cadence.name, 'Normal', "the user's profile: FollowVideo Speed 2");
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS]);
    const m = r.eneMark();
    const saves = r.themes.saves;
    let reply = await r.call('Effect_SpeedChange', [100000, 3]);
    assert.equal(reply.err_code, 0);
    assert.equal(reply.Tag.EffectDetail.Speed, 3);
    assert.equal(r.service.followVideo.cadence.name, 'High');
    assert.deepEqual(r.capture.videoIntervals, [40], 'CaptureHost.setVideoInterval(40)');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS], 'the same capture session (no portal dialog on Wayland)');
    assert.equal(r.capture.videoStops, 0);
    assert.deepEqual(writesOnly(r.eneSince(m)), [], 'no ParameterSet for FollowVideo (vendor :1088-1103)');
    assert.ok(r.themes.saves > saves);
    assert.equal(storedFollowVideoSpeed(r), 3, 'EffectDetail.Speed of the FollowVideo entry, saved in the profile');
    // High is event-driven: a new frame reaches the LEDs without waiting for a tick.
    r.capture.frame(rgbaFrame(() => [9, 8, 7], 1));
    await flush();
    assert.deepEqual([...r.mock!.state().frame.subarray(0, 3)], [9, 8, 7]);

    // Low: the vendor cadence (300 ms capture, the newest frame on the 100 ms tick).
    reply = await r.call('Effect_SpeedChange', [100000, 1]);
    assert.equal(r.service.followVideo.cadence.name, 'Low');
    assert.deepEqual(r.capture.videoIntervals, [40, 300]);
    const uploads = r.service.followVideo.uploads;
    r.capture.frame(rgbaFrame(() => [1, 2, 3], 2));
    await flush();
    assert.equal(r.service.followVideo.uploads, uploads, 'Low: not before the tick');
    r.timers.advance(100);
    await flush();
    assert.equal(r.service.followVideo.uploads, uploads + 1);
    assert.deepEqual([...r.mock!.state().frame.subarray(0, 3)], [1, 2, 3]);

    // The same speed again changes nothing; an unknown speed is Normal.
    await r.call('Effect_SpeedChange', [100000, 1]);
    assert.deepEqual(r.capture.videoIntervals, [40, 300]);
    await r.call('Effect_SpeedChange', [100000, 0]);
    assert.deepEqual(r.capture.videoIntervals, [40, 300, 100]);
    assert.equal(r.service.followVideo.cadence.name, 'Normal');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS], 'still the first session');
    assert.deepEqual(r.mock!.violations, []);
  } finally {
    await r.cleanup();
  }
});

test('the speed of another effect does not touch the FollowVideo cadence; selecting FollowVideo again starts at its stored speed', async () => {
  const r = await rig();
  try {
    await r.call('Effect_SpeedChange', [100000, 3]); // FollowVideo High
    await r.call('Effect_Change', [100000, 3]); // ColorShift
    assert.equal(r.service.followVideo.state, 'stopped');
    await r.call('Effect_SpeedChange', [100000, 1]); // ColorShift Low: a ParameterSet, not a cadence
    assert.deepEqual(r.capture.videoIntervals, [40]);
    await r.call('Effect_Change', [100000, 1]); // FollowVideo again
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS, 40], 'the new session asks the stored High interval');
    assert.equal(r.service.followVideo.cadence.name, 'High');
  } finally {
    await r.cleanup();
  }
});

test('a profile apply or theme switch applies the new profile\'s FollowVideo speed to the running capture (same session)', async () => {
  const r = await rig();
  try {
    const content = JSON.parse(r.display.purify()) as { EffectInfo: { EffectList: Array<{ Effect: { Value: number }; Speed: number }> } };
    content.EffectInfo.EffectList.find((d) => d.Effect.Value === 1)!.Speed = 3;
    await r.display.applyProfileContent(JSON.stringify(content));
    await r.service.settled();
    await flush();
    assert.equal(r.service.followVideo.cadence.name, 'High');
    assert.deepEqual(r.capture.videoIntervals, [40]);
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS], 'no new capture session');
    assert.equal(r.service.followVideo.state, 'running');

    // A theme switch whose profile has another speed: the store's onSwitched re-evaluates it.
    r.display.profile()!.EffectInfo!.getEffectDetail(1).Speed = 1;
    r.themes.emitSwitched('switch');
    await flush();
    assert.equal(r.service.followVideo.cadence.name, 'Low');
    assert.deepEqual(r.capture.videoIntervals, [40, 300]);
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS]);
  } finally {
    await r.cleanup();
  }
});

test('FollowVideo Brightness (deviation 17): Effect_BrightnessChange dims the frames on the host at once, the LEDs and the Effect_GetLEDs mirror alike; same capture session, no ParameterSet, saved', async () => {
  const r = await rig();
  try {
    const preview = async () => (await r.call('Effect_GetLEDs', [100000])).Tag[45];
    assert.equal(r.service.followVideo.brightness, 3, "the user's profile: FollowVideo Brightness 3, the colours as captured");
    r.capture.frame(rgbaFrame(() => [90, 151, 255], 1));
    await flush();
    assert.deepEqual(lastLed(r), [90, 151, 255]);

    const m = r.eneMark();
    const saves = r.themes.saves;
    const reply = await r.call('Effect_BrightnessChange', [100000, 2]);
    assert.equal(reply.err_code, 0);
    assert.equal(reply.Tag.EffectDetail.Brightness, 2);
    await flush();
    // x 2/3, rounded: 90 → 60, 151 → 100.67 → 101, 255 → 170. No new screen frame was needed.
    assert.deepEqual(lastLed(r), [60, 101, 170], 'the newest frame re-sent at Brighter');
    assert.deepEqual(await preview(), { R: 60, G: 101, B: 170 }, 'the preview mirror shows what the LEDs show');
    const writes = writesOnly(r.eneSince(m));
    assert.equal(writes.length, 6, `one frame, no ParameterSet (the ENE cannot dim mode 14):\n${writes.join('\n')}`);
    assert.ok(writes.every((x) => x.startsWith('40 80 0000 E3')), writes.join('\n'));
    assert.ok(r.themes.saves > saves);
    assert.equal(storedFollowVideoSpeed(r, 'Brightness'), 2, 'EffectDetail.Brightness of the FollowVideo entry, saved in the profile');
    assert.deepEqual([r.capture.videoStarts, r.capture.videoIntervals, r.capture.videoStops], [[NORMAL_MS], [], 0], 'the same capture session, not even retuned');

    // Frames that follow are dimmed as well; Bright = 1/3.
    r.capture.frame(rgbaFrame(() => [30, 3, 1], 2));
    await flush();
    assert.deepEqual(lastLed(r), [20, 2, 1], '30 → 20, 3 → 2, 1 → 0.67 → 1');
    await r.call('Effect_BrightnessChange', [100000, 1]);
    await flush();
    assert.deepEqual(lastLed(r), [10, 1, 0], '30 → 10, 3 → 1, 1 → 0.33 → 0');
    assert.deepEqual(await preview(), { R: 10, G: 1, B: 0 });

    // 0 or anything out of range is full brightness (a profile from before the slider has 3 anyway).
    await r.call('Effect_BrightnessChange', [100000, 0]);
    await flush();
    assert.equal(r.service.followVideo.brightness, 3);
    assert.deepEqual(lastLed(r), [30, 3, 1]);
    const uploads = r.service.followVideo.uploads;
    await r.call('Effect_BrightnessChange', [100000, 7]);
    await flush();
    assert.equal(r.service.followVideo.uploads, uploads, 'still full: nothing to re-send');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS]);
    assert.deepEqual(r.mock!.violations, []);

    // Another effect's brightness is the ENE's (a ParameterSet) and does not touch the FollowVideo level.
    await r.call('Effect_BrightnessChange', [100000, 2]);
    await r.call('Effect_Change', [100000, 3]); // ColorShift
    const n = r.eneMark();
    await r.call('Effect_BrightnessChange', [100000, 1]);
    assert.ok(writesOnly(r.eneSince(n)).includes(w(0xe029, 0x04)), 'ColorShift Bright = 0x04 in its ParameterSet');
    assert.equal(r.service.followVideo.brightness, 2);
    await r.call('Effect_Change', [100000, 1]); // FollowVideo again: its stored Brightness 2
    r.capture.frame(rgbaFrame(() => [90, 151, 255], 3));
    await flush();
    assert.deepEqual(lastLed(r), [60, 101, 170]);
  } finally {
    await r.cleanup();
  }
});

test('a profile apply or theme switch applies the new profile\'s FollowVideo brightness to the next upload (the newest frame re-sent, same session)', async () => {
  const r = await rig();
  try {
    r.capture.frame(rgbaFrame(() => [99, 60, 3], 1));
    await flush();
    assert.deepEqual(lastLed(r), [99, 60, 3]);
    const content = JSON.parse(r.display.purify()) as { EffectInfo: { EffectList: Array<{ Effect: { Value: number }; Brightness: number }> } };
    content.EffectInfo.EffectList.find((d) => d.Effect.Value === 1)!.Brightness = 1;
    await r.display.applyProfileContent(JSON.stringify(content));
    await r.service.settled();
    await flush();
    r.timers.advance(20); // a frame held back by the apply's ParameterSet is retried shortly
    await flush();
    assert.equal(r.service.followVideo.brightness, 1);
    assert.deepEqual(lastLed(r), [33, 20, 1], 'x 1/3');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS], 'no new capture session');

    r.display.profile()!.EffectInfo!.getEffectDetail(1).Brightness = 3;
    r.themes.emitSwitched('switch');
    await flush();
    assert.equal(r.service.followVideo.brightness, 3);
    assert.deepEqual(lastLed(r), [99, 60, 3]);
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS]);
  } finally {
    await r.cleanup();
  }
});

test('firmware Breathing (not synced) takes live speed/brightness changes (deviation: the vendor skips every Breathing)', async () => {
  const r = await rig();
  try {
    await r.call('Effect_Change', [100000, 5]);
    assert.equal(r.mock!.state().groups[1]?.mode, 8, 'unsynced Breathing = firmware breathing (09 §9); the stored detail is rainbow → ColorBreathingRainbow');
    let m = r.eneMark();
    const speed = await r.call('Effect_SpeedChange', [100000, 3]);
    assert.equal(speed.Tag.EffectDetail.Speed, 3, 'the Tag is the vendor\'s');
    let writes = writesOnly(r.eneSince(m));
    assert.deepEqual(writes, expectedParameterSet(r), 'one ParameterSet with the new speed');
    assert.ok(writes.includes(w(0xe022, 0xfe)));
    m = r.eneMark();
    await r.call('Effect_BrightnessChange', [100000, 1]);
    writes = writesOnly(r.eneSince(m));
    assert.ok(writes.includes(w(0xe029, 0x04)));
    assert.equal(r.mock!.state().groups[1]?.mode, 8);
  } finally {
    await r.cleanup();
  }
});

test('synced Breathing: mode 14 and the host curve while the group has two members; the ParameterSet follows the group (OnBreathing bool_3)', async () => {
  const r = await rig();
  try {
    const member = { SyncStatus: true, Connect: true, EquipmentType: 1, DeviceType: 100000, ModelName: 'PHL 34M2C8600', ExtModel: null };
    const keyboard = { SyncStatus: true, Connect: true, EquipmentType: 2, DeviceType: 200000, ModelName: 'SPK8708', ExtModel: null };
    r.themes.sync = { EffectDetailInfo: null, SyncDevices: [member, keyboard] };
    await r.call('Effect_Change', [100000, 5]);
    assert.equal(r.mock!.state().groups[1]?.mode, 14, 'IsCanBreathingSync → UserDefine, frames from the host');
    assert.equal(r.service.breathing.running, true);
    const frames = r.service.breathing.frames;
    r.timers.advance(200);
    await flush();
    assert.ok(r.service.breathing.frames > frames, 'the 40 ms curve streams solid frames');
    // Live speed changes are not sent while synced: the curve reads Sync_Profile (vendor :1088-1103).
    let m = r.eneMark();
    await r.call('Effect_SpeedChange', [100000, 3]);
    assert.ok(!writesOnly(r.eneSince(m)).includes(w(0x0023, 0x04)));

    // The keyboard leaves the group (another profile, SyncEffect_*): firmware breathing again, once.
    r.themes.sync = { ...(r.themes.sync as object), SyncDevices: [member] } as never;
    m = r.eneMark();
    r.themes.emitSwitched('switch');
    await r.display.exclusive(async () => undefined);
    await flush();
    assert.equal(r.mock!.state().groups[1]?.mode, 8, 'firmware (rainbow) breathing');
    assert.equal(r.service.breathing.running, false);
    assert.equal(writesOnly(r.eneSince(m)).filter((x) => x === w(0x0023, 0x04)).length, 1);
    r.themes.emitSwitched('switch');
    await r.display.exclusive(async () => undefined);
    assert.equal(writesOnly(r.eneSince(m)).filter((x) => x === w(0x0023, 0x04)).length, 1, 'no change, no ParameterSet');

    // …and back into the group.
    r.themes.sync = { ...(r.themes.sync as object), SyncDevices: [member, keyboard] } as never;
    r.themes.emitSwitched('apply');
    await r.display.exclusive(async () => undefined);
    await flush();
    assert.equal(r.mock!.state().groups[1]?.mode, 14);
    assert.equal(r.service.breathing.running, true);
  } finally {
    await r.cleanup();
  }
});

test('a profile apply or reload re-pushes EffectInfo (onEffectInfoChanged → attach, method_12 → method_17)', async () => {
  const r = await rig();
  try {
    const content = JSON.parse(r.display.purify()) as { EffectInfo: { CurrEffect: unknown } };
    content.EffectInfo.CurrEffect = { Name: 'Static', Text: '恒亮模式', Value: 7 };
    let m = r.eneMark();
    await r.display.applyProfileContent(JSON.stringify(content));
    await r.service.settled();
    await flush();
    assert.equal(r.display.profile()!.EffectInfo!.CurrEffect.Name, 'Static');
    assert.deepEqual(writesOnly(r.eneSince(m)), expectedParameterSet(r), 'the applied EffectInfo on the ENE');
    assert.equal(r.mock!.state().groups[1]?.mode, 2);
    assert.equal(r.service.followVideo.state, 'stopped', 'FollowVideo left: capture stopped');
    // The store's onSwitched afterwards only re-evaluates the timers: nothing more on the wire.
    m = r.eneMark();
    r.themes.emitSwitched('apply');
    await flush();
    assert.deepEqual(writesOnly(r.eneSince(m)), []);

    m = r.eneMark();
    const reload = await r.display.reload();
    assert.equal(reload.IsSucc, true);
    await r.service.settled();
    await flush();
    assert.deepEqual(writesOnly(r.eneSince(m)), expectedParameterSet(r), 'PHL_ReloadData: the kept EffectInfo is sent again');
    assert.equal(r.notifier.named(NOTIFY_EFFECT).length, 0, 'no ENE change, no notification');
  } finally {
    await r.cleanup();
  }
});

test('an ENE that re-enumerates within ENE_LOST_GRACE_MS is re-opened without a DDC fallback; the capture session is kept', async () => {
  const r = await rig();
  try {
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS]);
    const usb = r.t.bundle.usb;
    usb.detach(r.eneInfo!);
    const info = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 14 }));
    r.display.setEneDevice(info);
    // The next frame upload finds the old handle dead.
    r.capture.frame(rgbaFrame(() => [1, 2, 3], 1));
    r.timers.advance(100);
    await flush();
    assert.equal(r.service.ene?.lost, true);
    assert.equal(r.service.followVideo.paused, true);
    assert.equal(r.service.followVideo.state, 'running');
    assert.deepEqual(r.capture.videoIntervals, [FOLLOW_VIDEO_PAUSED_CAPTURE_MS], 'the ENE away: the kept session slowed to 1 fps');
    const d = r.ddcMark();
    const m = r.eneMark();
    r.timers.advance(ENE_LOST_GRACE_MS);
    await r.service.settled();
    await flush();
    assert.equal(r.service.ene?.lost, false, 'the new enumeration is open');
    assert.equal(r.service.ene?.info.deviceAddress, 14);
    assert.equal(r.display.eneModel, '34M2C8600');
    assert.equal(r.notifier.named(NOTIFY_EFFECT).length, 0, 'no method_15/method_14 round trip');
    assert.deepEqual(r.ddcSince(d), [], 'no E2A019 write');
    assert.deepEqual(writesOnly(r.eneSince(m)).filter((x) => !x.startsWith('40 80 0000 E3')), USER_FOLLOW_VIDEO, 'the effect again');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS], 'no second portal dialog');
    assert.equal(r.capture.videoStops, 0);
    assert.equal(r.service.followVideo.paused, false);
    assert.deepEqual(r.capture.videoIntervals, [FOLLOW_VIDEO_PAUSED_CAPTURE_MS, NORMAL_MS], 'back: the tier interval, same session');
    r.capture.frame(rgbaFrame(() => [4, 5, 6], 2));
    r.timers.advance(100);
    await flush();
    assert.deepEqual([...r.mock!.state().frame.subarray(0, 3)], [4, 5, 6]);
  } finally {
    await r.cleanup();
  }
});

test('an ENE away longer than the grace: DDC fallback, the capture session is kept up to ENE_AWAY_CAPTURE_MS for its return', async () => {
  const r = await rig({ service: { awayCaptureMs: 60_000 } });
  try {
    const usb = r.t.bundle.usb;
    usb.detach(r.eneInfo!);
    r.capture.frame(rgbaFrame(() => [1, 1, 1], 1));
    r.timers.advance(100);
    await flush();
    r.timers.advance(ENE_LOST_GRACE_MS);
    await r.service.settled();
    await flush();
    assert.equal(r.display.eneModel, '', 'DDC fallback (method_15)');
    assert.equal(r.service.followVideo.state, 'running', 'kept, paused');
    assert.equal(r.service.followVideo.paused, true);
    // The monitor is back (standby over): a new enumeration, found by the next attach (USB change).
    const info = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 30 }));
    r.display.setEneDevice(info);
    await r.service.attach(r.display);
    await flush();
    assert.equal(r.display.eneModel, '34M2C8600');
    assert.equal(r.service.followVideo.paused, false);
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS], 'the same session');
    // Gone again, this time for good: after the away window the session ends.
    usb.detach(info);
    r.capture.frame(rgbaFrame(() => [2, 2, 2], 2));
    r.timers.advance(100);
    await flush();
    r.timers.advance(ENE_LOST_GRACE_MS);
    await r.service.settled();
    await flush();
    assert.equal(r.capture.videoStops, 0);
    r.timers.advance(60_000);
    await flush();
    assert.equal(r.capture.videoStops, 1);
    assert.equal(r.service.followVideo.state, 'stopped');
  } finally {
    await r.cleanup();
  }
});

test('an ENE back from standby gets its effect again after ENE_SETTLE_REAPPLY_MS (deviation 20), the group modes it ran logged; a re-enumeration within the grace does not', async () => {
  const { log, lines } = captureLogger();
  const r = await rig({ log, service: { awayCaptureMs: 60_000 } });
  try {
    assert.deepEqual(ENE_SETTLE_REAPPLY_MS, [3000, 10_000]);
    const usb = r.t.bundle.usb;
    usb.detach(r.eneInfo!);
    r.capture.frame(rgbaFrame(() => [1, 1, 1], 1));
    r.timers.advance(100);
    await flush();
    r.timers.advance(ENE_LOST_GRACE_MS);
    await r.service.settled();
    await flush();
    assert.equal(r.display.eneModel, '', 'away: DDC fallback');
    const info = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 31 }));
    r.display.setEneDevice(info);
    await r.service.attach(r.display);
    await flush();
    assert.equal(r.display.eneModel, '34M2C8600');
    // The monitor finishes starting up and puts its own effect on group 1.
    r.mock!.registers[0xe021] = EneMode.StaticMode;
    let m = r.eneMark();
    r.timers.advance(3000);
    await flush(10);
    assert.deepEqual(writesOnly(r.eneSince(m)).filter((x) => !x.startsWith('40 80 0000 E3')), USER_FOLLOW_VIDEO, 'the effect again');
    assert.equal(r.mock!.registers[0xe021], EneMode.UserDefine);
    assert.ok(lines.some((l) => l.text === 'ENE 3000 ms after its return: group modes 1, 14, 14 instead of 14; effect sent again'), 'the reset is logged');
    m = r.eneMark();
    r.timers.advance(7000);
    await flush(10);
    assert.deepEqual(writesOnly(r.eneSince(m)).filter((x) => !x.startsWith('40 80 0000 E3')), USER_FOLLOW_VIDEO, 'and once more');
    assert.ok(lines.some((l) => l.text === 'ENE 10000 ms after its return: group modes 14, 14, 14; effect sent again'));
    m = r.eneMark();
    r.timers.advance(30_000);
    await flush(10);
    assert.deepEqual(writesOnly(r.eneSince(m)).filter((x) => !x.startsWith('40 80 0000 E3')), [], 'nothing after that');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS], 'the same capture session throughout');
  } finally {
    await r.cleanup();
  }
});

test('an ENE back from a standby longer than ENE_AWAY_CAPTURE_MS still gets its effect again after ENE_SETTLE_REAPPLY_MS (2026-10-14)', async () => {
  const { log, lines } = captureLogger();
  const r = await rig({ log, service: { awayCaptureMs: 60_000 } });
  try {
    const usb = r.t.bundle.usb;
    usb.detach(r.eneInfo!);
    r.capture.frame(rgbaFrame(() => [1, 1, 1], 1));
    r.timers.advance(100);
    await flush();
    r.timers.advance(ENE_LOST_GRACE_MS);
    await r.service.settled();
    await flush();
    assert.equal(r.display.eneModel, '', 'away: DDC fallback');
    // The standby outlasts the away window: the kept capture session ends.
    r.timers.advance(60_000);
    await flush();
    assert.equal(r.service.followVideo.state, 'stopped');
    const info = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 32 }));
    r.display.setEneDevice(info);
    await r.service.attach(r.display);
    await flush();
    assert.equal(r.display.eneModel, '34M2C8600');
    // The monitor finishes starting up and puts its own effect on group 1.
    r.mock!.registers[0xe021] = EneMode.StaticMode;
    let m = r.eneMark();
    r.timers.advance(3000);
    await flush(10);
    assert.deepEqual(writesOnly(r.eneSince(m)).filter((x) => !x.startsWith('40 80 0000 E3')), USER_FOLLOW_VIDEO, 'the effect again');
    assert.equal(r.mock!.registers[0xe021], EneMode.UserDefine);
    assert.ok(lines.some((l) => l.text === 'ENE 3000 ms after its return: group modes 1, 14, 14 instead of 14; effect sent again'), 'the reset is logged');
    m = r.eneMark();
    r.timers.advance(7000);
    await flush(10);
    assert.deepEqual(writesOnly(r.eneSince(m)).filter((x) => !x.startsWith('40 80 0000 E3')), USER_FOLLOW_VIDEO, 'and once more');
    // A later attach without a loss in between (a profile apply) is no return.
    await r.service.attach(r.display);
    await flush();
    m = r.eneMark();
    r.timers.advance(30_000);
    await flush(10);
    assert.deepEqual(writesOnly(r.eneSince(m)).filter((x) => !x.startsWith('40 80 0000 E3')), [], 'nothing after that');
  } finally {
    await r.cleanup();
  }
});

test('a load identifies the ENE once: the first attach keeps the device checkEne opened for that display', async () => {
  // Found by the e2e walkthrough: the first attach() treated the display as a new one and closed the ENE that
  // the load's checkEne() (method_14) had just opened for it, so #syncDisplay opened and identified it again.
  const r = await rig();
  try {
    const probes = r.eneSince(0).filter((x) => x.startsWith('C0 81 0000 4000'));
    assert.equal(probes.length, 1, 'identified once by checkEne, kept by the first attach');
    assert.equal(r.service.display, r.display);
    assert.equal(r.mock!.state().hostControl, 4, 'the effect is pushed to the kept device');
    assert.deepEqual(writesOnly(r.eneSince(0)), USER_FOLLOW_VIDEO);
    // Only an attach of the display that owns the ENE keeps it: no display left → released as before.
    const ene = r.service.ene;
    assert.ok(ene);
    await r.service.attach(null);
    assert.equal(ene.closed, true, 'attach(null) still releases the ENE');
  } finally {
    await r.cleanup();
  }
});

test('checkEne (a reload holding the display queue) racing an attach: one probe, one device', async () => {
  const r = await rig();
  try {
    const usb = r.t.bundle.usb;
    usb.detach(r.eneInfo!);
    const info = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 17 }));
    r.display.setEneDevice(info);
    const m = r.eneMark();
    const [reload] = await Promise.all([r.display.reload(), r.service.attach(r.display), r.service.checkEne(r.display)]);
    assert.equal(reload.IsSucc, true);
    await r.service.settled();
    await flush();
    const probes = r.eneSince(m).filter((x) => x.startsWith('C0 81 0000 4000'));
    assert.equal(probes.length, 1, 'the new enumeration is identified once');
    assert.equal(r.service.ene?.info.deviceAddress, 17);
    assert.equal(r.display.eneModel, '34M2C8600');
    assert.equal(r.display.profile()!.ENEEffectEnable, true);
    assert.equal(r.mock!.state().hostControl, 4);
    assert.equal(r.notifier.named(NOTIFY_EFFECT).length, 0);
  } finally {
    await r.cleanup();
  }
});

test('an empty USB enumeration (libusb device list failed) does not drop a working ENE', async () => {
  const r = await rig();
  try {
    const usb = r.t.bundle.usb;
    const held = r.service.ene;
    const real = usb.list.bind(usb);
    let empty = 1;
    usb.list = async (filter) => (empty-- > 0 ? [] : real(filter));
    const m = r.eneMark();
    assert.equal(await r.service.checkEne(r.display), '34M2C8600');
    assert.equal(r.service.ene, held, 'kept');
    assert.deepEqual(writesOnly(r.eneSince(m)), [], 'no release (0x0023 ← 0)');
    assert.equal(r.display.profile()!.ENEEffectEnable, true);
  } finally {
    await r.cleanup();
  }
});

test('an ENE checked against another display (model mismatch) stays usable for its own display', async () => {
  const r = await rig();
  try {
    const other = { key: 'OTHER000001', monitorName: 'PHL 27M2N8500', ene: r.eneInfo } as unknown as DisplayDevice;
    assert.equal(await r.service.checkEne(other), '');
    assert.equal(await r.service.checkEne(other), '', 'the mismatch is remembered for that display');
    assert.equal(await r.service.checkEne(r.display), '34M2C8600', 'not rejected for its own display');
    assert.equal(r.service.ene?.modelName, '34M2C8600');
  } finally {
    await r.cleanup();
  }
});

test('Effect_RegionChange(Central) sends the Central sequence; RandomEnable/BgColor/Direction are stored and re-sent unchanged', async () => {
  const r = await rig();
  try {
    await r.call('Effect_Change', [100000, 7]);
    let m = r.eneMark();
    const reply = await r.call('Effect_RegionChange', [100000, 2]);
    assert.equal(reply.Tag.EffectDetail.CurRegion, 2);
    const writes = writesOnly(r.eneSince(m));
    assert.deepEqual(writes.slice(0, 7), [w(0x0023, 4), w(0xe021, 0), w(0xe041, 0), w(0xe020, 0), w(0xe040, 0), w(0xe02f, 1), w(0xe04f, 1)]);
    assert.equal(writes.length, 14);
    for (const [fn, args, check] of [
      ['Effect_RandomEnable', [true], (t: any) => t.EffectDetail.IsRandomColor === true],
      ['Effect_BgColorChange', [1, 2, 3], (t: any) => t.EffectDetail.BgRGB.B === 3],
      ['Effect_DirectionChange', [1], (t: any) => t.EffectDetail.CurDir === 1],
      ['Effect_RainbowEnable', [false], (t: any) => t.EffectDetail.IsRainbowColor === false],
    ] as const) {
      m = r.eneMark();
      const res = await r.call(fn, [100000, ...args]);
      assert.equal(res.err_code, 0, fn);
      assert.ok(check(res.Tag), fn);
      assert.equal(writesOnly(r.eneSince(m))[0], w(0x0023, 4), `${fn} re-sends ParameterSet (method_17)`);
    }
  } finally {
    await r.cleanup();
  }
});

test('FollowAudio: Effect_Change(2) → mode 10 (stored rainbow), audio capture, levels to E970..E972', async () => {
  const r = await rig();
  try {
    await r.call('Effect_Change', [100000, 2]);
    await flush();
    assert.equal(r.mock!.state().groups[1]?.mode, 10);
    assert.equal(r.capture.audioStarts, 1);
    assert.equal(r.service.followAudio.state, 'running');
    const m = r.eneMark();
    r.capture.level(77.7);
    await flush();
    assert.deepEqual(writesOnly(r.eneSince(m)), [w(0xe970, 77), w(0xe971, 77), w(0xe972, 77)]);
    const leds = await r.call('Effect_GetLEDs', [100000]);
    assert.equal(leds.err_code, 0, 'FollowAudio has a preview too');
    await r.call('Effect_Change', [100000, 7]);
    assert.equal(r.capture.audioStops, 1);
  } finally {
    await r.cleanup();
  }
});

test('Effect_Enable(false/true) with ENE: LEDOFF (0x0023 ← 0) and back; the timers follow; Tag is the flag', async () => {
  const r = await rig();
  try {
    let m = r.eneMark();
    let reply = await r.call('Effect_Enable', [100000, false]);
    assert.equal(reply.err_code, 0);
    assert.equal(reply.Tag, false);
    const off = writesOnly(r.eneSince(m));
    assert.equal(off[0], w(0x0023, 0));
    assert.equal(off[1], w(0xe021, 0));
    assert.equal(r.display.profile()!.EffectInfo!.EffectEnable, false);
    assert.equal(r.service.followVideo.state, 'stopped');
    assert.match(r.themes.contents.get('100000|PHL 34M2C8600')!, /"EffectEnable":false,"CurrEffect":\{"Name":"FollowVideo"/);
    m = r.eneMark();
    reply = await r.call('Effect_Enable', [100000, true]);
    assert.equal(reply.Tag, true);
    assert.deepEqual(writesOnly(r.eneSince(m)), USER_FOLLOW_VIDEO);
    assert.equal(r.service.followVideo.state, 'running');
  } finally {
    await r.cleanup();
  }
});

test('Effect_Reset with ENE: NotifyEffectSyncDevicesChange (raw Sync_Profile) first, then DisplayEffectInfo.Default (20-enum §6.3)', async () => {
  const r = await rig();
  try {
    const m = r.eneMark();
    const before = r.notifier.sent.length;
    const reply = await r.call('Effect_Reset', [100000]);
    assert.equal(reply.err_code, 0);
    const notes = r.notifier.sent.slice(before);
    assert.deepEqual(notes.map((n) => n.name), ['NotifyEffectSyncDevicesChange']);
    assert.equal(notes[0].json, '{"EffectDetailInfo":null,"SyncDevices":[]}', '20-backend-host-tail §2.5');
    const tag = serialize(reply.Tag, 'ui');
    assert.equal(sha256(tag), '341006d3282ac2e6986a94ba8878498107baa0c0f0516f9fe11da3baa36f41e8');
    assert.equal(tag, serialize(DisplayEffectInfo.default('34M2C8600'), 'ui'));
    const writes = writesOnly(r.eneSince(m));
    assert.equal(writes[1], w(0xe021, 0x02), 'Static rainbow');
    assert.ok(writes.includes(w(0xe980, 0, 0, 0xff)), 'blue');
    assert.equal(r.service.followVideo.state, 'stopped');
  } finally {
    await r.cleanup();
  }
});

test('light sync: in a group the detail follows the display; Effect_Enable(false) and Effect_Reset leave the group', async () => {
  const r = await rig();
  try {
    const member = { SyncStatus: true, Connect: true, EquipmentType: 1, DeviceType: 100000, ModelName: 'PHL 34M2C8600', ExtModel: null };
    const keyboard = { SyncStatus: true, Connect: true, EquipmentType: 2, DeviceType: 200000, ModelName: 'SPK8708', ExtModel: null };
    r.themes.sync = { EffectDetailInfo: null, SyncDevices: [member, keyboard] };
    await r.call('Effect_Change', [100000, 7]);
    const sync = r.themes.sync as any;
    assert.equal(sync.EffectDetailInfo.Effect.Name, 'Static', 'NotityEffectSync copied the display detail');
    await r.call('Effect_Enable', [100000, false]);
    assert.deepEqual((r.themes.sync as any).SyncDevices.map((d: any) => d.DeviceType), [200000], 'CancelEffectSync');
    r.themes.sync = { EffectDetailInfo: null, SyncDevices: [member, keyboard] };
    const before = r.notifier.sent.length;
    await r.call('Effect_Reset', [100000]);
    const note = r.notifier.sent.slice(before).find((n) => n.name === 'NotifyEffectSyncDevicesChange')!;
    assert.deepEqual((JSON.parse(note.json) as any).SyncDevices.map((d: any) => d.DeviceType), [200000], 'raw profile after RemoveAll');
  } finally {
    await r.cleanup();
  }
});

test('SyncEffect_GetData lists the display while its ENE drives an effect', async () => {
  const r = await rig();
  try {
    const reply = await r.call('SyncEffect_GetData');
    assert.equal(reply.err_code, 0);
    assert.deepEqual(reply.Tag.SyncDevices, [{ SyncStatus: false, Connect: true, EquipmentType: 1, DeviceType: 100000, ModelName: 'PHL 34M2C8600', ExtModel: null }]);
    const single = await r.call('SyncEffect_EnableDevice', [100000, JSON.stringify([{ DeviceType: 100000, ModelName: 'PHL 34M2C8600', ExtValue: '' }])]);
    assert.equal(single.err_code, 0);
    assert.equal(single.Tag.EffectDetailInfo.Effect.Name, 'FollowVideo');
    await r.call('Effect_Enable', [100000, false]);
    const off = await r.call('SyncEffect_EnableDevice', [100000, '[]']);
    assert.deepEqual([off.err_code, off.err_msg], [9, 'Input device=100000 EffectDetail is null'], 'EffectDetail requires the effect on');
  } finally {
    await r.cleanup();
  }
});

test('ENE unplugged: the next write finds it gone, after the grace period the display falls back to DDC (named + Item1..3 notification)', async () => {
  const r = await rig();
  try {
    const usb = r.t.bundle.usb;
    usb.detach(r.eneInfo!);
    const reply = await r.call('Effect_Change', [100000, 7]);
    assert.equal(reply.err_code, 0, 'the write failure is logged, not reported (vendor ParameterSet result ignored)');
    assert.equal(r.service.ene?.lost, true);
    assert.equal(r.service.followVideo.state, 'stopped');
    const d = r.ddcMark();
    r.timers.advance(2000);
    await r.service.settled();
    await flush();
    assert.equal(r.display.eneModel, '');
    assert.equal(r.display.profile()!.ENEEffectEnable, false);
    const notes = r.notifier.named(NOTIFY_EFFECT);
    assert.equal(notes.length, 1);
    const lost = JSON.parse(notes[0].json) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lost), ['ENEEnable', 'EffectInfo', 'ModuleAmbiglow', 'Item1', 'Item2', 'Item3']);
    assert.deepEqual([lost.Item1, lost.Item2, lost.Item3], [lost.ENEEnable, lost.EffectInfo, lost.ModuleAmbiglow]);
    assert.equal(lost.ENEEnable, false);
    assert.deepEqual(lost.ModuleAmbiglow, JSON.parse(serialize(r.display.profile()!.ModuleAmbiglow, 'ui')), 'the display\'s ModuleAmbiglow');
    assert.deepEqual(r.ddcSince(d), [setFrame(0xe2a019, 0)], 'method_15: Ambiglow off over DDC (the user had it off)');
    const effect = await r.call('Effect_Change', [100000, 3]);
    assert.deepEqual([effect.err_code, effect.err_msg], [9, 'Not Support ENE']);

    // Re-plugged (a new enumeration): the next attach finds it, reports it and pushes the effect again.
    const info = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 12 }));
    r.display.setEneDevice(info);
    const m = r.eneMark();
    await r.service.attach(r.display);
    await flush();
    assert.equal(r.display.eneModel, '34M2C8600');
    const plug = r.notifier.named(NOTIFY_EFFECT);
    assert.equal(plug.length, 2);
    const plugged = JSON.parse(plug[1].json) as Record<string, unknown>;
    assert.equal(plugged.ENEEnable, true);
    assert.equal(plugged.Item1, true);
    assert.deepEqual(plugged.Item2, plugged.EffectInfo);
    assert.equal(writesOnly(r.eneSince(m))[0], w(0x0023, 4));
    assert.equal(r.mock!.state().groups[1]?.mode, 2, 'the Static (rainbow) effect chosen while unplugged');
  } finally {
    await r.cleanup();
  }
});

test('an ENE of another model, or one the user may not open, is not used: DDC Ambiglow', async () => {
  const other = await rig({ ene: { modelName: '27M2N8500' } });
  try {
    assert.equal(other.display.eneModel, '');
    assert.equal(other.display.profile()!.ENEEffectEnable, false);
    assert.deepEqual(writesOnly(other.eneSince(0)), [], 'never written');
    assert.equal(other.service.ene, null);
  } finally {
    await other.cleanup();
  }
  const denied = await rig({ load: false });
  try {
    denied.t.bundle.usb.setOpenError(denied.eneInfo!, 'access');
    await denied.display.connect();
    await denied.display.ready();
    await denied.service.settled();
    assert.equal(denied.display.eneModel, '');
    assert.equal(denied.display.profile()!.ENEEffectEnable, false);
    // The user installs the udev rule and runs "udevadm trigger": the device does not re-enumerate, but a
    // permission failure is not remembered, so the next attach (reload, profile switch, USB change) uses it.
    denied.t.bundle.usb.setOpenError(denied.eneInfo!, null);
    await denied.service.attach(denied.display);
    await flush();
    assert.equal(denied.display.eneModel, '34M2C8600');
    assert.equal(denied.display.profile()!.ENEEffectEnable, true);
    assert.equal(denied.mock!.state().hostControl, 4);
  } finally {
    await denied.cleanup();
  }
});

test('stop() releases the LEDs to the monitor firmware (0x0023 ← 0) and stops the capture', async () => {
  const r = await rig();
  try {
    const m = r.eneMark();
    await r.service.stop();
    assert.deepEqual(writesOnly(r.eneSince(m)), [w(0x0023, 0)]);
    assert.equal(r.capture.videoStops, 1);
    assert.equal(r.service.ene, null);
  } finally {
    await r.cleanup();
  }
});

test('stop() does not wait for an attach queued behind a busy display; that attach opens and starts nothing', async () => {
  const r = await rig();
  try {
    let release!: () => void;
    const busy = r.display.exclusive(() => new Promise<void>((resolve) => (release = resolve))); // e.g. a 20 s load
    const attach = r.service.attach(r.display);
    await flush();
    const m = r.eneMark();
    const outcome = await Promise.race([
      r.service.stop().then(() => 'stopped'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 2000).unref()),
    ]);
    assert.equal(outcome, 'stopped');
    assert.deepEqual(writesOnly(r.eneSince(m)), [w(0x0023, 0)], 'LEDs handed back at once');
    assert.equal(r.capture.videoStops, 1);
    release();
    await busy;
    await attach;
    await flush();
    assert.equal(r.service.ene, null, 'nothing re-opened');
    assert.deepEqual(writesOnly(r.eneSince(m)), [w(0x0023, 0)]);
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS]);
    // A load after stop() asks checkEne: no probe, the last model is kept.
    assert.equal(await r.service.checkEne(r.display), '34M2C8600');
    assert.equal(r.service.ene, null);
  } finally {
    await r.cleanup();
  }
});

test('stop() while the capture start is pending (portal dialog open): withdrawn, the late answer is ignored', async () => {
  const r = await rig({ load: false });
  try {
    let answer!: () => void;
    r.capture.videoGate = new Promise<void>((resolve) => (answer = resolve));
    await r.display.connect();
    await r.display.ready();
    await r.service.settled();
    await flush();
    assert.equal(r.service.followVideo.state, 'starting');
    await r.service.stop();
    assert.equal(r.capture.videoStops, 1);
    answer();
    await flush();
    assert.equal(r.service.followVideo.state, 'stopped');
    assert.equal(r.capture.videoActive, false);
  } finally {
    await r.cleanup();
  }
});

/** The six segment writes of a 34M2C8600 frame (09 §7.3) as MockEneDevice.recentFrameWrites() lists them. */
const SIX_WRITES: Array<[number, number]> = [
  [0xe300, 9],
  [0xe309, 12],
  [0xe315, 12],
  [0xe321, 9],
  [0xe32a, 54],
  [0xe360, 42],
];

test('experimental frame burst (the "Fast LED upload" setting at start, or EVNIA_ENE_FRAME_BURST=1): announced once at startup; frames reach the MCU as one transfer', async () => {
  const { log, lines } = captureLogger('backend');
  const core = {
    log,
    notifier: new CapturingNotifier(),
    host: { serveDataDir: tmpdir(), resourcesDir: tmpdir() },
    events: new EventBus(),
    options: { noHardware: true },
  } as unknown as CoreServices;
  const fromSetting = createAmbiglowService(core, {}, { usb: null, eneFrameBurst: true });
  const off = createAmbiglowService(core, {}, { usb: null, eneFrameBurst: false });
  const byDefault = createAmbiglowService(core, {}, { usb: null }); // the test environment has no EVNIA_ENE_FRAME_BURST
  const forced = createAmbiglowService(core, {}, { usb: null, eneFrameBurst: false, eneFrameBurstForced: true });
  const announced = lines.filter((l) => l.text.includes('ENE frame burst'));
  assert.equal(announced.length, 2, lines.map((l) => l.text).join('\n'));
  assert.ok(announced.every((l) => l.level === 'warn'));
  assert.match(announced[0].text, /"Fast LED upload \(experimental\)"\): .*untick it on the Ambiglow page/);
  assert.match(announced[1].text, /EVNIA_ENE_FRAME_BURST=1, whatever the "Fast LED upload \(experimental\)" setting/);
  assert.deepEqual(fromSetting.eneFrameBurst, { setting: true, forcedByEnv: false, enabled: true });
  assert.deepEqual(off.eneFrameBurst, { setting: false, forcedByEnv: false, enabled: false });
  assert.deepEqual(byDefault.eneFrameBurst, { setting: false, forcedByEnv: false, enabled: false }, 'off by default');
  assert.deepEqual(forced.eneFrameBurst, { setting: false, forcedByEnv: true, enabled: true });

  const r = await rig({ service: { eneFrameBurst: true } });
  try {
    const m = r.eneMark();
    r.capture.frame(rgbaFrame(() => [10, 20, 30], 1));
    await flush();
    const writes = writesOnly(r.eneSince(m));
    assert.equal(writes.length, 1, 'one control transfer per frame');
    assert.ok(writes[0].startsWith('40 80 0000 E300 008A | 0A 14 1E'), writes[0]);
    assert.deepEqual([...r.mock!.state().frame.subarray(135, 138)], [10, 20, 30]);
    assert.deepEqual(r.mock!.violations, []);
  } finally {
    await r.cleanup();
  }
});

test('setEneFrameBurst (the "Fast LED upload" checkbox): six writes ↔ one transfer from the next frame, no capture restart, no ParameterSet; each change logged once', async () => {
  const { log, lines } = captureLogger('backend');
  const r = await rig({ log });
  try {
    const mock = r.mock!;
    const upload = async (colour: readonly [number, number, number], ts: number) => {
      const count = mock.frameWriteCount;
      const mark = r.eneMark();
      r.capture.frame(rgbaFrame(() => colour, ts));
      await flush();
      return { transfers: mock.frameWriteCount - count, recent: mock.recentFrameWrites(), writes: writesOnly(r.eneSince(mark)) };
    };
    assert.deepEqual(r.service.eneFrameBurst, { setting: false, forcedByEnv: false, enabled: false });
    let u = await upload([10, 20, 30], 1);
    assert.equal(u.transfers, 6, "off (the default): the vendor's six paced writes");
    assert.deepEqual(u.recent.slice(-6), SIX_WRITES);

    const settingLines = () => lines.filter((l) => l.text.includes('"Fast LED upload (experimental)"')).map((l) => l.text);
    r.service.setEneFrameBurst(true);
    r.service.setEneFrameBurst(true); // the same value again: nothing
    assert.equal(r.service.ene!.frameBurst, true, 'the ENE in use switches at once');
    u = await upload([11, 21, 31], 2);
    assert.equal(u.transfers, 1, 'the next frame is one transfer');
    assert.deepEqual(u.recent.at(-1), [0xe300, 138]);
    assert.equal(u.writes.length, 1, 'no ParameterSet');
    assert.deepEqual(lastLed(r), [11, 21, 31]);

    r.service.setEneFrameBurst(false);
    u = await upload([12, 22, 32], 3);
    assert.equal(u.transfers, 6, 'and back to the six writes');
    assert.deepEqual(u.recent.slice(-6), SIX_WRITES);
    assert.equal(u.writes.length, 6);
    assert.deepEqual(lastLed(r), [12, 22, 32]);

    assert.deepEqual(
      [r.capture.videoStarts, r.capture.videoIntervals, r.capture.videoStops, r.service.followVideo.state],
      [[NORMAL_MS], [], 0, 'running'],
      'the capture session is not touched',
    );
    const changes = settingLines();
    assert.equal(changes.length, 2, changes.join('\n'));
    assert.match(changes[0], /on: Follow video frames go to the ENE as one control transfer at 0xE300 from the next frame/);
    assert.match(changes[1], /off: Follow video frames use the six paced writes from the next frame/);

    // Not a boolean: refused (main validates too), nothing changes.
    r.service.setEneFrameBurst('yes' as unknown as boolean);
    assert.equal(r.service.eneFrameBurst.setting, false);
    assert.ok(lines.some((l) => l.level === 'warn' && l.text.includes('setEneFrameBurst: ignored a non-boolean value')));

    // An ENE opened later takes the setting: a re-plug of the ENE while it is on.
    r.service.setEneFrameBurst(true);
    r.t.bundle.usb.detach(r.eneInfo!);
    const again = r.t.bundle.usb.attach(mock.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 10 }));
    r.t.display.setEneDevice(again);
    await r.service.attach(r.display);
    await flush();
    assert.notEqual(r.service.ene, null);
    assert.equal(r.service.ene!.frameBurst, true, 'the re-opened ENE uses the burst');
    assert.deepEqual(mock.violations, []);
  } finally {
    await r.cleanup();
  }
});

test('setEneFrameBurst while the ENE is being opened (a replug, a monitor wake): the new device takes the setting as it stands when the open ends, both ways', async () => {
  for (const [initial, changed] of [
    [false, true],
    [true, false],
  ] as const) {
    const r = await rig({ load: false, service: { eneFrameBurst: initial } });
    try {
      const mock = r.mock!;
      // The checkbox changes during the open's first read of the MCU (EneDevice.open is still pending: no #ene yet).
      const read = mock.controlIn.bind(mock);
      let toggled = false;
      mock.controlIn = (setup, length) => {
        if (!toggled) {
          toggled = true;
          assert.equal(r.service.ene, null, 'the open is pending');
          r.service.setEneFrameBurst(changed);
        }
        return read(setup, length);
      };
      await r.display.connect();
      await r.display.ready();
      await r.service.settled();
      await flush();
      assert.ok(toggled, 'the setting changed during the open');
      assert.notEqual(r.service.ene, null);
      assert.deepEqual(r.service.eneFrameBurst, { setting: changed, forcedByEnv: false, enabled: changed });
      assert.equal(r.service.ene!.frameBurst, changed, `setting ${initial} → ${changed} during the open: the opened ENE follows it`);
      const count = mock.frameWriteCount;
      r.capture.frame(rgbaFrame(() => [40, 50, 60], 1));
      await flush();
      assert.equal(mock.frameWriteCount - count, changed ? 1 : 6, changed ? 'one transfer' : 'the six paced writes');
      assert.deepEqual(lastLed(r), [40, 50, 60]);
      assert.deepEqual(mock.violations, []);
    } finally {
      await r.cleanup();
    }
  }
});

test('EVNIA_ENE_FRAME_BURST=1 keeps the frame burst on whatever the setting (the checkbox is shown ticked and disabled)', async () => {
  const { log, lines } = captureLogger('backend');
  const r = await rig({ log, service: { eneFrameBurstForced: true } });
  try {
    const mock = r.mock!;
    const transfers = async (ts: number) => {
      const count = mock.frameWriteCount;
      r.capture.frame(rgbaFrame(() => [ts, ts, ts], ts));
      await flush();
      return mock.frameWriteCount - count;
    };
    assert.deepEqual(r.service.eneFrameBurst, { setting: false, forcedByEnv: true, enabled: true });
    assert.equal(await transfers(1), 1);
    r.service.setEneFrameBurst(true);
    r.service.setEneFrameBurst(false);
    assert.equal(await transfers(2), 1, 'still one transfer: the environment wins');
    assert.equal(r.service.ene!.frameBurst, true);
    const changes = lines.filter((l) => l.text.includes('the frame burst stays on (EVNIA_ENE_FRAME_BURST=1)'));
    assert.equal(changes.length, 2, 'both changes of the setting are logged, with the reason nothing changed');
  } finally {
    await r.cleanup();
  }
});

test('a burst the ENE refuses falls back to the six writes in the driver (logged); the "Fast LED upload" setting stays on and re-ticking tries again', async () => {
  const { log, lines } = captureLogger('backend');
  const r = await rig({ log, service: { eneFrameBurst: true } });
  try {
    const mock = r.mock!;
    // A firmware that stalls every EP0 data stage longer than one 64-byte packet (the vendor never sends one).
    const accept = mock.controlOut.bind(mock);
    let refuse = true;
    mock.controlOut = (setup, data) => {
      if (refuse && data.length > 64) throw new Error('EP0 data stage stalled');
      accept(setup, data);
    };
    for (let i = 1; i <= 3; i++) {
      r.capture.frame(rgbaFrame(() => [i, i, i], i));
      await flush();
    }
    assert.ok(lines.some((l) => l.level === 'warn' && l.text.includes('switched off, Follow video frames use the six paced writes')), lines.map((l) => l.text).join('\n'));
    assert.equal(r.service.ene!.frameBurst, false, 'the driver gave up');
    assert.deepEqual(r.service.eneFrameBurst, { setting: true, forcedByEnv: false, enabled: true }, 'the setting stays on');
    let count = mock.frameWriteCount;
    r.capture.frame(rgbaFrame(() => [4, 5, 6], 4));
    await flush();
    assert.equal(mock.frameWriteCount - count, 6);
    assert.deepEqual(lastLed(r), [4, 5, 6], 'the LEDs keep following the screen');

    // The user unticks and ticks it again (a firmware update, say): tried again.
    refuse = false;
    r.service.setEneFrameBurst(false);
    r.service.setEneFrameBurst(true);
    count = mock.frameWriteCount;
    r.capture.frame(rgbaFrame(() => [7, 8, 9], 5));
    await flush();
    assert.equal(mock.frameWriteCount - count, 1);
    assert.deepEqual(lastLed(r), [7, 8, 9]);
    assert.equal(r.service.ene!.lost, false);
  } finally {
    await r.cleanup();
  }
});

test('an ENE that resets after a failed burst (2026-10-29 log): the re-opened ENE gets the six writes, not another burst; re-ticking re-arms it', async () => {
  const { log, lines } = captureLogger('backend');
  const r = await rig({ log, service: { eneFrameBurst: true } });
  try {
    const mock = r.mock!;
    const usb = r.t.bundle.usb;
    // The burst fails with a transfer error and the controller drops off the bus right after it.
    const accept = mock.controlOut.bind(mock);
    let resets = true;
    mock.controlOut = (setup, data) => {
      if (resets && data.length > 64) {
        usb.detach(r.eneInfo!);
        throw new Error('LIBUSB_TRANSFER_ERROR');
      }
      accept(setup, data);
    };
    r.capture.frame(rgbaFrame(() => [1, 1, 1], 1));
    r.timers.advance(100);
    await flush();
    r.capture.frame(rgbaFrame(() => [2, 2, 2], 2));
    r.timers.advance(100);
    await flush();
    assert.equal(r.service.ene?.lost, true);
    assert.equal(r.service.ene?.lostAfterBurstFailure, true);
    assert.ok(lines.some((l) => l.level === 'warn' && l.text.includes('reset after a failed frame burst')), lines.map((l) => l.text).join('\n'));
    assert.deepEqual(r.service.eneFrameBurst, { setting: true, forcedByEnv: false, enabled: false }, 'the setting stays, the burst is off');

    // It comes back at a new address: opened without the burst.
    const info = usb.attach(mock.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 15 }));
    r.display.setEneDevice(info);
    r.timers.advance(ENE_LOST_GRACE_MS);
    await r.service.settled();
    await flush();
    assert.equal(r.service.ene?.lost, false);
    assert.equal(r.service.ene!.frameBurst, false);
    let count = mock.frameWriteCount;
    r.capture.frame(rgbaFrame(() => [3, 4, 5], 3));
    r.timers.advance(100);
    await flush();
    assert.equal(mock.frameWriteCount - count, 6, 'the six paced writes');
    assert.deepEqual(lastLed(r), [3, 4, 5]);
    assert.equal(r.service.ene!.lost, false, 'no second reset');

    // The user unticks and ticks it again: tried again.
    resets = false;
    r.service.setEneFrameBurst(false);
    r.service.setEneFrameBurst(true);
    assert.equal(r.service.ene!.frameBurst, true);
    count = mock.frameWriteCount;
    r.capture.frame(rgbaFrame(() => [6, 7, 8], 4));
    r.timers.advance(100);
    await flush();
    assert.equal(mock.frameWriteCount - count, 1);
    assert.deepEqual(lastLed(r), [6, 7, 8]);
  } finally {
    await r.cleanup();
  }
});

test('an ENE unplugged while its bursts succeed is not counted as a burst reset: the re-opened ENE keeps the burst', async () => {
  const r = await rig({ service: { eneFrameBurst: true } });
  try {
    const usb = r.t.bundle.usb;
    r.capture.frame(rgbaFrame(() => [1, 1, 1], 1));
    r.timers.advance(100);
    await flush();
    usb.detach(r.eneInfo!);
    r.capture.frame(rgbaFrame(() => [2, 2, 2], 2));
    r.timers.advance(100);
    await flush();
    assert.equal(r.service.ene?.lost, true);
    assert.equal(r.service.ene?.lostAfterBurstFailure, false);
    const info = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: 16 }));
    r.display.setEneDevice(info);
    r.timers.advance(ENE_LOST_GRACE_MS);
    await r.service.settled();
    await flush();
    assert.equal(r.service.ene?.lost, false);
    assert.equal(r.service.ene!.frameBurst, true);
    assert.deepEqual(r.service.eneFrameBurst, { setting: true, forcedByEnv: false, enabled: true });
  } finally {
    await r.cleanup();
  }
});

test('an ENE lost during a burst: the burst is switched off only when the ENE alone went away, twice; not when the monitor\'s hub went with it', async () => {
  const { log, lines } = captureLogger('backend');
  const r = await rig({ log, load: false, service: { eneFrameBurst: true } });
  try {
    const usb = r.t.bundle.usb;
    const hubSpec = { vendorId: 0x2109, productId: 0x2817, busNumber: 3, portNumbers: [2], deviceClass: 9, handler: r.mock! };
    let hub = usb.attach({ ...hubSpec, deviceAddress: 50 });
    assert.equal(await r.display.connect(), true);
    await r.display.ready();
    await r.service.settled();
    await flush();
    let ene = r.eneInfo!;
    let address = 60;
    let level = 1;
    const frame = async () => {
      r.capture.frame(rgbaFrame(() => [level, level, level], level++));
      r.timers.advance(100);
      await flush();
    };
    /** The bus drops the ENE (with its hub), a burst finds out, and it comes back at a new address. */
    const lose = async (withHub: boolean) => {
      await frame();
      usb.detach(ene);
      if (withHub) usb.detach(hub);
      await frame();
      assert.equal(r.service.ene?.lost, true);
      assert.equal(r.service.ene?.lostInBurst, true);
      if (withHub) hub = usb.attach({ ...hubSpec, deviceAddress: address++ });
      ene = usb.attach(r.mock!.spec({ busNumber: 3, portNumbers: [2, 1], deviceAddress: address++ }));
      r.display.setEneDevice(ene);
      r.timers.advance(ENE_LOST_GRACE_MS);
      await r.service.settled();
      await flush();
      assert.equal(r.service.ene?.lost, false);
    };

    await lose(true);
    await lose(true);
    await lose(true);
    assert.equal(r.service.ene!.frameBurst, true, 'the monitor went away, not the ENE');
    assert.equal(lines.filter((l) => l.text.includes('had gone away with it')).length, 3);

    await lose(false);
    assert.equal(r.service.ene!.frameBurst, true, 'once is no proof (a monitor wake does it too)');
    r.timers.advance(ENE_BURST_LOSS_WINDOW_MS);
    await flush();
    await lose(false);
    assert.equal(r.service.ene!.frameBurst, true, 'the first one is long ago');
    await lose(false);
    assert.equal(r.service.ene!.frameBurst, false);
    assert.deepEqual(r.service.eneFrameBurst, { setting: true, forcedByEnv: false, enabled: false });
    assert.equal(lines.filter((l) => l.level === 'warn' && l.text.includes('reset during a frame burst twice within 5 minutes')).length, 1);
    const count = r.mock!.frameWriteCount;
    await frame();
    assert.equal(r.mock!.frameWriteCount - count, 6, 'the six paced writes');
  } finally {
    await r.cleanup();
  }
});

test('setRemoteEffect (--ambiglow, main/ambiglow-remote.ts): Effect_Change/Effect_Enable as the page does them, the renderer told once per change', async () => {
  const r = await rig();
  try {
    assert.deepEqual(await r.service.remoteEffect(), { enabled: true, effect: 1 });
    assert.deepEqual(await r.service.setRemoteEffect({ effect: 7 }), { enabled: true, effect: 7 });
    assert.equal(r.service.followVideo.state, 'stopped');
    assert.equal(r.capture.videoStops, 1);
    const notes = r.notifier.named(NOTIFY_EFFECT);
    assert.equal(notes.length, 1);
    assert.equal((notes[0].tag as { ENEEnable: boolean }).ENEEnable, true);
    assert.equal((notes[0].tag as { EffectInfo: DisplayEffectInfo }).EffectInfo.CurrEffect.Value, 7);
    assert.match(r.themes.contents.get('100000|PHL 34M2C8600')!, /"CurrEffect":\{"Name":"Static","Text":"恒亮模式","Value":7\}/);

    assert.deepEqual(await r.service.setRemoteEffect({ enabled: false }), { enabled: false, effect: 7 });
    assert.deepEqual(await r.service.setRemoteEffect({ effect: 1, enabled: true }), { enabled: true, effect: 1 });
    assert.equal(r.service.followVideo.state, 'running');
    assert.deepEqual(r.capture.videoStarts, [NORMAL_MS, NORMAL_MS]);
    assert.equal(r.notifier.named(NOTIFY_EFFECT).length, 3);
    // The state already set: nothing sent, nobody told.
    const m = r.eneMark();
    assert.deepEqual(await r.service.setRemoteEffect({ effect: 1, enabled: true }), { enabled: true, effect: 1 });
    assert.deepEqual(writesOnly(r.eneSince(m)), []);
    assert.equal(r.notifier.named(NOTIFY_EFFECT).length, 3);
  } finally {
    await r.cleanup();
  }
});

test('remoteEffect / setRemoteEffect without an ENE (DDC-only): null, and a set throws without touching the monitor', async () => {
  const r = await rig({ ene: false });
  try {
    assert.equal(await r.service.remoteEffect(), null);
    const m = r.ddcMark();
    await assert.rejects(r.service.setRemoteEffect({ effect: 1 }), /no display with an Ambiglow controller/);
    assert.deepEqual(r.ddcSince(m), []);
  } finally {
    await r.cleanup();
  }
});
