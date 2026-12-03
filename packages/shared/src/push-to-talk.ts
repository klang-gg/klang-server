/**
 * The push-to-talk key (docs/05) as it's stored in `pttKeybind`.
 *
 * A key is its `KeyboardEvent.code` ("KeyV", "Space", "F24"…), as always. A mouse button
 * is `Mouse` and its number in the usual numbering of games, which is uiohook's (the
 * desktop's global hook): 1 left, 2 right, 3 middle, 4 and 5 the side ones ("back" and
 * "forward"). No keyboard `code` starts with "Mouse", so keys stored before keep working
 * as they are.
 *
 * Left and right aren't allowed: with them assigned, every click in the app would open
 * the microphone (and, in the browser, taking away what they do would break the page).
 */

/** The buttons that can be assigned: the middle one and the two side ones. */
export const PTT_MOUSE_BUTTONS = [3, 4, 5] as const;

export type PttMouseButton = (typeof PTT_MOUSE_BUTTONS)[number];

const PREFIX = 'Mouse';

function isPttButton(num: number): num is PttMouseButton {
  return (PTT_MOUSE_BUTTONS as readonly number[]).includes(num);
}

/** "Mouse4" → 4. A keyboard key, or a button that isn't allowed, → null. */
export function buttonFromKeybind(code: string | null | undefined): PttMouseButton | null {
  if (!code?.startsWith(PREFIX)) return null;
  const rest = code.slice(PREFIX.length);
  if (!/^\d$/.test(rest)) return null;
  const num = Number(rest);
  return isPttButton(num) ? num : null;
}

/**
 * From the browser's `MouseEvent.button` (0 left, 1 middle, 2 right, 3 back, 4 forward)
 * to what's stored. The ones that aren't allowed, null.
 */
export function keybindFromButton(button: number): string | null {
  const num = button === 1 ? 3 : button >= 3 ? button + 1 : null;
  return num !== null && isPttButton(num) ? PREFIX + String(num) : null;
}

/** The other way round: the `MouseEvent.button` of a stored button, or null if it's a key. */
export function browserButtonFromKeybind(code: string | null | undefined): number | null {
  const stored = buttonFromKeybind(code);
  if (stored === null) return null;
  return stored === 3 ? 1 : stored - 1;
}

/**
 * Whether it can be stored as the push-to-talk key: any keyboard `code`, or one of the
 * allowed buttons. A "Mouse1" (the left one) or a "Mouse7", no.
 */
export function isValidPttKeybind(code: string): boolean {
  return code.length > 0 && (!code.startsWith(PREFIX) || buttonFromKeybind(code) !== null);
}
