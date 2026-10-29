// A Windows .ico made of PNG images (scripts/package-win.mjs: the executable's icon, through @electron/packager's
// resedit, and the installer's, through NSIS). Windows Vista and later, resedit and NSIS 3 read PNG-compressed icon
// entries, so the vendor's PNG icons go in unchanged, without decoding.
//
// Layout: ICONDIR {reserved 0, type 1, count}, then one 16-byte ICONDIRENTRY per image {width, height (0 = 256),
// colours 0, reserved 0, planes 1, bit count 32, byte size, offset}, then the PNG files.

/** Width and height from a PNG's IHDR chunk, null when `png` is not a PNG. */
export function pngDimensions(png: Uint8Array): { width: number; height: number } | null {
  const b = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (b.length < 24 || !b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** The .ico of these PNGs: square, 1..256 px, one per size, smallest first. Throws on anything else. */
export function icoFromPngs(pngs: readonly Uint8Array[]): Buffer {
  const images = pngs.map((png) => {
    const size = pngDimensions(png);
    if (!size) throw new Error('icon image is not a PNG');
    if (size.width !== size.height || size.width < 1 || size.width > 256) throw new Error(`icon image is ${size.width}x${size.height}; square, at most 256 px`);
    return { png, size: size.width };
  });
  if (images.length === 0) throw new Error('no icon images');
  images.sort((a, b) => a.size - b.size);
  for (let i = 1; i < images.length; i++) if (images[i].size === images[i - 1].size) throw new Error(`two ${images[i].size} px icon images`);
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ png, size }, i) => {
    const e = 6 + 16 * i;
    header.writeUInt8(size === 256 ? 0 : size, e);
    header.writeUInt8(size === 256 ? 0 : size, e + 1);
    header.writeUInt8(0, e + 2);
    header.writeUInt8(0, e + 3);
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(png.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((i) => Buffer.from(i.png.buffer, i.png.byteOffset, i.png.byteLength))]);
}
