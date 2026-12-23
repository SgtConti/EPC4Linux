# Evnia Precision Center Offline: the macOS build

The port also builds for macOS. It is the same code, with the same patched vendor UI and backend, and with macOS integrations in place of the Linux ones. The result is one zip per Mac architecture, `evnia-precision-center-offline-<version>-arm64.zip` (Apple silicon) and `-x64.zip` (Intel). Each holds `Evnia Precision Center Offline.app`. You build them on Linux, in the same Docker image as the `.deb`. No Mac, Xcode or `codesign` is needed for the build.

The vendor has no macOS app. This build brings the offline app, with the port's additions, to a Mac that has an Evnia monitor connected. The additions are the Follow video speed and brightness settings, the colour correction, the LAN colour sync to Hubitat and Home Assistant, and `--ambiglow` from the command line.

> **Status.** The macOS build was built and its bundle checked on Linux: the bundle layout and symbolic links, the Info.plist, the native modules and their architectures, the fuses, and the code signature page hashes. Its macOS-specific logic is unit-tested there. It has **not yet run on a Mac**. Treat the first start as a test, and see [First start](#first-start).

Contents:

1. [Requirements](#requirements)
2. [Building the archives](#building-the-archives)
3. [Installing](#installing)
4. [First start](#first-start)
5. [How it differs from the Linux build](#how-it-differs-from-the-linux-build)
6. [Files and logs](#files-and-logs)
7. [Troubleshooting](#troubleshooting)
8. [Uninstalling](#uninstalling)
9. [Implementation notes](#implementation-notes)

---

## Requirements

| | |
|---|---|
| macOS | 13 Ventura or later (Electron 44's minimum). Follow audio needs 14.2 or later. |
| Mac | Apple silicon (the `arm64` archive) or Intel (the `x64` archive) |
| Monitor | A Philips Evnia monitor (built for the 34M2C8600), with its **USB upstream cable connected to this Mac** as well as the video cable |
| Rights | None: the app runs as the user. macOS needs no driver and no permission for the monitor's USB functions. |

The USB cable is required on macOS. Like the Windows build, the macOS build talks DDC/CI only over the monitor's VIA USB-DDC bridge (`2109:8884`), and the Ambiglow LEDs over the ENE controller (`0cf2:a201` / `0cf2:b205`). There is no DDC/CI over the graphics card.

## Building the archives

You need what the `.deb` build needs ([BUILDING.md](../../BUILDING.md)): Docker, your own copy of the vendor's 1.13.0 installer, and `npm ci` plus `npm run import-ui` done. The image needs nothing more.

From the repository root (`REPO_DIR` as in BUILDING.md section 4):

```sh
docker run --rm -v "$REPO_DIR:/repo" -w /repo/port evnia-port-dev \
  bash -c 'npm run import-ui && npm run build && npm run dist:mac'
# -> port/dist/evnia-precision-center-offline-1.13.0-mac.12-arm64.zip   (about 145 MB)
# -> port/dist/evnia-precision-center-offline-1.13.0-mac.12-x64.zip     (about 147 MB)
```

- This step needs the network **once per architecture**, so it has no `--network none`. It downloads two things, both checked before use:
  - Electron's macOS build (`electron-v44.13.3-darwin-<arch>.zip`, about 115 MB), against the SHA-256 that the `electron` npm package lists in `checksums.json`.
  - koffi's macOS binary (`@koromix/koffi-darwin-<arch>`), from the URL in `package-lock.json` and only with its integrity hash there.

  Both are cached in `port/node_modules/.cache/evnia-darwin/`.
- The version is the port's, with `mac` for `linux`: `1.13.0-linux.12` builds `1.13.0-mac.12`.
- `npm run dist:deb`, `dist:win` and `dist:mac` all package the same `build/app`, so one `npm run build` serves all three.

Without Docker, on a host with Node 22.18 or newer: `npm run dist:mac` in `port/`. Options of `scripts/package-mac.mjs`:

| Option | Effect |
|---|---|
| `--arch arm64`, `--arch x64` | Build one architecture only (default: both) |
| `--electron-zip-dir <dir>` | Take `electron-v<version>-darwin-<arch>.zip` from this directory instead of downloading it. It is not checked against `checksums.json`; download it from Electron's GitHub releases and compare it yourself. |
| `--out <dir>`, `--app <dir>`, `--allow-missing-ui` | As for `dist:deb` |

Like the `.deb`, the archives contain the vendor's patched user interface and data files from your own copy. They are for your personal use. Do not share them.

## Installing

1. Copy the archive for your Mac to it, and double-click it in the Finder. It unpacks into a folder "Evnia Precision Center Offline 1.13.0-mac.N" with the app, `README.txt` and `examples/`.
2. Drag **Evnia Precision Center Offline.app** into **Applications**.
3. Open it. The app is not signed by an Apple developer and not notarized, so macOS refuses the first start ("Apple could not verify …"). Open **System Settings → Privacy & Security**, scroll down to the message about "Evnia Precision Center Offline", choose **Open Anyway**, and confirm.

   If macOS says instead that the app **"is damaged and can't be opened"**, only the quarantine flag of the download is in the way. In Terminal:

   ```sh
   xattr -dr com.apple.quarantine "/Applications/Evnia Precision Center Offline.app"
   ```

To update, quit the app (menu bar icon → Exit) and replace it in Applications with the newer one. Settings and profiles are kept.

## First start

1. Start **Evnia Precision Center Offline** from Applications. It looks like the vendor app, without the account, cloud and update features. Its icon appears in the menu bar; the Dock shows it only while its window is open.
2. The monitor should appear within a few seconds. If it does not, see [The monitor is not found](#the-monitor-is-not-found).
3. Check a harmless setting first, for example the brightness, and read it back. Avoid **Reset** and **Factory reset** while testing: they reset the monitor itself, as in the vendor app.
4. Choose **Follow video** on the Ambiglow page. macOS asks for **Screen & System Audio Recording**. Allow it in System Settings, then quit and reopen the app: macOS applies the permission only to a new start.

Closing the window hides the app in the menu bar, as the vendor app hides in the notification area. Exit it from the menu bar icon, or with Cmd+Q while its window is in front. Opening the app again (Finder, Launchpad, Spotlight) shows the window of the running app.

## How it differs from the Linux build

| Area | Linux | macOS build |
|---|---|---|
| DDC/CI | USB-DDC, then i2c-dev over the graphics card | **USB-DDC only** |
| Device access | udev rules from the package | None needed: any user may send the monitor's USB functions their control requests |
| Displays and EDID | `/sys/class/drm` | The I/O Registry: `IODisplayEDID` of the `IODisplayConnect` services on Intel Macs, `IOAVServiceCopyEDID` of the external `DCPAVServiceProxy` ports on Apple silicon |
| Device changes | udev, Mutter, libusb hotplug | libusb hotplug; Electron's display events |
| Follow video | X11 capture, the ScreenCast portal on Wayland, Cinnamon's recorder | Electron's capture of the **main display** (the one with the menu bar), after the Screen Recording permission |
| Follow audio | `parec` on the sink monitor | A Core Audio process tap of what the Mac plays (macOS 14.2+), through Chromium's loopback |
| Idle lights-off and display sleep | Mutter / X11 idle time; the desktop's idle timeout from gsettings | The system idle time; the shorter of `pmset` "displaysleep" and the screen saver's start |
| Themes bound to applications | X11 only; `.desktop` files or programs | **Not available**: the macOS build cannot see which application is in front yet. Bound themes stay bound but never switch. |
| Autostart | `~/.config/autostart` entry | A login agent, `~/Library/LaunchAgents/local.evnia-precision-center.offline.login.plist` (with `--openAsHidden` when minimized). macOS lists it under System Settings → General → Login Items. |
| Tray | Needs a StatusNotifier host on GNOME | The menu bar |

Data folders of its own (see [Files and logs](#files-and-logs)), named like the Windows build's, so the macOS app never shares state with another Evnia Precision Center.

**Display sleep during Follow video.** Chromium keeps the display awake while it captures the screen: it holds a `PreventUserIdleDisplaySleep` power assertion, which holds off the screen saver too. As on Linux, the app closes the capture shortly before the timeout when there is no input, and opens it again at the next input. The timeout is the shorter of the display sleep and the screen saver start. If another program keeps the display on (a video player, a browser playing a film), the capture stays open and the lights keep following the picture. The log names that program, for example `another application keeps the display on (Safari (pid 412): "Video Wake Lock")`.

**`--ambiglow` and mpv.** The executable inside the bundle takes `--ambiglow=FollowVideo` (or `off`, `restore`, an effect name) as on Linux, and starts the app hidden if it is not running:

```sh
"/Applications/Evnia Precision Center Offline.app/Contents/MacOS/Evnia Precision Center Offline" --ambiglow=FollowVideo
```

The archive's `examples/mpv-ambiglow.lua` switches Follow video on while mpv plays a video. Copy it to `~/.config/mpv/scripts/`, and set `command=` in `~/.config/mpv/script-opts/mpv-ambiglow.conf` to the path above.

## Files and logs

| Path | Content |
|---|---|
| `/Applications/Evnia Precision Center Offline.app` | The app (where you put it) |
| `~/Library/Application Support/evnia-offline/config.json` | UI settings |
| `~/Library/Application Support/evnia-offline/logs/YY-MM-DD.log` | **Application log** (window, tray, capture, device events) |
| `~/Library/Application Support/EvniaServe-offline/Theme/` | Themes, profiles, `DataTheme.cfg` |
| `~/Library/Application Support/EvniaServe-offline/Config/` | `SoftConfig.data`, `data.json` (capability cache), `color.data` |
| `~/Library/Application Support/EvniaServe-offline/logs/YYYY-MM-DD.txt` | **Backend log** (monitor discovery, USB-DDC, Ambiglow) |
| `~/Library/LaunchAgents/local.evnia-precision-center.offline.login.plist` | The login agent, while "Start with the system" is on |
| `$TMPDIR/EvniaServe-offline/` | Temporary icons |
| `$TMPDIR/evnia-offline-debug-open.tmp` | Create this empty file (`touch "$TMPDIR/evnia-offline-debug-open.tmp"`) to start the next run with debug logging and DevTools |

The profile files have the same format as on Linux and Windows: copy `Theme/` across, or use **Profile → Export** and **Profile → Import**.

## Troubleshooting

### The monitor is not found

Look at the backend log (`~/Library/Application Support/EvniaServe-offline/logs/`), then:

| Log line | Cause and fix |
|---|---|
| `no DDC/CI path (no i2c bus and no USB bridge)` | The USB upstream cable is not connected to this Mac, or the monitor's USB/KVM setting routes its hub elsewhere. |
| `ModelName "…" matches no connected display` | No EDID of that name was found in the I/O Registry. Check that the monitor is connected by video as well. The line `I/O Registry displays: …` before it lists each display found (`DCPAVServiceProxy-…` on Apple silicon, `IODisplayConnect-…` on Intel) and its EDID; with debug logging (see [Files and logs](#files-and-logs)) the discovery lines also say why a display was skipped. |
| `discovery failed, keeping 0 known display(s): …` | The I/O Registry could not be read (the koffi binding failed to load). Report the message. |
| `No permission to open USB device …; another program has it open` | Another program holds the monitor's USB function exclusively. Quit it, then re-plug the USB cable or choose **Rescan** in the menu bar icon's menu. |
| `USB access unavailable …` | The `usb` native module did not load: download the archive of your Mac's architecture again. |

### The app closes at once on Apple silicon

Apple silicon runs only binaries whose code signature holds. The build recomputes the signature hashes of the one binary it changes. If the app still dies at start (the crash report says "Code Signature Invalid"), sign the whole bundle ad-hoc on the Mac and open it again:

```sh
codesign --force --deep --sign - "/Applications/Evnia Precision Center Offline.app"
```

`codesign` comes with macOS. After that, macOS asks for the Screen Recording permission again.

### Follow video shows the wrong colours

- The colours follow the desktop picture, not the windows: the Screen Recording permission is missing. The application log says `Screen recording permission is "denied"`. Allow the app under **System Settings → Privacy & Security → Screen & System Audio Recording**, then quit and reopen it.
- The colours follow another screen: Follow video captures the main display. Make the Evnia the main display: in **System Settings → Displays → Arrange**, drag the menu bar onto it.

### Follow audio stays dark

It needs macOS 14.2 or later and the same **Screen & System Audio Recording** permission. Look for `Follow-audio` lines in the application log.

## Uninstalling

Quit the app, then move it from Applications to the Trash. To remove your settings, profiles and logs too, delete `~/Library/Application Support/evnia-offline` and `~/Library/Application Support/EvniaServe-offline`. If "Start with the system" was on, also delete `~/Library/LaunchAgents/local.evnia-precision-center.offline.login.plist`.

## Implementation notes

The macOS build is the same code base, with `process.platform === 'darwin'` choosing the macOS side at a few points (the `MACOS` constant of `src/main/index.ts`).

| Concern | Module |
|---|---|
| Folders, names | `src/main/paths.ts` (`ownDataFolders`), `src/backend/theme/paths.ts`, `src/main/shared/macos-identity.ts` |
| Displays and EDID | `src/backend/ddc/mac-displays.ts` (IOKit and CoreFoundation through koffi), used by `monitor/manager.ts` as discovery step 1 |
| USB | `src/backend/usb/libusb-backend.ts`: libusb hotplug, no sysfs strings; `usb/errors.ts` `MACOS_USB_ACCESS_HINT` |
| Follow video | `src/main/capture-host.ts` (the X11 path: desktopCapturer of the primary display; the permission status is logged) |
| Follow audio | `src/main/loopback-audio.ts`; Chromium feature `MacCatapLoopbackAudioForScreenShare`, enabled in `src/main/index.ts`; `NSAudioCaptureUsageDescription` in Info.plist |
| Display sleep | `src/main/desktop-idle.ts`: `pmset -g`, `defaults -currentHost read com.apple.screensaver idleTime`, `pmset -g assertions` |
| Autostart | `src/main/autostart.ts` `applyMacAutostart` (Electron's `setLoginItemSettings` would register through SMAppService, which drops `--openAsHidden`) |
| Menu bar, Dock | `src/main/tray.ts` (icon scaled to 18 pt), `src/main/index.ts` (application menu with Edit roles for Cmd+C/V; Dock icon only while the window shows; `activate` shows the window) |
| Foreground app | `src/main/foreground-app.ts`: inert on macOS |
| Packaging | `scripts/package-mac.mjs`, `scripts/lib/{icns,macho,zip,mac-package}.ts`, `packaging/mac/README.txt` |

**Code signing.** Electron's macOS release is not signed as a bundle. Each of its binaries carries only the ad-hoc signature that the linker wrote: SHA-256 hashes per 4 KiB page, without hashes of Info.plist or resources, and without a certificate. Renaming the app and its helpers and editing their Info.plist therefore break nothing. Writing the fuses changes one page of `Electron Framework`, so `scripts/lib/macho.ts` recomputes that page's hash in the existing CodeDirectory. The packaging then checks every Mach-O file of the bundle: it must have a slice of the target architecture, and on arm64 a signature whose page hashes all hold. Electron's x86_64 binaries are unsigned, which Intel Macs accept. The archive is a zip with Unix modes and symbolic links (`scripts/lib/zip.ts`), which Archive Utility restores. The packaging reads its directory back and checks it.
