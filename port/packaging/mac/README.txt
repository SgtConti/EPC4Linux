Evnia Precision Center Offline - unofficial macOS build of the offline port

* Unofficial. This is an independent project, not affiliated with, authorised,
  endorsed or supported by Philips, Top Victory Investments Ltd. (TPV/MMD) or
  Zeasn. "Philips", "Evnia" and "Ambiglow" are trademarks of their respective
  owners and are used only to describe compatibility.

* Personal use only. This archive was built from your own lawfully obtained
  copy of Evnia Precision Center 1.13.0: it contains the vendor's user
  interface and data files, patched to work offline. Keep it for your own use
  on your own computers; do not redistribute it.

* Offline. The app makes no network connection. The one exception is opt-in:
  Follow Video can send its colours to a Hubitat hub or Home Assistant on your
  local network (off by default).

* The monitor's USB upstream cable must be connected to this Mac: the macOS
  build talks to the monitor over its USB-DDC bridge only.

* No warranty. Provided "as is". Changing monitor settings over DDC/CI and USB
  is at your own risk; "Reset profile" and "Factory reset" also reset the
  monitor itself.

The port's own code is licensed under the MIT License. That licence does not
extend to the vendor's software or to material extracted from it.


INSTALLING

This archive is for @ARCH_LABEL@ Macs (@ARCH@). It needs macOS 13 Ventura or
later; follow audio needs macOS 14.2 or later.

1. Drag "Evnia Precision Center Offline.app" into Applications.

2. Open it. The app is not signed by an Apple developer and not notarized, so
   macOS refuses the first start. Open System Settings > Privacy & Security,
   scroll down to the message about "Evnia Precision Center Offline" and
   choose "Open Anyway", then confirm.

   If macOS says instead that the app "is damaged and can't be opened", it
   only means the download is quarantined. In Terminal:

     xattr -dr com.apple.quarantine "/Applications/Evnia Precision Center Offline.app"

   and open it again.

3. The app lives in the menu bar (the Evnia icon). Closing the window hides it
   there; "Exit" in the icon's menu, or Cmd+Q, quits it.

4. Follow video (Ambiglow) records the screen to pick the colours, and follow
   audio records what the Mac plays. The first use asks for "Screen & System
   Audio Recording" (System Settings > Privacy & Security). Allow it, then
   quit and reopen the app. Without it Follow video only sees the desktop
   picture. Follow video captures the main display (the one with the menu
   bar); make the Evnia the main display in System Settings > Displays if it
   is not.

To update, quit the app and replace it in Applications with the newer one.
Settings and profiles are kept. macOS may ask for the recording permission
again after an update.


WHAT IS DIFFERENT ON macOS

* DDC/CI over USB only (no DDC/CI over the graphics card): connect the
  monitor's USB upstream cable.
* Themes bound to applications do not switch automatically: the macOS build
  cannot see which application is in front yet.
* Start with the system: a login item (~/Library/LaunchAgents/
  local.evnia-precision-center.offline.login.plist). macOS lists it under
  System Settings > General > Login Items.


FILES AND LOGS

~/Library/Application Support/evnia-offline/          UI settings
~/Library/Application Support/evnia-offline/logs/     application log
~/Library/Application Support/EvniaServe-offline/     themes, profiles, config
~/Library/Application Support/EvniaServe-offline/logs/  backend log
                                                      (monitor discovery, USB)


COMMAND LINE AND mpv

  "/Applications/Evnia Precision Center Offline.app/Contents/MacOS/Evnia Precision Center Offline" --ambiglow=FollowVideo

switches the Ambiglow effect (also off, restore, or an effect name) and starts
the app hidden if it is not running. examples/mpv-ambiglow.lua does this while
mpv plays a video: copy it to ~/.config/mpv/scripts/ and set command= in
~/.config/mpv/script-opts/mpv-ambiglow.conf to the path above.


UNINSTALLING

Quit the app, then move it from Applications to the Trash. To remove your
settings too, delete the two folders above and the login item file.
