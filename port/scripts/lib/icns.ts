// A macOS .icns of PNG images (scripts/package-mac.mjs), from the vendor's favicons as scripts/lib/ico.ts makes the .ico.
//
// Layout (Apple's IconFamily): "icns", the file's length (u32 big-endian), then one element per image: its OSType, the
// element's length including this 8-byte header, and the PNG data. Since Mac OS X 10.7 every element type below holds
// PNG data; each type stands for one pixel size.

import { pngDimensions } from './ico.ts';

/** The element type of each square size (1x types; macOS picks the closest size and scales it). */
export const ICNS_TYPES: Readonly<Record<number, string>> = Object.freeze({
  16: 'icp4',
  32: 'icp5',
  64: 'icp6',
  128: 'ic07',
  256: 'ic08',
  512: 'ic09',
  1024: 'ic10',
});

/** One .icns of square PNGs whose sizes have an element type (others are skipped); throws when none is left. */
export function icnsFromPngs(pngs: readonly Uint8Array[]): Buffer {
  const elements: Buffer[] = [];
  const sizes = new Set<number>();
  for (const png of pngs) {
    const size = pngDimensions(png);
    if (!size || size.width !== size.height) continue;
    const type = ICNS_TYPES[size.width];
    if (!type || sizes.has(size.width)) continue;
    sizes.add(size.width);
    const header = Buffer.alloc(8);
    header.write(type, 0, 'latin1');
    header.writeUInt32BE(8 + png.length, 4);
    elements.push(header, Buffer.from(png));
  }
  if (sizes.size === 0) throw new Error('no square PNG of an icns size (16, 32, 64, 128, 256, 512, 1024 px)');
  const body = Buffer.concat(elements);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([head, body]);
}

/** The element types and data lengths of an .icns (tests and the build log). */
export function icnsElements(icns: Uint8Array): Array<{ type: string; length: number }> {
  const b = Buffer.from(icns.buffer, icns.byteOffset, icns.byteLength);
  if (b.length < 8 || b.toString('latin1', 0, 4) !== 'icns' || b.readUInt32BE(4) !== b.length) throw new Error('not an icns file');
  const out: Array<{ type: string; length: number }> = [];
  for (let at = 8; at < b.length; ) {
    if (at + 8 > b.length) throw new Error('truncated icns element');
    const length = b.readUInt32BE(at + 4);
    if (length < 8 || at + length > b.length) throw new Error('truncated icns element');
    out.push({ type: b.toString('latin1', at, at + 4), length: length - 8 });
    at += length;
  }
  return out;
}
