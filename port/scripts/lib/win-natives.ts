// Native packages the Windows build needs but a Linux `npm ci` does not install (scripts/package-win.mjs).
//
// koffi 3 ships its binaries as per-platform optional dependencies, and npm installs only the build host's
// (@koromix/koffi-linux-x64). The Windows one, @koromix/koffi-win32-x64, is fetched from the URL that package-lock.json
// records for it and accepted only with the lockfile's integrity hash, so it is exactly what `npm ci` installs on
// Windows. It is cached in node_modules/.cache/evnia-win32/ (network once). `usb` needs nothing: its npm package
// carries the win32-x64 prebuild already.
//
// The tarball is read here (ustar, regular files below package/), not by an external tar, and every name is checked
// before anything is written.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { gunzipSync } from 'node:zlib';

export interface LockedPackage {
  name: string;
  version: string;
  resolved: string;
  integrity: string;
}

/** The lockfile entry of `node_modules/<name>`; throws when it is missing or lacks resolved/integrity. */
export function lockedPackage(lock: { packages?: Record<string, { version?: string; resolved?: string; integrity?: string }> }, name: string): LockedPackage {
  const entry = lock.packages?.[`node_modules/${name}`];
  if (!entry?.version || !entry.resolved || !entry.integrity) throw new Error(`package-lock.json has no resolved, integrity-pinned entry for ${name}`);
  return { name, version: entry.version, resolved: entry.resolved, integrity: entry.integrity };
}

/** Whether `data` matches an SRI value ("sha512-<base64>", or several separated by spaces: any strong one). */
export function matchesIntegrity(data: Uint8Array, integrity: string): boolean {
  const candidates = integrity.split(/\s+/).filter(Boolean);
  const strong = candidates.filter((c) => /^sha(256|384|512)-/.test(c));
  if (strong.length === 0) return false;
  return strong.some((c) => {
    const [alg, expected] = [c.slice(0, c.indexOf('-')), c.slice(c.indexOf('-') + 1)];
    return createHash(alg).update(data).digest('base64') === expected;
  });
}

/** The regular files of an npm tarball below `package/`, keyed by their path without that prefix. */
export function readNpmTarball(tgz: Uint8Array): Map<string, Buffer> {
  const tar = gunzipSync(tgz);
  const files = new Map<string, Buffer>();
  const text = (start: number, length: number) => tar.toString('utf8', start, start + length).replace(/\0.*$/s, '');
  let longName: string | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(text(at + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 0x30);
    const prefix = text(at + 345, 155);
    let name = longName ?? (prefix ? `${prefix}/${text(at, 100)}` : text(at, 100));
    longName = null;
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      // pax extended header: only its path record matters (long file names)
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      if (path) longName = path[1];
      continue;
    }
    if (type === 'g' || type === '5') continue;
    if (type !== '0' && type !== '\0') throw new Error(`unexpected tar entry type ${JSON.stringify(type)} for ${name}`);
    name = posix.normalize(name);
    if (!name.startsWith('package/') || name.split('/').includes('..') || posix.isAbsolute(name)) throw new Error(`unsafe tar entry ${JSON.stringify(name)}`);
    files.set(name.slice('package/'.length), Buffer.from(body));
  }
  return files;
}

export interface FetchOptions {
  /** Cache directory (node_modules/.cache/evnia-win32). */
  cacheDir: string;
  log: (msg: string) => void;
  fetchImpl?: typeof fetch;
}

/** The tarball of a locked package: from the cache when it still matches, else downloaded and cached. */
export async function lockedTarball(pkg: LockedPackage, o: FetchOptions): Promise<Uint8Array> {
  const file = join(o.cacheDir, `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`);
  if (existsSync(file)) {
    const cached = readFileSync(file);
    if (matchesIntegrity(cached, pkg.integrity)) return cached;
    o.log(`${file} does not match the lockfile's integrity; downloading it again`);
  }
  o.log(`fetching ${pkg.name}@${pkg.version} from ${pkg.resolved}`);
  const res = await (o.fetchImpl ?? fetch)(pkg.resolved);
  if (!res.ok) throw new Error(`${pkg.resolved}: HTTP ${res.status}`);
  const data = new Uint8Array(await res.arrayBuffer());
  if (!matchesIntegrity(data, pkg.integrity)) throw new Error(`${pkg.resolved} does not match the integrity in package-lock.json`);
  await mkdir(o.cacheDir, { recursive: true });
  await writeFile(file, data);
  return data;
}

/**
 * Write a locked package's files into `<nodeModules>/<name>`, replacing what is there. `keep` filters the files by
 * their path in the package (for example to leave out import libraries).
 */
export async function installLockedPackage(pkg: LockedPackage, nodeModules: string, o: FetchOptions & { keep?: (path: string) => boolean }): Promise<string[]> {
  const files = readNpmTarball(await lockedTarball(pkg, o));
  const meta = files.get('package.json');
  if (!meta) throw new Error(`${pkg.name}@${pkg.version}: no package.json in the tarball`);
  const manifest = JSON.parse(meta.toString('utf8')) as { name?: string; version?: string };
  if (manifest.name !== pkg.name || manifest.version !== pkg.version) {
    throw new Error(`${pkg.resolved} holds ${manifest.name}@${manifest.version}, not ${pkg.name}@${pkg.version}`);
  }
  const dest = join(nodeModules, ...pkg.name.split('/'));
  await rm(dest, { recursive: true, force: true });
  const written: string[] = [];
  for (const [path, data] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (o.keep && !o.keep(path)) continue;
    const target = join(dest, ...path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    written.push(path);
  }
  return written;
}

/** package-lock.json of the port. */
export async function readLockfile(portDir: string): Promise<Parameters<typeof lockedPackage>[0]> {
  return JSON.parse(await readFile(join(portDir, 'package-lock.json'), 'utf8')) as Parameters<typeof lockedPackage>[0];
}
