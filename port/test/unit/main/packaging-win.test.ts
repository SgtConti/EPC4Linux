// The Windows installer build's helpers (scripts/lib/ico.ts, win-natives.ts, win-package.ts).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { icoFromPngs, pngDimensions } from '../../../scripts/lib/ico.ts';
import { installLockedPackage, lockedPackage, matchesIntegrity, readNpmTarball } from '../../../scripts/lib/win-natives.ts';
import { nsisString, PE_MACHINE_X64, peMachineOf, uninstallCommands, windowsVersions } from '../../../scripts/lib/win-package.ts';

const PORT = join(import.meta.dirname, '..', '..', '..');

/** A PNG header with the given size (IHDR only: enough for the .ico writer, which does not decode). */
function png(size: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(size, 16);
  b.writeUInt32BE(size, 20);
  return b;
}

test('.ico of PNG images: directory sorted by size, 256 written as 0, data after the directory', () => {
  const ico = icoFromPngs([png(64), png(16), png(256), png(28)]);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 4);
  const entries = [0, 1, 2, 3].map((i) => ({ w: ico[6 + 16 * i], bits: ico.readUInt16LE(6 + 16 * i + 6), size: ico.readUInt32LE(6 + 16 * i + 8), offset: ico.readUInt32LE(6 + 16 * i + 12) }));
  assert.deepEqual(entries.map((e) => e.w), [16, 28, 64, 0]);
  assert.ok(entries.every((e) => e.bits === 32 && e.size === 33));
  assert.equal(entries[0].offset, 6 + 16 * 4);
  for (const e of entries) assert.deepEqual(pngDimensions(ico.subarray(e.offset, e.offset + e.size)), { width: e.w || 256, height: e.w || 256 });
  assert.throws(() => icoFromPngs([]), /no icon images/);
  assert.throws(() => icoFromPngs([png(16), png(16)]), /two 16 px/);
  assert.throws(() => icoFromPngs([png(512)]), /at most 256/);
  assert.throws(() => icoFromPngs([Buffer.from('GIF89a')]), /not a PNG/);
  const vendor = join(PORT, 'build', 'app', 'resources', 'favicon.png');
  try {
    assert.deepEqual(pngDimensions(readFileSync(vendor)), { width: 64, height: 64 }, 'the vendor icon of 1.13.0');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
});

