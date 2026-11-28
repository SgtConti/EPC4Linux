// Pure parts of scripts/package-mac.mjs (the macOS build), unit-tested in test/unit/main/packaging-mac.test.ts.

import { CPU_TYPE_ARM64, CPU_TYPE_X86_64 } from './macho.ts';

/** The architectures the macOS build makes, one bundle each: Apple silicon and Intel. */
export const MAC_ARCHS = ['arm64', 'x64'] as const;
export type MacArch = (typeof MAC_ARCHS)[number];

/**
 * The macOS build's versions: the port's "1.13.0-linux.10" becomes "1.13.0-mac.10" (the same port revision), which
 * @electron/packager writes into the app's package.json (app.getVersion(), the log) and CFBundleShortVersionString;
 * CFBundleVersion is the all-numeric "1.13.0.10".
 */
export function macVersions(version: string): { display: string; bundle: string } {
  const m = /^(\d+)\.(\d+)\.(\d+)-linux\.(\d+)$/.exec(version);
  if (!m) throw new Error(`package.json version ${JSON.stringify(version)} is not <x.y.z>-linux.<n>`);
  return { display: `${m[1]}.${m[2]}.${m[3]}-mac.${m[4]}`, bundle: `${m[1]}.${m[2]}.${m[3]}.${m[4]}` };
}

/** The Mach-O CPU type of an architecture. */
export function macCpuType(arch: MacArch): number {
  return arch === 'arm64' ? CPU_TYPE_ARM64 : CPU_TYPE_X86_64;
}

/** "arm64" → "Apple silicon", "x64" → "Intel" (file names and the README). */
export function macArchLabel(arch: MacArch): string {
  return arch === 'arm64' ? 'Apple silicon' : 'Intel';
}

/** The archive's name: evnia-precision-center-offline-1.13.0-mac.10-arm64.zip. */
export function macArchiveName(display: string, arch: MacArch): string {
  return `evnia-precision-center-offline-${display}-${arch}.zip`;
}

/** The archive's top-level folder (Archive Utility unpacks into it): "Evnia Precision Center Offline 1.13.0-mac.10". */
export function macArchiveFolder(productName: string, display: string): string {
  return `${productName} ${display}`;
}
