/**
 * "Klang needs to update" (docs/01, forced update; docs/08): the desktop
 * app below `MIN_DESKTOP_VERSION` doesn't get the web, only this screen. Whether it applies is
 * decided once, at startup, before React paints (main.tsx); here, what the screen shows.
 */
import { desktopUpdateRequired, platform, type UpdateStatus } from '@klang/shared';

/** Decided once per page load: the bridge and its version don't change while it's open. */
export const updateRequired: boolean = desktopUpdateRequired(platform.desktop()?.version);

/**
 * How long the screen waits for the app to say something before offering the download by hand.
 * Checking takes a couple of seconds; a download in progress reports every few hundred
 * milliseconds. Silence this long means an app that doesn't report (before 0.0.7) or an updater
 * that got stuck.
 */
export const STALL_MS = 30_000;

/**
 * - `checking`: nothing known yet, or the app is asking GitHub.
 * - `downloading`: with its percent.
 * - `ready`: downloaded, it only takes restarting.
 * - `manual`: it can't update by itself: it failed, it says it's up to date (an app that the
 *   updater doesn't move, like one in development or on a system it no longer supports,
 *   docs/13) or it said nothing in `STALL_MS`. The way out is downloading it again.
 */
export type ForcedUpdatePhase = 'checking' | 'downloading' | 'ready' | 'manual';

export function forcedUpdatePhase(
  status: UpdateStatus | null,
  stalled: boolean,
): ForcedUpdatePhase {
  switch (status?.status) {
    case 'downloading':
      return 'downloading';
    case 'ready':
      return 'ready';
    case 'error':
    case 'up-to-date':
      return 'manual';
    case 'checking':
    case undefined:
      return stalled ? 'manual' : 'checking';
  }
}
