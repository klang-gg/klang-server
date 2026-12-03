/**
 * The last thing chosen in the desktop's screen picker (components/desktop.tsx): its name
 * (the window's title) and whether it's a screen or a window. Voice uses it to know whether a
 * game is being shared and start in motion mode (lib/screen-stream.ts). In the browser
 * there's nothing: the picker is the browser's and doesn't say what was chosen.
 */
import type { CaptureSource, ScreenPickerRequest } from '@klang/shared';

import { isGameWindow } from './screen-stream.js';

/** How long a choice is valid: the time to open the capture and publish it. */
const VALID_MS = 60_000;

let last: {
  readonly name: string;
  readonly type: CaptureSource['type'];
  readonly at: number;
} | null = null;

export function rememberSource(source: CaptureSource | null): void {
  last = source ? { name: source.name, type: source.type, at: Date.now() } : null;
}

/** The source chosen a moment ago, or null. */
export function recentlyChosenSource(): {
  readonly name: string;
  readonly type: CaptureSource['type'];
} | null {
  if (!last || Date.now() - last.at > VALID_MS) return null;
  return { name: last.name, type: last.type };
}

/**
 * The game whose window is to be shared: its card's button asks for it
 * (components/activity.tsx) right before opening the picker, which brings it already chosen.
 * The usual share button doesn't ask for it: it opens the picker as always.
 */
const REQUEST_VALID_MS = 15_000;

let request: {
  readonly game: { readonly name: string; readonly executable: string };
  readonly at: number;
} | null = null;

export function requestGameWindow(
  game: { readonly name: string; readonly executable: string } | null,
): void {
  request = game ? { game, at: Date.now() } : null;
}

/** The game requested a moment ago, only once: the next picker no longer sees it. */
export function takeRequestedWindow(): {
  readonly name: string;
  readonly executable: string;
} | null {
  const current = request && Date.now() - request.at <= REQUEST_VALID_MS ? request.game : null;
  request = null;
  return current;
}

/**
 * Which of the sources is the game's window: the one the desktop says (by its HWND, on
 * Windows) or, if it doesn't know, the first window whose title is the game's.
 */
export function gameWindowSource(
  screenRequest: ScreenPickerRequest,
  game: { readonly name: string; readonly executable: string },
): string | null {
  const windows = screenRequest.sources.filter((f) => f.type === 'window');
  const exact = windows.find((f) => f.id === screenRequest.gameWindowId);
  if (exact) return exact.id;
  return windows.find((f) => isGameWindow(f.name, game))?.id ?? null;
}
