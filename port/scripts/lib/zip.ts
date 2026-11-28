// A zip writer for the macOS build (scripts/package-mac.mjs) that keeps what an app bundle needs: Unix modes (the
// executables) and symbolic links (every framework's Versions/Current, Resources, … are links). Finder's Archive
// Utility and `ditto -x -k` restore both from the Unix "version made by" and the mode in the external attributes, as
// for Info-ZIP's `zip -y`. No zip binary is needed on the build host.
//
// Format: PKWARE APPNOTE 6.3 — local headers, then the central directory and its end record; deflate (method 8) when it
// saves space, else stored. No ZIP64: the archive and every entry stay below 4 GiB, and below 65535 entries (checked).
// readZipDirectory reads the central directory back (tests, and package-mac.mjs's check of the archive it wrote).

import { open, type FileHandle } from 'node:fs/promises';
import { crc32, deflateRawSync } from 'node:zlib';

export type ZipEntryKind = 'file' | 'dir' | 'symlink';

export interface ZipEntry {
  /** "/"-separated path inside the archive; a directory's without the trailing slash. */
  name: string;
  kind: ZipEntryKind;
  /** Permission bits (0o755, 0o644); the file type bits come from `kind`. */
  mode: number;
  mtime: Date;
  /** The file's content, or the symlink's target. */
  data?: Uint8Array;
}

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
/** Unix (3) in the high byte, APPNOTE 2.0 in the low byte. */
const VERSION_MADE_BY = (3 << 8) | 20;
/** General purpose bit 11: the names are UTF-8. */
const FLAG_UTF8 = 0x0800;
const MAX_32 = 0xffffffff;

/** MS-DOS date and time: local time, as Info-ZIP writes and Archive Utility reads it (2 s resolution; 1980-2107). */
export function dosDateTime(d: Date): { date: number; time: number } {
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
  };
}

function typeBits(kind: ZipEntryKind): number {
  return kind === 'dir' ? S_IFDIR : kind === 'symlink' ? S_IFLNK : S_IFREG;
}

export class ZipWriter {
  readonly #fh: FileHandle;
  readonly #central: Buffer[] = [];
  #offset = 0;
  #count = 0;

  private constructor(fh: FileHandle) {
    this.#fh = fh;
  }

  /** A new archive at `path` (replaced if it exists). */
  static async create(path: string): Promise<ZipWriter> {
    return new ZipWriter(await open(path, 'w'));
  }

  async add(entry: ZipEntry): Promise<void> {
    if (entry.name === '' || entry.name.startsWith('/') || entry.name.split('/').includes('..')) throw new Error(`unsafe zip entry name ${JSON.stringify(entry.name)}`);
    const name = Buffer.from(entry.kind === 'dir' ? `${entry.name}/` : entry.name, 'utf8');
    const raw = entry.kind === 'dir' ? Buffer.alloc(0) : Buffer.from(entry.data ?? new Uint8Array(0));
    const crc = crc32(raw);
    let method = 0;
    let body = raw;
    if (entry.kind === 'file' && raw.length > 0) {
      const deflated = deflateRawSync(raw);
      if (deflated.length < raw.length) {
        method = 8;
        body = deflated;
      }
    }
    if (raw.length > MAX_32 || this.#offset + 30 + name.length + body.length > MAX_32) throw new Error('zip archive would need ZIP64');
    if (this.#count === 0xffff) throw new Error('zip archive would need ZIP64 (65535 entries)');
    const { date, time } = dosDateTime(entry.mtime);
    const needed = method === 8 ? 20 : 10;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(needed, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(VERSION_MADE_BY, 4);
    central.writeUInt16LE(needed, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra (30), comment (32), disk (34), internal attributes (36): 0
    // external attributes: the Unix mode in the high half, the MS-DOS directory bit for directories
    central.writeUInt32LE((((typeBits(entry.kind) | (entry.mode & 0o7777)) << 16) | (entry.kind === 'dir' ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(this.#offset, 42);
    this.#central.push(central, name);

    await this.#write(Buffer.concat([local, name, body]));
    this.#count++;
  }

  /** Write the central directory and close the file. */
  async finish(): Promise<{ entries: number; bytes: number }> {
    const directory = Buffer.concat(this.#central);
    if (this.#offset + directory.length > MAX_32) throw new Error('zip archive would need ZIP64');
    const end = Buffer.alloc(22);
    end.writeUInt32LE(END_SIGNATURE, 0);
    end.writeUInt16LE(this.#count, 8);
    end.writeUInt16LE(this.#count, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(this.#offset, 16);
    const start = this.#offset;
    await this.#write(Buffer.concat([directory, end]));
    await this.#fh.close();
    return { entries: this.#count, bytes: start + directory.length + end.length };
  }

  /** Close without finishing (after a failure). */
  async abort(): Promise<void> {
    await this.#fh.close();
  }

  async #write(b: Buffer): Promise<void> {
    let done = 0;
    while (done < b.length) {
      const { bytesWritten } = await this.#fh.write(b, done, b.length - done, this.#offset + done);
      done += bytesWritten;
    }
    this.#offset += b.length;
  }
}

/** One entry of a central directory, as readZipDirectory returns it. */
export interface ZipDirectoryEntry {
  name: string;
  kind: ZipEntryKind;
  mode: number;
  method: number;
  size: number;
  compressedSize: number;
  crc: number;
  localOffset: number;
}

/** The central directory of a zip archive (no ZIP64, no archive comment search beyond 64 KiB). */
export function readZipDirectory(zip: Uint8Array): ZipDirectoryEntry[] {
  const b = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let at = b.length - 22; at >= Math.max(0, b.length - 22 - 0xffff); at--) {
    if (b.readUInt32LE(at) === END_SIGNATURE) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error('no end of central directory record');
  const count = b.readUInt16LE(end + 10);
  let at = b.readUInt32LE(end + 16);
  const out: ZipDirectoryEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw new Error(`bad central directory entry ${i}`);
    const nameLength = b.readUInt16LE(at + 28);
    const extraLength = b.readUInt16LE(at + 30);
    const commentLength = b.readUInt16LE(at + 32);
    const unix = b.readUInt32LE(at + 38) >>> 16;
    const type = unix & 0o170000;
    const raw = b.toString('utf8', at + 46, at + 46 + nameLength);
    out.push({
      name: raw.endsWith('/') ? raw.slice(0, -1) : raw,
      kind: type === S_IFDIR ? 'dir' : type === S_IFLNK ? 'symlink' : 'file',
      mode: unix & 0o7777,
      method: b.readUInt16LE(at + 10),
      crc: b.readUInt32LE(at + 16),
      compressedSize: b.readUInt32LE(at + 20),
      size: b.readUInt32LE(at + 24),
      localOffset: b.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}
