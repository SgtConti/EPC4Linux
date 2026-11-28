// Mach-O helpers of scripts/package-mac.mjs: the architecture of a binary, and its code signature's page hashes.
//
// Electron's macOS release is not signed as a bundle: each binary carries the ad-hoc signature the linker wrote (a
// CodeDirectory with one SHA-256 hash per 4 KiB page, flag CS_LINKER_SIGNED, no CMS signature, no hashes of Info.plist
// or resources). Apple silicon refuses to map a page whose hash does not match, so writing the fuses into
// "Electron Framework" (scripts/lib/fuses.ts) would make every launch die with "Code Signature Invalid". rehashCode
// recomputes the page hashes of a changed binary in place: the result is again a valid ad-hoc signature, of the same
// size and layout. Renaming the app and its helpers and editing their Info.plist need nothing, since a linker
// signature covers neither. A binary signed with a certificate (a non-empty CMS blob) is refused: changing it would
// need the key.
//
// Layouts: <mach-o/loader.h> (little-endian headers and load commands, LC_CODE_SIGNATURE), <mach-o/fat.h> (big-endian
// fat header), and the code signing blobs of xnu's osfmk/kern/cs_blobs.h (big-endian SuperBlob and CodeDirectory).

import { createHash } from 'node:crypto';

export const CPU_TYPE_X86_64 = 0x01000007;
export const CPU_TYPE_ARM64 = 0x0100000c;

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CSMAGIC_BLOBWRAPPER = 0xfade0b01;
/** CodeDirectory flags. */
export const CS_ADHOC = 0x2;
export const CS_LINKER_SIGNED = 0x20000;
const HASH_TYPES: Record<number, { algorithm: string; size: number }> = {
  1: { algorithm: 'sha1', size: 20 },
  2: { algorithm: 'sha256', size: 32 },
  3: { algorithm: 'sha256', size: 20 }, // CS_HASHTYPE_SHA256_TRUNCATED
  4: { algorithm: 'sha384', size: 48 },
};

/** One architecture of a Mach-O file: where it is in the file and its CPU type. */
export interface MachoSlice {
  offset: number;
  size: number;
  cputype: number;
}

/** "arm64", "x86_64" or the CPU type in hex. */
export function cpuName(cputype: number): string {
  return cputype === CPU_TYPE_ARM64 ? 'arm64' : cputype === CPU_TYPE_X86_64 ? 'x86_64' : `cpu 0x${cputype.toString(16)}`;
}

/** The 64-bit Mach-O slices of a thin or fat (universal) file; [] when it is neither. */
export function machoSlices(file: Uint8Array): MachoSlice[] {
  const b = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (b.length < 32) return [];
  if (b.readUInt32LE(0) === MH_MAGIC_64) return [{ offset: 0, size: b.length, cputype: b.readUInt32LE(4) }];
  if (b.readUInt32BE(0) !== FAT_MAGIC) return [];
  const count = b.readUInt32BE(4);
  // Java class files share the fat magic; they have a far larger second word.
  if (count === 0 || count > 16 || 8 + count * 20 > b.length) return [];
  const slices: MachoSlice[] = [];
  for (let i = 0; i < count; i++) {
    const at = 8 + i * 20;
    const offset = b.readUInt32BE(at + 8);
    const size = b.readUInt32BE(at + 12);
    if (offset + size > b.length || offset + 32 > b.length || b.readUInt32LE(offset) !== MH_MAGIC_64) continue;
    slices.push({ offset, size, cputype: b.readUInt32BE(at) });
  }
  return slices;
}

/** One CodeDirectory of a slice's signature (offsets absolute in the file). */
export interface CodeDirectory {
  offset: number;
  flags: number;
  hashType: number;
  hashSize: number;
  pageSize: number;
  hashOffset: number;
  nCodeSlots: number;
  codeLimit: number;
}

/** A slice's embedded signature: its CodeDirectories and whether it carries a CMS (certificate) signature. */
export interface SliceSignature {
  slice: MachoSlice;
  codeDirectories: CodeDirectory[];
  cms: boolean;
}