/** A gzipped ustar archive of the given files (names below package/). */
function tarball(files: Record<string, string | Buffer>, extra: Array<{ name: string; type: string; body?: string }> = []): Buffer {
  const blocks: Buffer[] = [];
  const entry = (name: string, type: string, body: Buffer) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write(type, 156, 'latin1');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  };
  for (const e of extra) entry(e.name, e.type, Buffer.from(e.body ?? ''));
  for (const [name, body] of Object.entries(files)) entry(`package/${name}`, '0', Buffer.isBuffer(body) ? body : Buffer.from(body));
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const sri = (data: Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`;

test('npm tarballs: regular files below package/, pax long names, unsafe names refused', () => {
  const files = readNpmTarball(tarball({ 'package.json': '{}', 'win32_x64/koffi.node': Buffer.from('MZ') }, [{ name: 'pax', type: 'x', body: '27 path=package/long/name.js\n' }, { name: 'ignored', type: '0', body: 'x' }]));
  assert.deepEqual([...files.keys()].sort(), ['long/name.js', 'package.json', 'win32_x64/koffi.node']);
  assert.deepEqual(files.get('win32_x64/koffi.node'), Buffer.from('MZ'));
  assert.throws(() => readNpmTarball(tarball({ '../evil': 'x' })), /unsafe tar entry/);
  assert.throws(() => readNpmTarball(tarball({}, [{ name: 'other/x', type: '0', body: 'x' }])), /unsafe tar entry/);
  assert.throws(() => readNpmTarball(tarball({}, [{ name: 'package/link', type: '2' }])), /unexpected tar entry type/);
});

test('locked packages: resolved and integrity from package-lock.json; the koffi Windows binary is pinned there', () => {
  const lock = JSON.parse(readFileSync(join(PORT, 'package-lock.json'), 'utf8'));
  const koffi = lockedPackage(lock, '@koromix/koffi-win32-x64');
  assert.equal(koffi.version, JSON.parse(readFileSync(join(PORT, 'node_modules', 'koffi', 'package.json'), 'utf8')).version);
  assert.match(koffi.resolved, /^https:\/\/registry\.npmjs\.org\/@koromix\/koffi-win32-x64\/-\/koffi-win32-x64-/);
  assert.match(koffi.integrity, /^sha512-/);
  assert.throws(() => lockedPackage({ packages: {} }, 'x'), /no resolved, integrity-pinned entry/);
  const data = Buffer.from('payload');
  assert.equal(matchesIntegrity(data, sri(data)), true);
  assert.equal(matchesIntegrity(Buffer.from('other'), sri(data)), false);
  assert.equal(matchesIntegrity(data, `sha1-${createHash('sha1').update(data).digest('base64')}`), false, 'only strong hashes count');
});

test('installing a locked package: downloaded once, checked against the lockfile, cached, name and version verified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evnia-win-natives-'));
  try {
    const tgz = tarball({ 'package.json': JSON.stringify({ name: '@koromix/koffi-win32-x64', version: '3.3.1' }), 'index.js': 'x', 'win32_x64/koffi.node': 'MZ', 'win32_x64/koffi.lib': 'lib' });
    const pkg = { name: '@koromix/koffi-win32-x64', version: '3.3.1', resolved: 'https://registry.example/k.tgz', integrity: sri(tgz) };
    let fetches = 0;
    const fetchImpl = (async () => (fetches++, new Response(new Uint8Array(tgz)))) as unknown as typeof fetch;
    const o = { cacheDir: join(dir, 'cache'), log: () => undefined, fetchImpl, keep: (p: string) => !p.endsWith('.lib') };
    const written = await installLockedPackage(pkg, join(dir, 'node_modules'), o);
    assert.deepEqual(written, ['index.js', 'package.json', 'win32_x64/koffi.node']);
    assert.deepEqual(readdirSync(join(dir, 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64')), ['koffi.node']);
    await installLockedPackage(pkg, join(dir, 'node_modules'), o);
    assert.equal(fetches, 1, 'the cached tarball is used');
    await assert.rejects(installLockedPackage({ ...pkg, integrity: sri(Buffer.from('else')) }, join(dir, 'nm2'), o), /does not match the integrity/);
    const renamed = tarball({ 'package.json': JSON.stringify({ name: 'evil', version: '3.3.1' }) });
    await assert.rejects(installLockedPackage({ ...pkg, version: '9.9.9', integrity: sri(renamed) }, join(dir, 'nm3'), { ...o, fetchImpl: (async () => new Response(new Uint8Array(renamed))) as unknown as typeof fetch }), /holds evil@3\.3\.1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows versions: 1.13.0-linux.6 → 1.13.0-win.6, four-part 1.13.0.6', () => {
  assert.deepEqual(windowsVersions('1.13.0-linux.6'), { display: '1.13.0-win.6', numeric: '1.13.0.6' });
  assert.deepEqual(windowsVersions(JSON.parse(readFileSync(join(PORT, 'package.json'), 'utf8')).version).numeric.split('.').length, 4);
  assert.throws(() => windowsVersions('1.13.0'), /not <x\.y\.z>-linux\.<n>/);
});

test('PE machine check: x86-64 images only', () => {
  const pe = Buffer.alloc(256);
  pe.write('MZ', 0, 'latin1');
  pe.writeUInt32LE(0x80, 0x3c);
  pe.write('PE\0\0', 0x80, 'latin1');
  pe.writeUInt16LE(PE_MACHINE_X64, 0x84);
  assert.equal(peMachineOf(pe), PE_MACHINE_X64);
  pe.writeUInt16LE(0x14c, 0x84);
  assert.equal(peMachineOf(pe), 0x14c, 'x86');
  assert.equal(peMachineOf(Buffer.from([0x7f, 0x45, 0x4c, 0x46, ...new Array(80).fill(0)])), null, 'ELF');
  assert.equal(peMachineOf(Buffer.from('MZ')), null);
});

test("the uninstaller's file list: files, then folders deepest first, never recursive; $ escaped", () => {
  const lines = uninstallCommands(['resources/app.asar', 'evnia-precision-center.exe', 'locales/de.pak', 'a$b.txt'], ['locales', 'resources', 'resources/app.asar.unpacked', 'resources/app.asar.unpacked/node_modules']);
  assert.deepEqual(lines, [
    'Delete "$INSTDIR\\a$$b.txt"',
    'Delete "$INSTDIR\\evnia-precision-center.exe"',
    'Delete "$INSTDIR\\locales\\de.pak"',
    'Delete "$INSTDIR\\resources\\app.asar"',
    'RMDir "$INSTDIR\\resources\\app.asar.unpacked\\node_modules"',
    'RMDir "$INSTDIR\\resources\\app.asar.unpacked"',
    'RMDir "$INSTDIR\\resources"',
    'RMDir "$INSTDIR\\locales"',
  ]);
  assert.ok(lines.every((l) => !l.includes('/r')));
  assert.equal(nsisString('$PLUGINSDIR'), '$$PLUGINSDIR');
});
