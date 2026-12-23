#!/usr/bin/env node
// npm run dist:win — the Windows installer of build/app: dist/evnia-precision-center-offline-<version>-setup.exe.
// Runs on the Linux build host (or the dev container) like dist:deb; no Windows and no Wine are needed.
//
//   node scripts/package-win.mjs [--app <dir>] [--out <dir>] [--allow-missing-ui] [--electron-zip-dir <dir>] [--makensis <path>]
//
// Network, once: Electron's win32-x64 zip (checked against node_modules/electron/checksums.json, unless
// --electron-zip-dir names a directory that holds it) and @koromix/koffi-win32-x64 (the URL and integrity of
// package-lock.json). Both are cached in node_modules/.cache/evnia-win32, inside the checkout, so a container run
// keeps them. makensis comes from --makensis, MAKENSIS or PATH (Debian: apt install nsis; NSISDIR may point at an
// unpacked NSIS).
//
// 1. stage       build/app + the production dependency closure of usb, koffi and ws, with only the win32-x64 binaries
//                (usb's prebuild, the lockfile's koffi-win32-x64), and package.json with the Windows name and version
// 2. icon        the vendor's favicon PNGs as one .ico (scripts/lib/ico.ts) for the executable and the installer
// 3. packager    @electron/packager win32/x64: evnia-precision-center.exe with version info and icon (resedit, no
//                Wine), asar with every *.node and the koffi/usb packages unpacked; then the fuses of the Linux build
//                (scripts/lib/fuses.ts): RunAsNode, NODE_OPTIONS and --inspect off
// 4. check       every native module is a PE32+ x86-64 image; no Linux ELF file is left in the tree
// 5. nsis        examples\mpv-ambiglow.lua next to the app (as the .deb ships it), the file list for the uninstaller,
//                then makensis packaging/win/installer.nsi

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { packager } from '@electron/packager';
import { describeFuses, fuseState, PACKAGED_FUSES, readFuseWire, setFuses } from './lib/fuses.ts';
import { icoFromPngs, pngDimensions } from './lib/ico.ts';
import { installLockedPackage, lockedPackage, readLockfile } from './lib/win-natives.ts';
import { PE_MACHINE_X64, peMachineOf, readHead, uninstallCommands, windowsVersions } from './lib/win-package.ts';
import {
  WINDOWS_EXECUTABLE_NAME,
  WINDOWS_LOGIN_ITEM_NAME,
  WINDOWS_PRODUCT_NAME,
  WINDOWS_UNINSTALL_KEY,
} from '../src/main/shared/windows-identity.ts';

const portDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagingDir = join(portDir, 'packaging', 'win');
/** Runtime packages the main bundle loads from node_modules (scripts/build.mjs externals). */
const RUNTIME_DEPS = ['usb', 'koffi', 'ws'];
/** The Windows binaries of the runtime packages that a Linux install lacks. */
const WINDOWS_NATIVE_PACKAGES = ['@koromix/koffi-win32-x64'];
/** The publisher shown in Apps & features and the file properties. */
const PUBLISHER = 'Evnia Precision Center offline port (unofficial)';
/** Pruned from the staged node_modules: other platforms' binaries and build-time sources. */
const PRUNE = [
  (rel) => /^usb\/prebuilds\/(?!win32-x64(\/|$))/.test(rel),
  (rel) => /^usb\/(libusb|src|test)(\/|$)/.test(rel),
  (rel) => /^usb\/(binding\.gyp|libusb\.gypi)$/.test(rel),
  // koffi: the loader needs index.cjs, src/koffi/*.cjs and src/koffi/src/*.cjs (as in package-deb.mjs)
  (rel) => /^koffi\/(doc|lib|vendor)(\/|$)/.test(rel),
  (rel) => /^koffi\/(cnoke\.cjs|src\/koffi\/CMakeLists\.txt)$/.test(rel),
  (rel) => /^koffi\/src\/koffi\/src\/abi(\/|$)/.test(rel),
  (rel) => /^koffi\/src\/koffi\/src\/.*\.(cc|hh|c|h|inc|S|asm)$/.test(rel),
  // the build host's own koffi binary
  (rel) => /^@koromix\/koffi-(?!win32-x64(\/|$))/.test(rel),
];