/** The embedded signature of a slice, or null when it has no LC_CODE_SIGNATURE. Throws on a malformed one. */
export function sliceSignature(file: Uint8Array, slice: MachoSlice): SliceSignature | null {
  const b = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const base = slice.offset;
  const ncmds = b.readUInt32LE(base + 16);
  let at = base + 32;
  let sig: { dataoff: number; datasize: number } | null = null;
  for (let i = 0; i < ncmds; i++) {
    if (at + 8 > base + slice.size) throw new Error('load commands run past the slice');
    const cmd = b.readUInt32LE(at);
    const size = b.readUInt32LE(at + 4);
    if (size < 8) throw new Error('malformed load command');
    if (cmd === LC_CODE_SIGNATURE) sig = { dataoff: b.readUInt32LE(at + 8), datasize: b.readUInt32LE(at + 12) };
    at += size;
  }
  if (!sig) return null;
  const start = base + sig.dataoff;
  if (sig.dataoff + sig.datasize > slice.size || b.readUInt32BE(start) !== CSMAGIC_EMBEDDED_SIGNATURE) throw new Error('no embedded signature at LC_CODE_SIGNATURE');
  const count = b.readUInt32BE(start + 8);
  const codeDirectories: CodeDirectory[] = [];
  let cms = false;
  for (let i = 0; i < count; i++) {
    const blob = start + b.readUInt32BE(start + 12 + i * 8 + 4);
    const magic = b.readUInt32BE(blob);
    const length = b.readUInt32BE(blob + 4);
    if (magic === CSMAGIC_BLOBWRAPPER) {
      // an ad-hoc signature by codesign carries an empty wrapper
      if (length > 8) cms = true;
      continue;
    }
    if (magic !== CSMAGIC_CODEDIRECTORY) continue;
    const version = b.readUInt32BE(blob + 8);
    let codeLimit = b.readUInt32BE(blob + 32);
    if (version >= 0x20300 && codeLimit === 0) codeLimit = Number(b.readBigUInt64BE(blob + 56));
    const hashType = b[blob + 37];
    const type = HASH_TYPES[hashType];
    if (!type || type.size !== b[blob + 36]) throw new Error(`unsupported code directory hash type ${hashType}`);
    codeDirectories.push({
      offset: blob,
      flags: b.readUInt32BE(blob + 12),
      hashType,
      hashSize: type.size,
      pageSize: b[blob + 39] === 0 ? 0 : 2 ** b[blob + 39],
      hashOffset: blob + b.readUInt32BE(blob + 16),
      nCodeSlots: b.readUInt32BE(blob + 28),
      codeLimit,
    });
  }
  return { slice, codeDirectories, cms };
}

function pageHash(b: Buffer, slice: MachoSlice, cd: CodeDirectory, i: number): Buffer {
  const pageSize = cd.pageSize === 0 ? cd.codeLimit : cd.pageSize;
  const from = slice.offset + i * pageSize;
  const to = slice.offset + Math.min(cd.codeLimit, (i + 1) * pageSize);
  return createHash(HASH_TYPES[cd.hashType].algorithm).update(b.subarray(from, to)).digest().subarray(0, cd.hashSize);
}

/** The pages whose hash does not match, per slice (empty: the signature holds). Unsigned slices are reported as such. */
export function verifyCodeHashes(file: Uint8Array): Array<{ cpu: string; signed: boolean; badPages: number; flags: number }> {
  const b = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  return machoSlices(file).map((slice) => {
    const sig = sliceSignature(file, slice);
    if (!sig || sig.codeDirectories.length === 0) return { cpu: cpuName(slice.cputype), signed: false, badPages: 0, flags: 0 };
    let bad = 0;
    for (const cd of sig.codeDirectories) {
      for (let i = 0; i < cd.nCodeSlots; i++) {
        const at = cd.hashOffset + i * cd.hashSize;
        if (!pageHash(b, slice, cd, i).equals(b.subarray(at, at + cd.hashSize))) bad++;
      }
    }
    return { cpu: cpuName(slice.cputype), signed: true, badPages: bad, flags: sig.codeDirectories[0].flags };
  });
}

/**
 * Recompute the page hashes of every signed slice in place (after the code changed, the size did not). Returns how many
 * hashes changed. An unsigned slice has nothing to keep valid and is left alone (Electron's x86_64 binaries are
 * unsigned, which Intel Macs accept). Throws for a signature with a CMS blob (a certificate signature).
 */
export function rehashCode(file: Uint8Array): number {
  const b = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const slices = machoSlices(file);
  if (slices.length === 0) throw new Error('not a 64-bit Mach-O file');
  let changed = 0;
  for (const slice of slices) {
    const sig = sliceSignature(file, slice);
    if (!sig || sig.codeDirectories.length === 0) continue;
    if (sig.cms) throw new Error(`${cpuName(slice.cputype)} slice is signed with a certificate; re-signing needs its key`);
    for (const cd of sig.codeDirectories) {
      for (let i = 0; i < cd.nCodeSlots; i++) {
        const at = cd.hashOffset + i * cd.hashSize;
        const hash = pageHash(b, slice, cd, i);
        if (hash.equals(b.subarray(at, at + cd.hashSize))) continue;
        hash.copy(b, at);
        changed++;
      }
    }
  }
  return changed;
}
