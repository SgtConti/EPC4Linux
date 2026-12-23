#!/usr/bin/env node
// npm run dist:mac — the macOS app of build/app, one zip per architecture:
// dist/evnia-precision-center-offline-<version>-{arm64,x64}.zip. Runs on the Linux build host (or the dev container)
// like dist:deb and dist:win; no Mac, no Xcode and no codesign are needed.
//
//   node scripts/package-mac.mjs [--arch arm64|x64|all] [--app <dir>] [--out <dir>] [--allow-missing-ui] [--electron-zip-dir <dir>]
//
// Network, once per architecture: Electron's darwin zip (checked against node_modules/electron/checksums.json, unless
// --electron-zip-dir names a directory that holds it) and @koromix/koffi-darwin-<arch> (the URL and integrity of
// package-lock.json). Both are cached in node_modules/.cache/evnia-darwin, inside the checkout.
//
// Per architecture:
// 1. stage       build/app + the production dependency closure of usb, koffi and ws, with only the darwin binaries
//                (usb's universal prebuild, the lockfile's koffi-darwin-<arch>), and package.json with the macOS name
//                and version
// 2. packager    @electron/packager darwin/<arch>: "Evnia Precision Center Offline.app" with its bundle id, the vendor
//                favicons as .icns (scripts/lib/icns.ts) and the Info.plist additions below; asar with every *.node and
//                the koffi/usb packages unpacked
// 3. fuses       the Linux build's fuses (scripts/lib/fuses.ts) in "Electron Framework", whose page hashes are then
//                recomputed (scripts/lib/macho.ts): Electron's binaries carry only the linker's ad-hoc signature,
//                which Apple silicon checks page by page
// 4. check       every Mach-O file has a slice of this architecture and a signature that holds for it (required on
//                arm64); every native module is there; no Linux ELF or Windows PE file is left in the tree
// 5. zip         the app, examples/mpv-ambiglow.lua and README.txt (packaging/mac) in one folder, with the bundle's
//                symlinks and modes (scripts/lib/zip.ts); the archive's directory is read back and checked