const { values: args } = parseArgs({
  options: {
    app: { type: 'string' },
    out: { type: 'string' },
    'allow-missing-ui': { type: 'boolean', default: false },
    'electron-zip-dir': { type: 'string' },
    makensis: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
});
if (args.help) {
  console.log('usage: node scripts/package-win.mjs [--app <dir>] [--out <dir>] [--allow-missing-ui] [--electron-zip-dir <dir>] [--makensis <path>]');
  process.exit(0);
}

const appDir = resolve(portDir, args.app ?? 'build/app');
const outDir = resolve(portDir, args.out ?? 'dist');
const work = join(outDir, 'work-win');
const log = (msg) => console.log(`dist:win: ${msg}`);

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

async function stage(versions) {
  if (!existsSync(join(appDir, 'main.cjs'))) throw new Error(`${appDir}/main.cjs missing: run "npm run build" first`);
  if (!existsSync(join(appDir, 'vendor-ui', 'index.html')) && !args['allow-missing-ui']) {
    throw new Error(`${appDir}/vendor-ui missing: run "npm run import-ui" and "npm run build" first (or pass --allow-missing-ui)`);
  }
  const stageDir = join(work, 'stage');
  await cp(appDir, stageDir, { recursive: true });
  const portPkg = readJson(join(portDir, 'package.json'));
  const appPkg = readJson(join(appDir, 'package.json'));
  appPkg.productName = WINDOWS_PRODUCT_NAME;
  appPkg.version = versions.display;
  appPkg.description = 'Offline port of Philips Evnia Precision Center (monitor features only), Windows build';
  delete appPkg.desktopName;
  appPkg.dependencies = Object.fromEntries(RUNTIME_DEPS.map((d) => [d, portPkg.dependencies[d]]));
  await writeFile(join(stageDir, 'package.json'), `${JSON.stringify(appPkg, null, 2)}\n`);
  const nodeModules = join(portDir, 'node_modules');
  // A package the rules prune as a whole (the build host's own koffi binary) is not staged at all.
  const closure = [...dependencyClosure(RUNTIME_DEPS, nodeModules)].filter(([name]) => !PRUNE.some((rule) => rule(name)));
  for (const [name, dir] of closure) {
    await cp(dir, join(stageDir, 'node_modules', name), {
      recursive: true,
      filter: (src) => !PRUNE.some((rule) => rule(posix(relative(nodeModules, src)))),
    });
  }
  const lock = await readLockfile(portDir);
  const koffiVersion = readJson(join(nodeModules, 'koffi', 'package.json')).version;
  for (const name of WINDOWS_NATIVE_PACKAGES) {
    const pkg = lockedPackage(lock, name);
    if (pkg.version !== koffiVersion) throw new Error(`${name}@${pkg.version} in package-lock.json does not match koffi@${koffiVersion}`);
    const files = await installLockedPackage(pkg, join(stageDir, 'node_modules'), {
      cacheDir: join(nodeModules, '.cache', 'evnia-win32'),
      log,
      // the import library is for linking against koffi, not for loading it
      keep: (path) => !path.endsWith('.lib'),
    });
    log(`staged ${name}@${pkg.version} (${files.join(', ')}) from the lockfile`);
  }
  log(`staged ${relative(portDir, stageDir)} with ${[...closure.map(([name]) => name), ...WINDOWS_NATIVE_PACKAGES].join(', ')}`);
  return stageDir;
}

/** The vendor's square favicons (16, 28 and 64 px in 1.13.0) as one .ico. */
async function appIcon() {
  const pngs = [];
  const sizes = new Set();
  for (const name of ['favicon_16x16.png', 'favicon_24x24.png', 'favicon.png']) {
    const p = join(appDir, 'resources', name);
    if (!existsSync(p)) continue;
    const png = await readFile(p);
    const size = pngDimensions(png);
    if (!size || size.width !== size.height || size.width > 256 || sizes.has(size.width)) continue;
    sizes.add(size.width);
    pngs.push(png);
  }
  if (pngs.length === 0) throw new Error(`no vendor icon in ${appDir}/resources (run "npm run import-ui" and "npm run build")`);
  const ico = join(work, `${WINDOWS_EXECUTABLE_NAME}.ico`);
  await writeFile(ico, icoFromPngs(pngs));
  log(`icon: ${[...sizes].sort((a, b) => a - b).map((s) => `${s}px`).join(', ')}`);
  return ico;
}

async function runPackager(stageDir, versions, icon) {
  const electronPkg = readJson(join(portDir, 'node_modules', 'electron', 'package.json'));
  const checksums = readJson(join(portDir, 'node_modules', 'electron', 'checksums.json'));
  const zipName = `electron-v${electronPkg.version}-win32-x64.zip`;
  if (!checksums[zipName]) throw new Error(`node_modules/electron/checksums.json has no ${zipName}`);
  const zipDir = args['electron-zip-dir'] ? resolve(args['electron-zip-dir']) : undefined;
  if (zipDir && !existsSync(join(zipDir, zipName))) throw new Error(`${zipDir} holds no ${zipName}`);
  const [appPath] = await packager({
    dir: stageDir,
    out: join(work, 'packager'),
    overwrite: true,
    platform: 'win32',
    arch: 'x64',
    electronVersion: electronPkg.version,
    ...(zipDir ? { electronZipDir: zipDir } : { download: { checksums, cacheRoot: join(portDir, 'node_modules', '.cache', 'evnia-win32', 'electron') } }),
    name: WINDOWS_PRODUCT_NAME,
    executableName: WINDOWS_EXECUTABLE_NAME,
    appVersion: versions.display,
    buildVersion: versions.numeric,
    appCopyright: 'Unofficial port; not affiliated with Philips, TPV or Zeasn',
    icon,
    win32metadata: {
      CompanyName: PUBLISHER,
      FileDescription: WINDOWS_PRODUCT_NAME,
      ProductName: WINDOWS_PRODUCT_NAME,
      InternalName: WINDOWS_EXECUTABLE_NAME,
      OriginalFilename: `${WINDOWS_EXECUTABLE_NAME}.exe`,
    },
    asar: { unpack: '*.node', unpackDir: '{node_modules/koffi,node_modules/@koromix,node_modules/usb}' },
    prune: true,
    junk: true,
    derefSymlinks: true,
    quiet: true,
  });
  log(`packaged ${relative(portDir, appPath)} (Electron ${electronPkg.version}${zipDir ? `, zip from ${zipDir}` : ''})`);
  await hardenFuses(join(appPath, `${WINDOWS_EXECUTABLE_NAME}.exe`));
  return appPath;
}

/** The executable's fuses, as for the .deb (scripts/lib/fuses.ts PACKAGED_FUSES). Written, then read back. */
async function hardenFuses(executable) {
  const binary = await readFile(executable);
  setFuses(binary, PACKAGED_FUSES);
  await writeFile(executable, binary);
  const wire = readFuseWire(await readFile(executable));
  for (const [name, on] of /** @type {Array<[keyof typeof PACKAGED_FUSES, boolean]>} */ (Object.entries(PACKAGED_FUSES))) {
    if (fuseState(wire, name) !== on) throw new Error(`fuse ${name} is not ${on ? 'on' : 'off'} in ${executable}`);
  }
  log(`fuses: ${describeFuses(wire)}`);
}

/** Step 4: the native modules are Windows x64 images, and nothing built for Linux came along. */
async function checkBinaries(appPath) {
  const natives = [];
  const problems = [];
  await walk(appPath, async (p, rel, entry) => {
    if (!entry.isFile()) return true;
    const head = await readHead(p, 4);
    if (head.length === 4 && head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) problems.push(`${posix(rel)} is a Linux ELF file`);
    if (rel.endsWith('.node')) {
      natives.push(posix(rel));
      if (peMachineOf(await readHead(p, 4096)) !== PE_MACHINE_X64) problems.push(`${posix(rel)} is not a PE32+ x86-64 image`);
    }
    return true;
  });
  const need = [/usb\/prebuilds\/win32-x64\/node\.napi\.node$/, /@koromix\/koffi-win32-x64\/win32_x64\/koffi\.node$/];
  for (const re of need) if (!natives.some((n) => re.test(n))) problems.push(`no native module matching ${re}`);
  if (problems.length > 0) throw new Error(`Windows binaries:\n  ${problems.join('\n  ')}`);
  log(`natives: ${natives.join(', ')}`);
}

/** Step 5a: the uninstaller's commands for exactly these files, then their folders (deepest first, only when empty). */
async function filesNsh(appPath) {
  const files = [];
  const dirs = [];
  await walk(appPath, async (_p, rel, entry) => {
    if (entry.isDirectory()) dirs.push(posix(rel));
    else files.push(posix(rel));
    return true;
  });
  const lines = ['; generated by scripts/package-win.mjs: the files of this version, then its folders', ...uninstallCommands(files, dirs), ''];
  const nsh = join(work, 'files.nsh');
  await writeFile(nsh, lines.join('\r\n'));
  return { nsh, files: files.length };
}

function findMakensis() {
  const explicit = args.makensis ?? process.env.MAKENSIS;
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`makensis not found at ${explicit}`);
    return explicit;
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, 'makensis');
    if (dir && existsSync(p)) return p;
  }
  throw new Error('makensis not found: install NSIS (Debian/Ubuntu: apt install nsis), or pass --makensis <path> or set MAKENSIS');
}

