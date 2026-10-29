#!/bin/sh
# /usr/bin/evnia-precision-center: starts the app in /opt/evnia-precision-center.
#
# Cinnamon on Wayland: run through XWayland. Electron 44 talks Wayland natively in a Wayland session,
# and Cinnamon 6.4's compositor (Muffin) crashes the whole session when a client commits to a
# wl_subsurface whose actor is already gone (meta_wayland_subsurface_sync_actor_state ->
# meta_surface_actor_get_texture, SIGSEGV; seen 2026-10-24 with this app and with Firefox, so a
# Muffin bug, not Chromium's). Only when XWayland is up (DISPLAY set), and never over an
# --ozone-platform the caller passed.
set -e

APP=/opt/evnia-precision-center/evnia-precision-center

cinnamon=
case ":$(printf '%s' "${XDG_CURRENT_DESKTOP-}" | tr '[:lower:]' '[:upper:]'):" in
  *:X-CINNAMON:*|*:CINNAMON:*) cinnamon=1 ;;
esac

if [ -n "$cinnamon" ] && [ -n "${DISPLAY-}" ] && { [ "${XDG_SESSION_TYPE-}" = wayland ] || { [ -n "${WAYLAND_DISPLAY-}" ] && [ "${XDG_SESSION_TYPE-}" != x11 ]; }; }; then
  for arg in "$@"; do
    case "$arg" in --ozone-platform|--ozone-platform=*) exec "$APP" "$@" ;; esac
  done
  exec "$APP" --ozone-platform=x11 "$@"
fi
exec "$APP" "$@"
