#!/usr/bin/env node
// npm postinstall: corrects the exit crash of node-usb 2.18.0 under Electron in node_modules (Linux x64).
//
// The addon's ModuleData destructor deletes its HotPlugManager through the base class, which has no virtual
// destructor: the 16-byte object (operator new(0x10) in HotPlugManager::create) is freed with the size of the base,
// `operator delete(p, 8)`. glibc ignores that size. Electron's allocator (PartitionAlloc) checks it and stops the
// process, so every exit of the app ended in SIGTRAP during Node's environment teardown, with a core dump, after the
// app's own exit steps had run. The correction makes the call `operator delete(p, 16)`: the immediate of the
// `mov esi, 8` before it. Nothing else changes, and nothing but the exit runs that code.
//
// Only the exact binary of usb 2.18.0 is corrected (both hashes below). For another version see docs/port/MAINTAINING.md
// "Updating usb": does a minimal Electron app that loads it exit with code 0?
//
// Plain JavaScript for Node 20 and later: npm runs it with whatever Node installs the packages, before anything is built.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The usb version the hashes belong to. */
export const USB_ADDON_VERSION = '2.18.0';
/** The Linux x64 binary the .deb ships and a checkout loads, relative to the usb package. */
export const USB_ADDON_FILE = join('prebuilds', 'linux-x64', 'node.napi.glibc.node');
export const USB_ADDON_ORIGINAL_SHA256 = '6d49c433987f394e33af181bec4c1f921c9b71964cef0366b037f1668746bd96';
export const USB_ADDON_PATCHED_SHA256 = '95b61973420597438750705989d6f1e5c80a6ff34cd6a36a6361d491052f0391';
/** `mov esi, imm32` (be 08 00 00 00) before the sized delete. */
const PATCH_OFFSET = 0x14030;
const BEFORE = Buffer.from([0xbe, 0x08, 0x00, 0x00, 0x00]);
const AFTER = Buffer.from([0xbe, 0x10, 0x00, 0x00, 0x00]);

/** @typedef {'original' | 'patched' | 'unknown' | 'missing'} UsbAddonState */

/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * @param {string} usbDir the usb package's directory
 * @returns {UsbAddonState}
 */
export function usbAddonState(usbDir) {
  const file = join(usbDir, USB_ADDON_FILE);
  if (!existsSync(file)) return 'missing';
  const hash = sha256(readFileSync(file));
  if (hash === USB_ADDON_PATCHED_SHA256) return 'patched';
  return hash === USB_ADDON_ORIGINAL_SHA256 ? 'original' : 'unknown';
}

/**
 * Corrects the addon in `usbDir`; anything but the known original is left alone.
 * @param {string} usbDir
 * @returns {UsbAddonState} the state it was in
 */
export function patchUsbAddon(usbDir) {
  const state = usbAddonState(usbDir);
  if (state !== 'original') return state;
  const file = join(usbDir, USB_ADDON_FILE);
  const bytes = readFileSync(file);
  if (!bytes.subarray(PATCH_OFFSET, PATCH_OFFSET + BEFORE.length).equals(BEFORE)) throw new Error('unexpected instruction at the patch offset');
  AFTER.copy(bytes, PATCH_OFFSET);
  if (sha256(bytes) !== USB_ADDON_PATCHED_SHA256) throw new Error('the corrected addon has an unexpected hash');
  // A new file under the old name: a running process keeps the one it has mapped.
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, bytes, { mode: statSync(file).mode & 0o777 });
  renameSync(temp, file);
  return state;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const state = patchUsbAddon(join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'usb'));
  if (state === 'original') console.log(`usb ${USB_ADDON_VERSION}: exit crash under Electron corrected (one byte)`);
  else if (state === 'unknown') {
    console.warn(`usb: not the ${USB_ADDON_VERSION} binary the exit-crash correction was made for; left as it is (docs/port/MAINTAINING.md "Updating usb")`);
  }
}
