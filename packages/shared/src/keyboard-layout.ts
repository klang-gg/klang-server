/**
 * From the key Settings stores to the one the desktop's global hook hears on Windows
 * (docs/05, mute and deafen shortcuts).
 *
 * Settings stores `KeyboardEvent.code`: the key's **position** ("BracketLeft" is the one
 * to the right of P, whatever it says on it). But on Windows `uiohook-napi` doesn't give
 * the position: it translates the virtual key (VK) the keyboard layout produces into the
 * key that VK would have on a US keyboard. On a Spanish keyboard, the one to the right of
 * P is VK_OEM_1 ("`^"), which in the US is ";": uiohook says "Semicolon" and the
 * "BracketLeft" shortcut was never heard. The same with almost all punctuation, and with
 * letters on AZERTY or QWERTZ.
 *
 * So, on Windows, the position is turned into its scan code (`ESCANEO`), Windows says
 * which VK it gives with the current layout (`MapVirtualKey`, in the main process), and
 * from the VK the uiohook key is derived the way uiohook does it (`uiohookKeyFromVk`).
 * uiohook's keys are the US scan codes, so both tables come from the same list. What
 * doesn't depend on the layout (F1-F24, arrows, the numeric keypad, the modifiers)
 * doesn't go through here.
 */

/** Scan code (set 1, Windows') of each position that changes with the layout. */
export const SCAN_CODES: Readonly<Record<string, number>> = {
  Backquote: 0x29,
  Digit1: 0x02,
  Digit2: 0x03,
  Digit3: 0x04,
  Digit4: 0x05,
  Digit5: 0x06,
  Digit6: 0x07,
  Digit7: 0x08,
  Digit8: 0x09,
  Digit9: 0x0a,
  Digit0: 0x0b,
  Minus: 0x0c,
  Equal: 0x0d,
  KeyQ: 0x10,
  KeyW: 0x11,
  KeyE: 0x12,
  KeyR: 0x13,
  KeyT: 0x14,
  KeyY: 0x15,
  KeyU: 0x16,
  KeyI: 0x17,
  KeyO: 0x18,
  KeyP: 0x19,
  BracketLeft: 0x1a,
  BracketRight: 0x1b,
  KeyA: 0x1e,
  KeyS: 0x1f,
  KeyD: 0x20,
  KeyF: 0x21,
  KeyG: 0x22,
  KeyH: 0x23,
  KeyJ: 0x24,
  KeyK: 0x25,
  KeyL: 0x26,
  Semicolon: 0x27,
  Quote: 0x28,
  Backslash: 0x2b,
  KeyZ: 0x2c,
  KeyX: 0x2d,
  KeyC: 0x2e,
  KeyV: 0x2f,
  KeyB: 0x30,
  KeyN: 0x31,
  KeyM: 0x32,
  Comma: 0x33,
  Period: 0x34,
  Slash: 0x35,
  IntlBackslash: 0x56,
};

/** The `<>` key of European keyboards (VK_OEM_102): uiohook calls it `VC_LESSER_GREATER`. */
const LESS_GREATER = 0x0e46;

/** The punctuation VKs, with the uiohook key they give (its Windows table). */
const PUNCTUATION: Readonly<Record<number, number>> = {
  0xba: SCAN_CODES['Semicolon'] ?? 0, // VK_OEM_1
  0xbb: SCAN_CODES['Equal'] ?? 0, // VK_OEM_PLUS
  0xbc: SCAN_CODES['Comma'] ?? 0, // VK_OEM_COMMA
  0xbd: SCAN_CODES['Minus'] ?? 0, // VK_OEM_MINUS
  0xbe: SCAN_CODES['Period'] ?? 0, // VK_OEM_PERIOD
  0xbf: SCAN_CODES['Slash'] ?? 0, // VK_OEM_2
  0xc0: SCAN_CODES['Backquote'] ?? 0, // VK_OEM_3
  0xdb: SCAN_CODES['BracketLeft'] ?? 0, // VK_OEM_4
  0xdc: SCAN_CODES['Backslash'] ?? 0, // VK_OEM_5
  0xdd: SCAN_CODES['BracketRight'] ?? 0, // VK_OEM_6
  0xde: SCAN_CODES['Quote'] ?? 0, // VK_OEM_7
  0xe2: LESS_GREATER, // VK_OEM_102
};

/** The uiohook key (on Windows) that comes from a VK, or null if it isn't one of these. */
export function uiohookKeyFromVk(vk: number): number | null {
  // Letters: the VK is their upper case in ASCII.
  if (vk >= 0x41 && vk <= 0x5a) return SCAN_CODES[`Key${String.fromCharCode(vk)}`] ?? null;
  // Numbers on the top row: the VK is their digit in ASCII.
  if (vk >= 0x30 && vk <= 0x39) return SCAN_CODES[`Digit${String.fromCharCode(vk)}`] ?? null;
  return PUNCTUATION[vk] ?? null;
}

/**
 * Whether the key depends on the layout (and Windows has to be asked). Only the ones in
 * the table: with `in`, `constructor` or `toString` (any object inherits them) also said
 * yes, and their "scan code" was a function that ended up in the PowerShell of
 * apps/desktop/src/main/input-hook.ts (the web sends the `code`).
 */
export function dependsOnLayout(code: string): boolean {
  return Object.hasOwn(SCAN_CODES, code);
}
