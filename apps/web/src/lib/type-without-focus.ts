/**
 * Entering a chat and starting to type (October 2026): a key that
 * types, pressed with no field focused, goes to the message box, as in Discord. And
 * pasting, the same.
 *
 * Here we only decide whether it applies; the composer listens and moves the focus. The key
 * isn't repeated by hand: when the focus moves in the `keydown`, the browser types the
 * character in the new field (that way it also works with accents and dead keys).
 *
 * What isn't touched, so as not to break the keyboard:
 * - With Ctrl, ⌘ or Alt (shortcuts); AltGr does type (the @ of a Spanish keyboard).
 * - The space: with a focused button it presses it, and in a list it scrolls.
 * - A focused text field, or something that uses the letters to move (menus, option lists,
 *   tabs, sliders).
 * - With a dialog, a menu or a dropdown open on top.
 */

/** What matters of a `KeyboardEvent` (so it can be tested without a browser). */
export interface KeyPress {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isComposing: boolean;
  readonly defaultPrevented: boolean;
  /** AltGr (which on Windows arrives as Ctrl + Alt). */
  readonly altGr: boolean;
}

/** Whether the key types something, without being a shortcut. */
export function isTypingKey(key: KeyPress): boolean {
  if (key.defaultPrevented || key.isComposing) return false;
  if (key.metaKey) return false;
  if (!key.altGr && (key.ctrlKey || key.altKey)) return false;
  if (key.key === ' ') return false;
  // A dead key (the accent before the "a") too: the letter arrives after it.
  return key.key.length === 1 || key.key === 'Dead';
}

/** The roles that use the letters to move or that are a layer on top. */
const KEEP_THE_KEYS = [
  'menu',
  'menubar',
  'listbox',
  'tree',
  'grid',
  'tablist',
  'radiogroup',
  'slider',
  'spinbutton',
  'combobox',
  'dialog',
  'alertdialog',
]
  .map((role) => `[role="${role}"]`)
  .join(', ');

/** What, when open, is above the conversation. */
const LAYER_ON_TOP = '[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]';

function isEditable(element: Element): boolean {
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  const tag = element.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * Whether nothing has the focus to type and there's nothing on top: then what's typed can
 * go to the message box.
 */
export function nothingListensToKeyboard(doc: Document): boolean {
  const active = doc.activeElement;
  if (active && active !== doc.body) {
    if (isEditable(active)) return false;
    if (active.closest(KEEP_THE_KEYS)) return false;
  }
  return doc.querySelector(LAYER_ON_TOP) === null;
}
