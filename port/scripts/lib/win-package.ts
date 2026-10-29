// Pure parts of scripts/package-win.mjs (the Windows installer build), unit-tested in test/unit/main/packaging-win.test.ts.

import { open } from 'node:fs/promises';

/**
 * The Windows build's version: the port's "1.13.0-linux.6" becomes "1.13.0-win.6" (the same port revision), and
 * the four-part version that version resources and NSIS need is "1.13.0.6".
 */
export function windowsVersions(version: string): { display: string; numeric: string } {
  const m = /^(\d+)\.(\d+)\.(\d+)-linux\.(\d+)$/.exec(version);
  if (!m) throw new Error(`package.json version ${JSON.stringify(version)} is not <x.y.z>-linux.<n>`);
  return { display: `${m[1]}.${m[2]}.${m[3]}-win.${m[4]}`, numeric: `${m[1]}.${m[2]}.${m[3]}.${m[4]}` };
}

/** IMAGE_FILE_MACHINE_AMD64. */
export const PE_MACHINE_X64 = 0x8664;

/** The COFF machine of a PE image (PE_MACHINE_X64 for x86-64) from its first bytes, or null when they are not one. */
export function peMachineOf(head: Uint8Array): number | null {
  const b = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (b.length < 64 || b.toString('latin1', 0, 2) !== 'MZ') return null;
  const pe = b.readUInt32LE(0x3c);
  if (pe + 6 > b.length || b.toString('latin1', pe, pe + 4) !== 'PE\0\0') return null;
  return b.readUInt16LE(pe + 4);
}

/** The first `length` bytes of a file. */
export async function readHead(path: string, length: number): Promise<Buffer> {
  const fh = await open(path, 'r');
  try {
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(length), 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** An NSIS string literal's content: "$" doubled (Windows file names cannot hold quotes). */
export function nsisString(s: string): string {
  return s.replace(/\$/g, '$$$$');
}

/**
 * The uninstaller's commands for an installed tree (paths relative to $INSTDIR, "/"-separated): Delete for every file,
 * then RMDir (never /r) for every folder, deepest first, so a folder is removed only once it is empty.
 */
export function uninstallCommands(files: readonly string[], dirs: readonly string[]): string[] {
  const win = (rel: string) => nsisString(rel.split('/').join('\\'));
  const depth = (rel: string) => rel.split('/').length;
  const ordered = [...dirs].sort((a, b) => depth(b) - depth(a) || (a < b ? 1 : a > b ? -1 : 0));
  return [...[...files].sort().map((f) => `Delete "$INSTDIR\\${win(f)}"`), ...ordered.map((d) => `RMDir "$INSTDIR\\${win(d)}"`)];
}
