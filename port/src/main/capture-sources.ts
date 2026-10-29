// Screen source selection for follow-video (09 §7.1; ARCHITECTURE "Linux integration").
//
// The vendor captured Screen.PrimaryScreen (09 §7.1). On X11 the primary display's desktopCapturer
// source is picked by display_id; on Wayland the ScreenCast portal returns the single source the user
// chose. The follow-audio source is chosen by parec itself (@DEFAULT_MONITOR@, audio-monitor.ts).
//
// Wayland grant reuse (impl-ambiglow §2.4 "Capture-host request"): every getDisplayMedia used to ask
// desktopCapturer again, i.e. show the portal's ScreenCast dialog on every FollowVideo start (a wake from
// idle, re-selecting FollowVideo, a re-plugged monitor). WebRTC's PipeWire capturer keeps the portal's
// restore token per source id for the life of the process (RestoreTokenManager, persist mode "transient")
// and passes it when a capturer is started for that id again; that is how Chromium avoids a second dialog
// between the picker and the capture. So the source the user granted is answered again on the next
// request, and the portal can restore the session without a dialog. When the portal cannot restore it, it
// shows the dialog as before. A grant is dropped when a start that used it fails and when the stream ends
// (the user stopped sharing from GNOME's indicator), so the next start asks afresh. Persisting across app
// runs (persist_mode 2) is not reachable: Electron exposes neither the persist mode nor the token.
//
// ScreenCast portal check (Wayland): not every desktop's portal backend implements ScreenCast (Cinnamon 6.4
// on Wayland: xapp and gtk only). Chromium then only reports "Failed to get sources" and the page
// "Invalid capture constraints", so before a start the portal is asked for its ScreenCast version:
//   gdbus call --session --dest org.freedesktop.portal.Desktop --object-path /org/freedesktop/portal/desktop
//              --method org.freedesktop.DBus.Properties.Get org.freedesktop.portal.ScreenCast version
// "No such interface" (no backend provides it) and an unowned portal name fail the start with a message that
// says so; any other failure (no gdbus, a timeout) leaves the decision to Chromium.

import type { CommandResult } from './child-process.ts';

export const SCREENCAST_PORTAL_ARGS: readonly string[] = Object.freeze([
  'call',
  '--session',
  '--dest',
  'org.freedesktop.portal.Desktop',
  '--object-path',
  '/org/freedesktop/portal/desktop',
  '--method',
  'org.freedesktop.DBus.Properties.Get',
  'org.freedesktop.portal.ScreenCast',
  'version',
]);

/** available: capture can ask the portal; missing: no ScreenCast backend; no-portal: xdg-desktop-portal is not running. */
export type ScreenCastPortalState = 'available' | 'missing' | 'no-portal' | 'unknown';

export function screenCastPortalState(r: CommandResult): ScreenCastPortalState {
  if (r.ok) return 'available';
  const why = r.error ?? '';
  if (/No such interface/i.test(why)) return 'missing';
  if (/ServiceUnknown|NameHasNoOwner/i.test(why)) return 'no-portal';
  return 'unknown';
}

/** The warning for a state that stops capture, or null. */
export function screenCastPortalProblem(state: ScreenCastPortalState, desktop: string | undefined): string | null {
  const on = desktop ? ` on this ${desktop} Wayland session` : ' on this Wayland session';
  if (state === 'missing')
    return `Screen capture unavailable: no xdg-desktop-portal backend${on} provides ScreenCast, so Follow Video and Ambiglow get no frames. Use an X11 session, or a desktop whose portal implements ScreenCast (GNOME, KDE, wlroots)`;
  if (state === 'no-portal') return `Screen capture unavailable: xdg-desktop-portal is not running${on}, so Follow Video and Ambiglow get no frames`;
  return null;
}

export interface ScreenSourceLike {
  id: string;
  display_id: string;
}

export function pickScreenSource<T extends ScreenSourceLike>(sources: readonly T[], primaryDisplayId: number | string): T | null {
  return sources.find((s) => s.display_id === String(primaryDisplayId)) ?? sources[0] ?? null;
}

/** What a display-media request is answered with (Electron's `{video: {id, name}}`). */
export interface ScreenSourceRef {
  id: string;
  name: string;
}

/** The Wayland screen grant of this run (see the header). */
export class ScreenGrant {
  #granted: ScreenSourceRef | null = null;
  #offered: ScreenSourceRef | null = null;
  #offeredFromGrant = false;

  /** The granted source, if any: answer the request with it instead of asking the portal again. */
  reuse(): ScreenSourceRef | null {
    if (this.#granted) {
      this.#offered = this.#granted;
      this.#offeredFromGrant = true;
    }
    return this.#granted;
  }

  /** The portal picker returned `source` for the current request. */
  picked(source: ScreenSourceRef): void {
    this.#offered = { id: source.id, name: source.name };
    this.#offeredFromGrant = false;
  }

  /** Frames flow for the current request: its source is the grant. */
  started(): void {
    if (this.#offered) this.#granted = this.#offered;
    this.#offered = null;
  }

  /** The current start failed (denied, timed out, no stream): a reused grant is not trusted again. */
  failed(): void {
    if (this.#offeredFromGrant) this.#granted = null;
    this.#offered = null;
    this.#offeredFromGrant = false;
  }

  /** The stream was ended by the user or the system: ask again next time. */
  ended(): void {
    this.#granted = null;
  }

  get granted(): ScreenSourceRef | null {
    return this.#granted;
  }
}
