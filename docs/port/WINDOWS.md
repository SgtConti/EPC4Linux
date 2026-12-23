# Evnia Precision Center Offline: the Windows build

The port also builds for Windows: the same code, the same patched vendor UI and backend, with Windows integrations in place of the Linux ones. The result is a per-user installer, `evnia-precision-center-offline-<version>-setup.exe`. You build it on Linux, in the same Docker image as the `.deb`. No Windows and no Wine are needed for the build.

Why use it instead of the vendor's own Windows app: it is offline (no accounts, no cloud, no telemetry, no firmware updates, no RPC open on the network), and it has the port's additions: the Follow video speed and brightness settings, the colour correction, the LAN colour sync to Hubitat and Home Assistant, and `--ambiglow` from the command line.

> **Status.** The Windows build was built and its packaging checked on Linux (the executable's resources and fuses, the native modules, the installer's contents), and its Windows-specific logic is unit-tested there. It has **not yet run on Windows**. Treat the first start as a test, and see [First start](#first-start).

Contents:

1. [Requirements](#requirements)
2. [Building the installer](#building-the-installer)
3. [Installing](#installing)
4. [First start](#first-start)
5. [How it differs from the Linux build](#how-it-differs-from-the-linux-build)
6. [Taking over the vendor app's profiles](#taking-over-the-vendor-apps-profiles)
7. [Files and logs](#files-and-logs)
8. [Troubleshooting](#troubleshooting)
9. [Uninstalling](#uninstalling)
10. [Implementation notes](#implementation-notes)

---

## Requirements

| | |
|---|---|
| Windows | Windows 10 or 11, x64 |
| Monitor | A Philips Evnia monitor (built for the 34M2C8600), with its **USB upstream cable connected to this computer** as well as the video cable |
| The vendor app | It may stay installed, but it must not run at the same time: quit it (tray icon → Exit), and turn off its start with Windows |
| Rights | None: the installer and the app run as the user. No driver is installed. |

The USB cable is required on Windows. The Windows build talks DDC/CI only over the monitor's VIA USB-DDC bridge (`2109:8884`), the path the vendor app used for all of its traffic on this monitor. It has no DDC/CI over the graphics card, which on Linux is the fallback without the cable (see [How it differs](#how-it-differs-from-the-linux-build)).

## Building the installer

You need what the `.deb` build needs ([BUILDING.md](../../BUILDING.md)): Docker, your own copy of the vendor's 1.13.0 installer, and `npm ci` plus `npm run import-ui` done. The image `evnia-port-dev` has NSIS since this build was added; rebuild it once ([BUILDING.md section 4](../../BUILDING.md#4-build-with-docker-recommended), step 1).

From the repository root (`REPO_DIR` as in BUILDING.md section 4):

```sh
docker run --rm -v "$REPO_DIR:/repo" -w /repo/port evnia-port-dev \
  bash -c 'npm run import-ui && npm run build && npm run dist:win'
# -> port/dist/evnia-precision-center-offline-1.13.0-win.12-setup.exe   (about 125 MB)
```

- This step needs the network **once**, so it has no `--network none`. It downloads two things, both checked before use:
  - Electron's Windows build (`electron-v44.13.3-win32-x64.zip`, about 150 MB), against the SHA-256 that the `electron` npm package lists in `checksums.json`. It is cached in `~/.cache/electron` of the container's user (use `-v` or `--electron-zip-dir` to keep it, see below).
  - koffi's Windows binary (`@koromix/koffi-win32-x64`), from the URL in `package-lock.json` and only with its integrity hash there. It is cached in `port/node_modules/.cache/evnia-win32/`.
- The version is the port's, with `win` for `linux`: `1.13.0-linux.6` builds `1.13.0-win.6`.
- `npm run dist:deb` and `npm run dist:win` use the same `build/app`, so one `npm run build` serves both.

Without Docker, on a Debian or Ubuntu host with Node 22.18 or newer: `sudo apt install nsis`, then `npm run dist:win` in `port/`. Options of `scripts/package-win.mjs`:

| Option | Effect |
|---|---|
| `--electron-zip-dir <dir>` | Take `electron-v<version>-win32-x64.zip` from this directory instead of downloading it. It is not checked against `checksums.json`; download it from Electron's GitHub releases and compare it yourself. |
| `--makensis <path>` | The `makensis` to run. Also `MAKENSIS`. With an unpacked NSIS (`dpkg-deb -x nsis_*.deb`), set `NSISDIR=<…>/usr/share/nsis` as well. |
| `--out <dir>`, `--app <dir>`, `--allow-missing-ui` | As for `dist:deb` |

Like the `.deb`, the installer contains the vendor's patched user interface and data files from your own copy. It is for your personal use. Do not share it.

## Installing

1. Copy the installer to the Windows computer and run it.
2. The installer is not code-signed, so **SmartScreen** says "Windows protected your PC". Choose **More info → Run anyway**. Some antivirus programs also distrust unsigned Electron apps; allow it if you built it yourself.
3. The installer asks for no administrator rights. It installs to `%LOCALAPPDATA%\Programs\Evnia Precision Center Offline` unless you choose another folder. It adds a Start menu shortcut, optionally a desktop shortcut, and an entry in **Settings → Apps**.

To update, run the newer installer over the old one. It removes the previous version's files first and keeps your settings and profiles.

## First start

1. **Quit the vendor's Evnia Precision Center** if it is installed: tray icon → Exit. Its backend `EvniaServe.exe` holds the monitor's USB functions open, and WinUSB allows only one program at a time. Also turn off its **Start with the system** setting, or it takes the devices back at the next login.
2. Start **Evnia Precision Center Offline** from the Start menu. It looks like the vendor app, without the account, cloud and update features.
3. The monitor should appear within a few seconds. If it does not, see [The monitor is not found](#the-monitor-is-not-found).
4. Check a harmless setting first, for example the brightness, and read it back. Avoid **Reset** and **Factory reset** while testing: they reset the monitor itself, as in the vendor app.

Closing the window hides the app in the notification area, as the vendor app does. Exit it from the tray icon.

## How it differs from the Linux build

| Area | Linux | Windows build |
|---|---|---|
| DDC/CI | USB-DDC, then i2c-dev over the graphics card | **USB-DDC only.** The vendor's GPU path used AMD, NVIDIA and Intel driver libraries for raw I2C, which the port does not implement. |
| Device access | udev rules from the package | None needed: both USB functions bind to WinUSB by themselves (Microsoft OS descriptors) |
| Displays and EDID | `/sys/class/drm` | The Monitor device class (SetupAPI), the EDID the graphics driver read |
| Device changes | udev, Mutter, libusb hotplug | `WM_DEVICECHANGE` (the window message the vendor app used), then a USB list comparison; Electron's display events |
| Follow video | X11 capture, the ScreenCast portal on Wayland, Cinnamon's recorder | Electron's desktop capture of the primary screen (no prompt) |
| Follow audio | `parec` on the sink monitor | WASAPI loopback of the default output device, through Chromium |
| Idle lights-off and display sleep | Mutter / X11 idle time; the desktop's idle timeout from gsettings | Windows idle time; the power plan's "Turn off display after" (`powercfg`) |
| Themes bound to applications | X11 only; `.desktop` files or programs | Programs (`.exe`), as in the vendor app; the program's own icon |
| Autostart | `~/.config/autostart` entry | The vendor's login item (`HKCU\…\Run`, value `EvniaPrecisionCenterOffline`) |
| Tray | Needs a StatusNotifier host on GNOME | The notification area |
| Windows Dynamic Lighting | — | Checked as in the vendor app: while it is on, the Ambiglow page shows the vendor's hint, and its button opens the Settings page. Turn it off: Windows would drive the Ambiglow LEDs too. |

Data folders of its own (see [Files and logs](#files-and-logs)): the vendor app keeps `%APPDATA%\evnia` and `%APPDATA%\EvniaServe`, so both apps can be installed side by side without changing each other's files.

**Display sleep during Follow video.** Chromium keeps the display on while it captures the screen. As on Linux, the app closes the capture shortly before the power plan's display timeout when there is no input, and opens it again at the next input. If another program keeps the display on (a video player playing), the capture opens again and the lights keep following the picture. That is checked again after each further timeout, so a paused film lets the display sleep at the latest one timeout later.

**`--ambiglow` and mpv.** `evnia-precision-center.exe --ambiglow=FollowVideo` (or `off`, `restore`, an effect name) works as on Linux and starts the app hidden if it is not running. The install folder has `examples\mpv-ambiglow.lua`: copy it to `%APPDATA%\mpv\scripts\` and set `command=` in `%APPDATA%\mpv\script-opts\mpv-ambiglow.conf` to the full path of `evnia-precision-center.exe`.

## Taking over the vendor app's profiles

The files have the same format; only the folder names differ.

1. Quit both apps.
2. Copy `%APPDATA%\EvniaServe\Theme` to `%APPDATA%\EvniaServe-offline\Theme` (replace the folder if the offline app has run before; back it up first).
3. Optionally copy `%APPDATA%\EvniaServe\Config\SoftConfig.data` (idle settings) to `%APPDATA%\EvniaServe-offline\Config\`.

Themes bound to programs keep their bindings on Windows. Single profiles also move with **Profile → Export** in one app and **Profile → Import** in the other.

## Files and logs

| Path | Content |
|---|---|
| `%LOCALAPPDATA%\Programs\Evnia Precision Center Offline\` | The app (by default) |
| `%APPDATA%\evnia-offline\config.json` | UI settings |
| `%APPDATA%\evnia-offline\logs\YY-MM-DD.log` | **Application log** (window, tray, capture, device events) |
| `%APPDATA%\EvniaServe-offline\Theme\` | Themes, profiles, `DataTheme.cfg` |
| `%APPDATA%\EvniaServe-offline\Config\` | `SoftConfig.data`, `data.json` (capability cache), `color.data` |
| `%APPDATA%\EvniaServe-offline\logs\YYYY-MM-DD.txt` | **Backend log** (monitor discovery, USB-DDC, Ambiglow) |
| `%TEMP%\EvniaServe-offline\` | Temporary icons of bound programs |
| `%TEMP%\evnia-offline-debug-open.tmp` | Create this empty file to start the next run with debug logging and DevTools |

## Troubleshooting

### The monitor is not found

Look at the backend log (`%APPDATA%\EvniaServe-offline\logs\`), then:

| Log line | Cause and fix |
|---|---|
| `No permission to open USB device 2109:8884 …; another program has it open` | The vendor app (or its `EvniaServe.exe`) runs. Quit it from its tray icon, or end `EvniaServe.exe` in Task Manager, then re-plug the USB cable or choose **Rescan** in the tray menu. |
| `no DDC/CI path (no i2c bus and no USB bridge)` | The USB upstream cable is not connected to this computer, or the monitor's USB/KVM setting routes its hub elsewhere. |
| `ModelName "…" matches no connected display` | Windows lists no monitor with that EDID name: check that the monitor is connected by video as well, and enabled in the display settings. |
| `USB access unavailable …` | The `usb` native module did not load: reinstall the app. |
| `… LIBUSB_ERROR_NOT_SUPPORTED` | The function has no WinUSB driver. In Device Manager, the VIA device (`USB\VID_2109&PID_8884`) and the ENE device's interface 0 (`USB\VID_0CF2&PID_A201&MI_00`) should show the driver **WinUSB**. They do by themselves on Windows 10 and 11. |

### Follow Video has no "Fast LED upload" or "Send colours to Hubitat / Home Assistant" row

These rows are shown only while the app drives the ENE Ambiglow controller. Without it, the Ambiglow page offers the monitor's own effects over DDC only, and the backend log says `No ENE Ambiglow controller listed on USB`. Windows sometimes keeps the ENE in its device list while libusb cannot read it yet. The app checks the USB list again every 15 seconds, so the rows come back by themselves once the ENE answers (`ENE … attached` in the log). If they don't come back, switch the monitor off and on, or re-plug its USB cable.

### The Ambiglow LEDs flicker or ignore the app

Turn off **Settings → Personalization → Dynamic Lighting** in Windows 11 (the Ambiglow page shows the vendor's hint while it is on), and make sure the vendor app does not run.

### A yellow border appears around the screen during Follow Video

Windows draws it around every display that Windows.Graphics.Capture records. The app asks Windows for a capture without a border, which Windows 11 grants. Windows 10 has no borderless capture, so there the border stays while Follow Video runs.

### Follow audio stays dark

The app records what the **default output device** plays. Check that the sound plays on that device, and look for `Follow-audio` lines in the application log.

Unlike the vendor app, it keeps following the sound while the output is **muted**: Windows hands the loopback stream over before the volume and mute are applied, and the port does not watch the mute state.

### SmartScreen or antivirus blocks the installer

The build is not signed. See [Installing](#installing).

## Uninstalling

**Settings → Apps → Evnia Precision Center Offline → Uninstall**, or `Uninstall Evnia Precision Center Offline.exe` in the install folder.

- It removes exactly the files it installed, the shortcuts, the Apps entry and the login item. Other files in the install folder stay.
- It asks whether to delete your settings, profiles and logs (`%APPDATA%\evnia-offline`, `%APPDATA%\EvniaServe-offline`). The default is to keep them. A silent uninstall (`/S`) keeps them.

## Implementation notes

The Windows build is the same code base, with `process.platform === 'win32'` choosing the Windows side at a few points. The details are in the module notes ([impl-electron-shell](impl-electron-shell.md#windows-build)); in short:

| Concern | Module |
|---|---|
| Folders, names | `src/main/paths.ts`, `src/backend/theme/paths.ts`, `src/main/shared/windows-identity.ts` |
| Displays and EDID | `src/backend/ddc/win-displays.ts` (SetupAPI through koffi), used by `monitor/manager.ts` as discovery step 1 |
| USB hotplug | `src/backend/usb/libusb-backend.ts` `hotplug: 'notified'`; `WM_DEVICECHANGE` in `src/main/index.ts` |
| Foreground program | `src/main/win-foreground.ts` (user32/kernel32 through koffi) |
| Follow audio | `src/main/loopback-audio.ts`, `src/capture/page.ts` `startAudio` |
| Display sleep | `src/main/desktop-idle.ts` (powercfg), `src/main/win-power.ts` (execution state) |
| Dynamic Lighting | `src/main/win-dynamic-lighting.ts` (registry through koffi) |
| Paths from the renderer | `src/main/shared/win32-path.ts`, `src/main/fs-guard.ts` (drive-letter paths only: no UNC, device or stream paths), `src/main/local-protocol.ts` |
| Autostart, shortcuts | `src/main/autostart.ts`, `src/main/win-shortcuts.ts` |
| Packaging | `scripts/package-win.mjs`, `scripts/lib/{ico,win-natives,win-package}.ts`, `packaging/win/` |
