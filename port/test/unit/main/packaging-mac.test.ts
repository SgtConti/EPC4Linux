// The macOS build's helpers (scripts/lib/icns.ts, macho.ts, zip.ts, mac-package.ts).

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { icnsElements, icnsFromPngs } from '../../../scripts/lib/icns.ts';
import { macArchiveFolder, macArchiveName, macArchLabel, macCpuType, macVersions } from '../../../scripts/lib/mac-package.ts';
import { CPU_TYPE_ARM64, CPU_TYPE_X86_64, CS_ADHOC, CS_LINKER_SIGNED, cpuName, machoSlices, rehashCode, sliceSignature, verifyCodeHashes } from '../../../scripts/lib/macho.ts';
import { dosDateTime, readZipDirectory, ZipWriter } from '../../../scripts/lib/zip.ts';

/** A PNG header with the given size (IHDR only: enough for the writers, which do not decode). */
function png(size: number, height = size): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(size, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

test('macOS versions: the port revision as -mac.<n>, an all-numeric CFBundleVersion', () => {
  assert.deepEqual(macVersions('1.13.0-linux.10'), { display: '1.13.0-mac.10', bundle: '1.13.0.10' });
  assert.throws(() => macVersions('1.13.0'), /not <x.y.z>-linux.<n>/);
  assert.equal(macArchiveName('1.13.0-mac.10', 'arm64'), 'evnia-precision-center-offline-1.13.0-mac.10-arm64.zip');
  assert.equal(macArchiveFolder('Evnia Precision Center Offline', '1.13.0-mac.10'), 'Evnia Precision Center Offline 1.13.0-mac.10');
  assert.equal(macCpuType('arm64'), CPU_TYPE_ARM64);
  assert.equal(macCpuType('x64'), CPU_TYPE_X86_64);
  assert.equal(macArchLabel('x64'), 'Intel');
});

test('.icns of PNG images: one element per icns size, others and duplicates skipped', () => {
  const icns = icnsFromPngs([png(16), png(28), png(64), png(16), png(32, 16)]);
  assert.equal(icns.toString('latin1', 0, 4), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  assert.deepEqual(icnsElements(icns), [
    { type: 'icp4', length: 33 },
    { type: 'icp6', length: 33 },
  ]);
  assert.deepEqual(icns.subarray(16, 16 + 33), png(16));
  assert.throws(() => icnsFromPngs([png(28)]), /no square PNG/);
  assert.throws(() => icnsElements(Buffer.from('icns\0\0\0\x09x')), /not an icns|truncated/);
});

// ───────────── Mach-O ─────────────

const PAGE = 4096;

/**
 * A thin 64-bit Mach-O with one load command (LC_CODE_SIGNATURE) and `pages` pages of code, signed like the linker
 * does (ad-hoc, SHA-256 page hashes); `cms` adds a non-empty CMS blob as a certificate signature would.
 */
function machO(o: { pages?: number; signed?: boolean; cms?: boolean; cputype?: number } = {}): Buffer {
  const pages = o.pages ?? 3;
  const codeLimit = pages * PAGE;
  const ident = Buffer.from('test.binary\0', 'latin1');
  const cdHeader = 44;
  const hashOffset = cdHeader + ident.length;
  const cdLength = hashOffset + pages * 32;
  const cmsLength = o.cms ? 16 : 0;
  const count = o.cms ? 2 : 1;
  const superHeader = 12 + count * 8;
  const sigLength = superHeader + cdLength + cmsLength;
  const file = Buffer.alloc(codeLimit + (o.signed === false ? 0 : sigLength));
  randomBytes(codeLimit - 48).copy(file, 48);
  file.writeUInt32LE(0xfeedfacf, 0);
  file.writeUInt32LE(o.cputype ?? CPU_TYPE_ARM64, 4);
  file.writeUInt32LE(0x2, 12); // MH_EXECUTE
  if (o.signed === false) return file;
  file.writeUInt32LE(1, 16); // ncmds
  file.writeUInt32LE(16, 20); // sizeofcmds
  file.writeUInt32LE(0x1d, 32); // LC_CODE_SIGNATURE
  file.writeUInt32LE(16, 36);
  file.writeUInt32LE(codeLimit, 40);
  file.writeUInt32LE(sigLength, 44);
  const s = codeLimit;
  file.writeUInt32BE(0xfade0cc0, s);
  file.writeUInt32BE(sigLength, s + 4);
  file.writeUInt32BE(count, s + 8);
  file.writeUInt32BE(0, s + 12); // CSSLOT_CODEDIRECTORY
  file.writeUInt32BE(superHeader, s + 16);
  if (o.cms) {
    file.writeUInt32BE(0x10000, s + 20); // CSSLOT_SIGNATURESLOT
    file.writeUInt32BE(superHeader + cdLength, s + 24);
    file.writeUInt32BE(0xfade0b01, s + superHeader + cdLength);
    file.writeUInt32BE(cmsLength, s + superHeader + cdLength + 4);
  }
  const cd = s + superHeader;
  file.writeUInt32BE(0xfade0c02, cd);
  file.writeUInt32BE(cdLength, cd + 4);
  file.writeUInt32BE(0x20100, cd + 8);
  file.writeUInt32BE(CS_ADHOC | CS_LINKER_SIGNED, cd + 12);
  file.writeUInt32BE(hashOffset, cd + 16);
  file.writeUInt32BE(cdHeader, cd + 20);
  file.writeUInt32BE(0, cd + 24);
  file.writeUInt32BE(pages, cd + 28);
  file.writeUInt32BE(codeLimit, cd + 32);
  file[cd + 36] = 32;
  file[cd + 37] = 2; // SHA-256
  file[cd + 39] = 12; // 4096
  ident.copy(file, cd + cdHeader);
  for (let i = 0; i < pages; i++) createHash('sha256').update(file.subarray(i * PAGE, (i + 1) * PAGE)).digest().copy(file, cd + hashOffset + i * 32);
  return file;
}

/** A fat (universal) file of the given thin files. */
function fat(...thin: Buffer[]): Buffer {
  const header = Buffer.alloc(PAGE);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(thin.length, 4);
  let offset = PAGE;
  thin.forEach((t, i) => {
    header.writeUInt32BE(t.readUInt32LE(4), 8 + i * 20);
    header.writeUInt32BE(offset, 8 + i * 20 + 8);
    header.writeUInt32BE(t.length, 8 + i * 20 + 12);
    header.writeUInt32BE(12, 8 + i * 20 + 16);
    offset += Math.ceil(t.length / PAGE) * PAGE;
  });
  const parts: Buffer[] = [header];
  for (const t of thin) parts.push(t, Buffer.alloc(Math.ceil(t.length / PAGE) * PAGE - t.length));
  return Buffer.concat(parts);
}

test('Mach-O: a linker signature verifies; a changed page fails until rehashCode rewrites its hash', () => {
  const file = machO();
  assert.deepEqual(machoSlices(file), [{ offset: 0, size: file.length, cputype: CPU_TYPE_ARM64 }]);
  const sig = sliceSignature(file, machoSlices(file)[0]);
  assert.equal(sig?.codeDirectories.length, 1);
  assert.equal(sig?.codeDirectories[0].pageSize, PAGE);
  assert.equal(sig?.cms, false);
  assert.deepEqual(verifyCodeHashes(file), [{ cpu: 'arm64', signed: true, badPages: 0, flags: CS_ADHOC | CS_LINKER_SIGNED }]);
  file[PAGE + 100] ^= 0xff; // a fuse byte in the second page
  assert.equal(verifyCodeHashes(file)[0].badPages, 1);
  assert.equal(rehashCode(file), 1);
  assert.equal(verifyCodeHashes(file)[0].badPages, 0);
  assert.equal(rehashCode(file), 0, 'nothing left to update');
});

test('Mach-O: unsigned slices are left alone, a certificate signature is refused, fat files are read per slice', () => {
  const unsigned = machO({ signed: false, cputype: CPU_TYPE_X86_64 });
  assert.deepEqual(verifyCodeHashes(unsigned), [{ cpu: 'x86_64', signed: false, badPages: 0, flags: 0 }]);
  assert.equal(rehashCode(unsigned), 0);
  assert.throws(() => rehashCode(machO({ cms: true })), /certificate/);
  const universal = fat(machO({ signed: false, cputype: CPU_TYPE_X86_64 }), machO({ pages: 2 }));
  assert.deepEqual(machoSlices(universal).map((s) => cpuName(s.cputype)), ['x86_64', 'arm64']);
  const arm = machoSlices(universal)[1];
  universal[arm.offset + 200] ^= 1;
  assert.deepEqual(verifyCodeHashes(universal).map((s) => [s.cpu, s.signed, s.badPages]), [['x86_64', false, 0], ['arm64', true, 1]]);
  assert.equal(rehashCode(universal), 1);
  assert.equal(verifyCodeHashes(universal)[1].badPages, 0);
  assert.deepEqual(machoSlices(Buffer.from('not a binary at all, just text')), []);
  assert.throws(() => rehashCode(Buffer.alloc(64)), /not a 64-bit Mach-O/);
});

// ───────────── zip ─────────────

test('zip: MS-DOS date and time in local time', () => {
  assert.deepEqual(dosDateTime(new Date(2026, 10, 28, 14, 49, 31)), { date: ((2026 - 1980) << 9) | (11 << 5) | 28, time: (14 << 11) | (49 << 5) | 15 });
  assert.equal(dosDateTime(new Date(1970, 0, 1)).date >> 9, 0, 'clamped to 1980');
});

test('zip: directories, deflated and stored files and symlinks keep their kind, mode and content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evnia-zip-'));
  try {
    const out = join(dir, 'test.zip');
    const text = Buffer.from('#!/bin/sh\necho hello\n'.repeat(50));
    const noise = randomBytes(5000);
    const mtime = new Date(2026, 0, 2, 3, 4, 6);
    const zip = await ZipWriter.create(out);
    await zip.add({ name: 'A.app', kind: 'dir', mode: 0o755, mtime });
    await zip.add({ name: 'A.app/Contents/MacOS/A', kind: 'file', mode: 0o755, mtime, data: text });
    await zip.add({ name: 'A.app/Contents/Resources/blob.bin', kind: 'file', mode: 0o644, mtime, data: noise });
    await zip.add({ name: 'A.app/Contents/Frameworks/F.framework/F', kind: 'symlink', mode: 0o755, mtime, data: Buffer.from('Versions/Current/F') });
    await zip.add({ name: 'A.app/empty', kind: 'file', mode: 0o600, mtime });
    await assert.rejects(zip.add({ name: '../evil', kind: 'file', mode: 0o644, mtime }), /unsafe/);
    assert.deepEqual(await zip.finish(), { entries: 5, bytes: readFileSync(out).length });

    const bytes = readFileSync(out);
    const entries = readZipDirectory(bytes);
    assert.deepEqual(
      entries.map((e) => [e.name, e.kind, e.mode.toString(8), e.method]),
      [
        ['A.app', 'dir', '755', 0],
        ['A.app/Contents/MacOS/A', 'file', '755', 8],
        ['A.app/Contents/Resources/blob.bin', 'file', '644', 0],
        ['A.app/Contents/Frameworks/F.framework/F', 'symlink', '755', 0],
        ['A.app/empty', 'file', '600', 0],
      ],
    );
    const content = (i: number) => {
      const e = entries[i];
      const at = e.localOffset;
      assert.equal(bytes.readUInt32LE(at), 0x04034b50);
      const data = bytes.subarray(at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28)).subarray(0, e.compressedSize);
      const raw = e.method === 8 ? inflateRawSync(data) : data;
      assert.equal(raw.length, e.size);
      assert.equal(crc32(raw), e.crc);
      return raw;
    };
    assert.deepEqual(content(1), text);
    assert.ok(entries[1].compressedSize < text.length);
    assert.deepEqual(content(2), noise);
    assert.equal(content(3).toString(), 'Versions/Current/F');
    assert.equal(content(4).length, 0);
    // version made by: Unix
    const central = bytes.readUInt32LE(bytes.length - 22 + 16);
    assert.equal(bytes.readUInt16LE(central + 4) >> 8, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