import { existsSync, readFileSync } from 'node:fs';
import { cp, lstat, mkdir, open, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { packager } from '@electron/packager';
import { describeFuses, fuseState, PACKAGED_FUSES, readFuseWire, setFuses } from './lib/fuses.ts';
import { icnsElements, icnsFromPngs } from './lib/icns.ts';
import { pngDimensions } from './lib/ico.ts';
import { MAC_ARCHS, macArchiveFolder, macArchiveName, macArchLabel, macCpuType, macVersions } from './lib/mac-package.ts';
import { cpuName, machoSlices, rehashCode, verifyCodeHashes } from './lib/macho.ts';
import { installLockedPackage, lockedPackage, readLockfile } from './lib/win-natives.ts';
import { readZipDirectory, ZipWriter } from './lib/zip.ts';
import { MACOS_BUNDLE_ID, MACOS_PRODUCT_NAME } from '../src/main/shared/macos-identity.ts';

const portDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagingDir = join(portDir, 'packaging', 'mac');
const cacheDir = join(portDir, 'node_modules', '.cache', 'evnia-darwin');
/** Runtime packages the main bundle loads from node_modules (scripts/build.mjs externals). */
const RUNTIME_DEPS = ['usb', 'koffi', 'ws'];
/** Info.plist additions (Electron's own keys stay). */
const EXTEND_INFO = {
  // shown when follow-audio first records what the Mac plays (loopback-audio.ts, Core Audio process tap)
  NSAudioCaptureUsageDescription: 'Follow audio sets the Ambiglow lights from the sound this Mac plays.',
};

const { values: args } = parseArgs({
  options: {
    arch: { type: 'string', default: 'all' },
    app: { type: 'string' },
    out: { type: 'string' },
    'allow-missing-ui': { type: 'boolean', default: false },
    'electron-zip-dir': { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
});
if (args.help) {
  console.log('usage: node scripts/package-mac.mjs [--arch arm64|x64|all] [--app <dir>] [--out <dir>] [--allow-missing-ui] [--electron-zip-dir <dir>]');
  process.exit(0);
}
const archs = args.arch === 'all' ? [...MAC_ARCHS] : [args.arch];
for (const a of archs) if (!MAC_ARCHS.some((known) => known === a)) throw new Error(`--arch must be arm64, x64 or all, not ${JSON.stringify(a)}`);

const appDir = resolve(portDir, args.app ?? 'build/app');
const outDir = resolve(portDir, args.out ?? 'dist');
const workRoot = join(outDir, 'work-mac');
const log = (msg) => console.log(`dist:mac: ${msg}`);

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** Production dependency closure (dependencies + installed optionalDependencies), npm-flat layout. */
function dependencyClosure(roots, nodeModules) {
  const found = new Map();
  const queue = roots.map((name) => ({ name, optional: false }));
  while (queue.length > 0) {
    const { name, optional } = queue.shift();
    if (found.has(name)) continue;
    const dir = join(nodeModules, name);
    if (!existsSync(join(dir, 'package.json'))) {
      if (optional) continue;
      throw new Error(`runtime dependency ${name} is not installed in ${nodeModules}`);
    }
    found.set(name, dir);
    const pkg = readJson(join(dir, 'package.json'));
    for (const d of Object.keys(pkg.dependencies ?? {})) queue.push({ name: d, optional: false });
    for (const d of Object.keys(pkg.optionalDependencies ?? {})) queue.push({ name: d, optional: true });
  }
  return found;
}

/** Depth-first walk in name order, without following symlinks; `fn` returning false skips a directory's contents. */
async function walk(dir, fn, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const p = join(dir, entry.name);
    const rel = relative(base, p);
    const descend = await fn(p, rel, entry);
    if (entry.isDirectory() && descend !== false) await walk(p, fn, base);
  }
}

const posix = (rel) => rel.split(sep).join('/');

/** Pruned from the staged node_modules: other platforms' binaries and build-time sources. */
function pruneRules(arch) {
  return [
    (rel) => /^usb\/prebuilds\/(?!darwin-x64\+arm64(\/|$))/.test(rel),
    (rel) => /^usb\/(libusb|src|test)(\/|$)/.test(rel),
    (rel) => /^usb\/(binding\.gyp|libusb\.gypi)$/.test(rel),
    // koffi: the loader needs index.cjs, src/koffi/*.cjs and src/koffi/src/*.cjs (as in package-deb.mjs)
    (rel) => /^koffi\/(doc|lib|vendor)(\/|$)/.test(rel),
    (rel) => /^koffi\/(cnoke\.cjs|src\/koffi\/CMakeLists\.txt)$/.test(rel),
    (rel) => /^koffi\/src\/koffi\/src\/abi(\/|$)/.test(rel),
    (rel) => /^koffi\/src\/koffi\/src\/.*\.(cc|hh|c|h|inc|S|asm)$/.test(rel),
    // every koffi binary but this architecture's (the build host's own included)
    (rel) => new RegExp(`^@koromix/koffi-(?!darwin-${arch}(/|$))`).test(rel),
  ];
}

async function stage(arch, versions, work) {
  const stageDir = join(work, 'stage');
  await cp(appDir, stageDir, { recursive: true });
  const portPkg = readJson(join(portDir, 'package.json'));
  const appPkg = readJson(join(appDir, 'package.json'));
  appPkg.productName = MACOS_PRODUCT_NAME;
  appPkg.version = versions.display;
  appPkg.description = 'Offline port of Philips Evnia Precision Center (monitor features only), macOS build';
  delete appPkg.desktopName;
  appPkg.dependencies = Object.fromEntries(RUNTIME_DEPS.map((d) => [d, portPkg.dependencies[d]]));
  await writeFile(join(stageDir, 'package.json'), `${JSON.stringify(appPkg, null, 2)}\n`);
  const nodeModules = join(portDir, 'node_modules');
  const prune = pruneRules(arch);
  // A package the rules prune as a whole (the build host's own koffi binary) is not staged at all.
  const closure = [...dependencyClosure(RUNTIME_DEPS, nodeModules)].filter(([name]) => !prune.some((rule) => rule(name)));
  for (const [name, dir] of closure) {
    await cp(dir, join(stageDir, 'node_modules', name), {
      recursive: true,
      filter: (src) => !prune.some((rule) => rule(posix(relative(nodeModules, src)))),
    });
  }
  const lock = await readLockfile(portDir);
  const koffiVersion = readJson(join(nodeModules, 'koffi', 'package.json')).version;
  const natives = [`@koromix/koffi-darwin-${arch}`];
  for (const name of natives) {
    const pkg = lockedPackage(lock, name);
    if (pkg.version !== koffiVersion) throw new Error(`${name}@${pkg.version} in package-lock.json does not match koffi@${koffiVersion}`);
    const files = await installLockedPackage(pkg, join(stageDir, 'node_modules'), { cacheDir, log });
    log(`${arch}: staged ${name}@${pkg.version} (${files.join(', ')}) from the lockfile`);
  }
  log(`${arch}: staged ${relative(portDir, stageDir)} with ${[...closure.map(([name]) => name), ...natives].join(', ')}`);
  return stageDir;
}

/** The vendor's square favicons (16 and 64 px in 1.13.0; the 28 px one has no icns size) as one .icns. */
async function appIcon() {
  const pngs = [];
  for (const name of ['favicon_16x16.png', 'favicon_24x24.png', 'favicon.png']) {
    const p = join(appDir, 'resources', name);
    if (!existsSync(p)) continue;
    const png = await readFile(p);
    if (pngDimensions(png)) pngs.push(png);
  }
  if (pngs.length === 0) throw new Error(`no vendor icon in ${appDir}/resources (run "npm run import-ui" and "npm run build")`);
  const icns = icnsFromPngs(pngs);
  const file = join(workRoot, 'app.icns');
  await writeFile(file, icns);
  log(`icon: ${icnsElements(icns).map((e) => e.type).join(', ')}`);
  return file;
}

async function runPackager(arch, stageDir, versions, icon, work) {
  const electronPkg = readJson(join(portDir, 'node_modules', 'electron', 'package.json'));
  const checksums = readJson(join(portDir, 'node_modules', 'electron', 'checksums.json'));
  const zipName = `electron-v${electronPkg.version}-darwin-${arch}.zip`;
  if (!checksums[zipName]) throw new Error(`node_modules/electron/checksums.json has no ${zipName}`);
  const zipDir = args['electron-zip-dir'] ? resolve(args['electron-zip-dir']) : undefined;
  if (zipDir && !existsSync(join(zipDir, zipName))) throw new Error(`${zipDir} holds no ${zipName}`);
  const [outPath] = await packager({
    dir: stageDir,
    out: join(work, 'packager'),
    overwrite: true,
    platform: 'darwin',
    arch,
    electronVersion: electronPkg.version,
    ...(zipDir ? { electronZipDir: zipDir } : { download: { checksums, cacheRoot: join(cacheDir, 'electron') } }),
    name: MACOS_PRODUCT_NAME,
    appBundleId: MACOS_BUNDLE_ID,
    appCategoryType: 'public.app-category.utilities',
    appVersion: versions.display,
    buildVersion: versions.bundle,
    appCopyright: 'Unofficial port; not affiliated with Philips, TPV or Zeasn',
    darwinDarkModeSupport: true,
    extendInfo: EXTEND_INFO,
    icon,
    asar: { unpack: '*.node', unpackDir: '{node_modules/koffi,node_modules/@koromix,node_modules/usb}' },
    prune: true,
    junk: true,
    derefSymlinks: true,
    quiet: true,
  });
  const appPath = join(outPath, `${MACOS_PRODUCT_NAME}.app`);
  if (!existsSync(join(appPath, 'Contents', 'Info.plist'))) throw new Error(`packager left no ${appPath}`);
  log(`${arch}: packaged ${relative(portDir, appPath)} (Electron ${electronPkg.version}${zipDir ? `, zip from ${zipDir}` : ''})`);
  return appPath;
}

/** Step 3: the fuses in Electron Framework, its page hashes recomputed; written, then read back and verified. */
async function hardenFuses(appPath) {
  const framework = join(appPath, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework');
  const binary = await readFile(framework);
  setFuses(binary, PACKAGED_FUSES);
  const pages = rehashCode(binary);
  await writeFile(framework, binary);
  const written = await readFile(framework);
  const wire = readFuseWire(written);
  for (const [name, on] of /** @type {Array<[keyof typeof PACKAGED_FUSES, boolean]>} */ (Object.entries(PACKAGED_FUSES))) {
    if (fuseState(wire, name) !== on) throw new Error(`fuse ${name} is not ${on ? 'on' : 'off'} in ${framework}`);
  }
  const bad = verifyCodeHashes(written).filter((s) => s.signed && s.badPages > 0);
  if (bad.length > 0) throw new Error(`Electron Framework: ${bad.map((s) => `${s.cpu} ${s.badPages} bad page hash(es)`).join(', ')}`);
  log(`fuses: ${describeFuses(wire)} (${pages} page hash(es) updated)`);
}

/** Step 4: the architecture and signature of every Mach-O file; the native modules; no Linux or Windows binaries. */
async function checkBinaries(arch, appPath) {
  const cpu = macCpuType(arch);
  const natives = [];
  const problems = [];
  let machos = 0;
  await walk(appPath, async (p, rel, entry) => {
    if (!entry.isFile()) return true;
    const head = await readHeadBytes(p, 4);
    const name = posix(rel);
    if (head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) problems.push(`${name} is a Linux ELF file`);
    if (head.subarray(0, 2).toString('latin1') === 'MZ' && /\.(node|dll|exe)$/i.test(name)) problems.push(`${name} is a Windows binary`);
    if (name.endsWith('.node')) natives.push(name);
    const magic = head.length === 4 ? head.readUInt32BE(0) : 0;
    if (magic !== 0xcffaedfe && magic !== 0xcafebabe) return true;
    const data = await readFile(p);
    const slices = machoSlices(data);
    if (slices.length === 0) return true; // a Java class file, or a 32-bit Mach-O: neither is loaded here
    machos++;
    if (!slices.some((s) => s.cputype === cpu)) {
      problems.push(`${name} has no ${arch} slice (${slices.map((s) => cpuName(s.cputype)).join(', ')})`);
      return true;
    }
    const mine = verifyCodeHashes(data)[slices.findIndex((s) => s.cputype === cpu)];
    if (mine.signed && mine.badPages > 0) problems.push(`${name}: ${mine.badPages} page hash(es) of the ${mine.cpu} slice do not match`);
    if (!mine.signed && arch === 'arm64') problems.push(`${name}: the arm64 slice is not signed (Apple silicon would refuse it)`);
    return true;
  });
  const need = [/usb\/prebuilds\/darwin-x64\+arm64\/node\.napi\.node$/, new RegExp(`@koromix/koffi-darwin-${arch}/darwin_${arch}/koffi\\.node$`)];
  for (const re of need) if (!natives.some((n) => re.test(n))) problems.push(`no native module matching ${re}`);
  if (problems.length > 0) throw new Error(`${arch} binaries:\n  ${problems.join('\n  ')}`);
  log(`${arch}: ${machos} Mach-O files checked; natives: ${natives.join(', ')}`);
}

async function readHeadBytes(path, length) {
  const fh = await open(path, 'r');
  try {
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(length), 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Step 5: the archive; returns its path. */
async function archive(arch, appPath, versions) {
  const folder = macArchiveFolder(MACOS_PRODUCT_NAME, versions.display);
  const out = join(outDir, macArchiveName(versions.display, arch));
  const zip = await ZipWriter.create(out);
  const expected = { links: 0, files: 0 };
  try {
    const now = new Date();
    await zip.add({ name: folder, kind: 'dir', mode: 0o755, mtime: now });
    const bundle = `${folder}/${MACOS_PRODUCT_NAME}.app`;
    await zip.add({ name: bundle, kind: 'dir', mode: 0o755, mtime: now });
    await walk(appPath, async (p, rel) => {
      const name = `${bundle}/${posix(rel)}`;
      const st = await lstat(p);
      if (st.isSymbolicLink()) {
        const target = await readlink(p);
        if (target.startsWith('/') || posix(join(dirname(rel), target)).split('/').includes('..')) throw new Error(`${name} links outside the bundle (${target})`);
        await zip.add({ name, kind: 'symlink', mode: 0o755, mtime: st.mtime, data: Buffer.from(target, 'utf8') });
        expected.links++;
        return false;
      }
      if (st.isDirectory()) {
        await zip.add({ name, kind: 'dir', mode: st.mode & 0o777, mtime: st.mtime });
        return true;
      }
      if (!st.isFile()) throw new Error(`${name} is neither a file, a directory nor a link`);
      await zip.add({ name, kind: 'file', mode: st.mode & 0o777, mtime: st.mtime, data: await readFile(p) });
      expected.files++;
      return true;
    });
    const readme = (await readFile(join(packagingDir, 'README.txt'), 'utf8')).replaceAll('@ARCH_LABEL@', macArchLabel(arch)).replaceAll('@ARCH@', arch);
    await zip.add({ name: `${folder}/README.txt`, kind: 'file', mode: 0o644, mtime: now, data: Buffer.from(readme, 'utf8') });
    await zip.add({ name: `${folder}/examples`, kind: 'dir', mode: 0o755, mtime: now });
    const mpv = await readFile(join(portDir, 'packaging', 'deb', 'examples', 'mpv-ambiglow.lua'));
    await zip.add({ name: `${folder}/examples/mpv-ambiglow.lua`, kind: 'file', mode: 0o644, mtime: now, data: mpv });
  } catch (e) {
    await zip.abort();
    throw e;
  }
  const { entries } = await zip.finish();
  // Read the directory back: every file and link of the bundle, the executables still executable.
  const dir = readZipDirectory(await readFile(out));
  const inBundle = dir.filter((e) => e.name.startsWith(`${folder}/${MACOS_PRODUCT_NAME}.app/`));
  const links = inBundle.filter((e) => e.kind === 'symlink').length;
  const files = inBundle.filter((e) => e.kind === 'file').length;
  if (dir.length !== entries || links !== expected.links || files !== expected.files) {
    throw new Error(`${out}: the archive lists ${files} files and ${links} links of the bundle, ${expected.files} and ${expected.links} were written`);
  }
  const main = dir.find((e) => e.name === `${folder}/${MACOS_PRODUCT_NAME}.app/Contents/MacOS/${MACOS_PRODUCT_NAME}`);
  if (!main || (main.mode & 0o111) === 0) throw new Error(`${out}: the main executable is missing or not executable`);
  log(`${arch}: archive of ${files} files and ${links} links`);
  return out;
}

async function main() {
  if (!existsSync(join(appDir, 'main.cjs'))) throw new Error(`${appDir}/main.cjs missing: run "npm run build" first`);
  if (!existsSync(join(appDir, 'vendor-ui', 'index.html')) && !args['allow-missing-ui']) {
    throw new Error(`${appDir}/vendor-ui missing: run "npm run import-ui" and "npm run build" first (or pass --allow-missing-ui)`);
  }
  const versions = macVersions(readJson(join(portDir, 'package.json')).version);
  await rm(workRoot, { recursive: true, force: true });
  await mkdir(workRoot, { recursive: true });
  const icon = await appIcon();
  const written = [];
  for (const arch of archs) {
    const work = join(workRoot, arch);
    await mkdir(work, { recursive: true });
    const stageDir = await stage(arch, versions, work);
    const appPath = await runPackager(arch, stageDir, versions, icon, work);
    await hardenFuses(appPath);
    await checkBinaries(arch, appPath);
    written.push(await archive(arch, appPath, versions));
    // The staging trees are several hundred MB each; they are kept only when a step failed.
    await rm(work, { recursive: true, force: true });
  }
  await rm(workRoot, { recursive: true, force: true });
  for (const out of written) log(`wrote ${relative(portDir, out)} (${((await stat(out)).size / 1024 / 1024).toFixed(1)} MiB)`);
}

main().catch((e) => {
  console.error(`dist:mac: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
