/**
 * The channel column's width (the server's channels, direct messages and Discover), dragged
 * from its edge and kept **on each device** (docs/02, the per-device `localStorage` section): it
 * depends on the screen, narrow on a laptop and wide on a big monitor.
 *
 * It's a CSS variable (`--spacing-sidebar`, the one `w-sidebar` reads): dragging changes it on
 * the root and nothing in React repaints. `public/appearance.js` applies the saved one before
 * the first frame, with the same limits.
 */

export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 400;
export const SIDEBAR_DEFAULT = 264;
const KEY = 'klang:sidebar-width';
/** The variable it's set on, on `<html>`: an appearance doesn't touch it (lib/appearance.ts). */
export const SIDEBAR_WIDTH_VARIABLE = '--spacing-sidebar';
const VARIABLE = SIDEBAR_WIDTH_VARIABLE;

/** A width within the limits, in whole pixels. */
export function clampSidebarWidth(width: number): number {
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)));
}

/** The saved width, or the usual one if there's none or it isn't valid. */
export function savedSidebarWidth(): number {
  try {
    const width = Number(window.localStorage.getItem(KEY));
    return Number.isInteger(width) && width >= SIDEBAR_MIN && width <= SIDEBAR_MAX
      ? width
      : SIDEBAR_DEFAULT;
  } catch {
    return SIDEBAR_DEFAULT;
  }
}

/** Shows that width at once (while dragging), without saving it. */
export function applySidebarWidth(width: number): void {
  document.documentElement.style.setProperty(VARIABLE, `${String(clampSidebarWidth(width))}px`);
}

/** Shows and keeps it on this device. The usual width isn't stored: it's the default. */
export function saveSidebarWidth(width: number): void {
  const clamped = clampSidebarWidth(width);
  applySidebarWidth(clamped);
  try {
    if (clamped === SIDEBAR_DEFAULT) window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, String(clamped));
  } catch {
    // No storage (strict private mode): it holds for this visit only.
  }
}