async function installer(appPath, versions, icon) {
  const makensis = findMakensis();
  // The mpv script (Follow Video while mpv plays) works on Windows too, with its command= option naming the executable.
  await mkdir(join(appPath, 'examples'), { recursive: true });
  await cp(join(portDir, 'packaging', 'deb', 'examples', 'mpv-ambiglow.lua'), join(appPath, 'examples', 'mpv-ambiglow.lua'));
  const { nsh, files } = await filesNsh(appPath);
  // The notice page reads the text as is: CRLF line ends for the Windows edit control.
  const notice = join(work, 'NOTICE.txt');
  await writeFile(notice, (await readFile(join(packagingDir, 'NOTICE.txt'), 'utf8')).replace(/\r?\n/g, '\r\n'));
  const out = join(outDir, `${WINDOWS_EXECUTABLE_NAME}-offline-${versions.display}-setup.exe`);
  const defines = {
    PRODUCT_NAME: WINDOWS_PRODUCT_NAME,
    EXE_NAME: WINDOWS_EXECUTABLE_NAME,
    VERSION: versions.display,
    VI_VERSION: versions.numeric,
    PUBLISHER,
    UNINSTALL_KEY: WINDOWS_UNINSTALL_KEY,
    LOGIN_ITEM_NAME: WINDOWS_LOGIN_ITEM_NAME,
    APP_DIR: appPath,
    FILES_NSH: nsh,
    ICON: icon,
    NOTICE_FILE: notice,
    OUT_FILE: out,
  };
  execFileSync(makensis, ['-V2', '-INPUTCHARSET', 'UTF8', ...Object.entries(defines).map(([k, v]) => `-D${k}=${v}`), join(packagingDir, 'installer.nsi')], {
    stdio: 'inherit',
  });
  log(`installer for ${files} files`);
  return out;
}

async function main() {
  const versions = windowsVersions(readJson(join(portDir, 'package.json')).version);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  const stageDir = await stage(versions);
  const icon = await appIcon();
  const appPath = await runPackager(stageDir, versions, icon);
  await checkBinaries(appPath);
  const out = await installer(appPath, versions, icon);
  // The staging trees are several hundred MB; they are kept only when a step failed.
  await rm(work, { recursive: true, force: true });
  log(`wrote ${relative(portDir, out)} (${((await stat(out)).size / 1024 / 1024).toFixed(1)} MiB)`);
}

main().catch((e) => {
  console.error(`dist:win: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
