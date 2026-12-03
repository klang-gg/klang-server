/**
 * The mute and deafen shortcuts (docs/05, mute and deafen shortcuts).
 *
 * A shortcut is a key or a mouse button with its modifiers, stored as text: the modifiers in
 * a fixed order and then the key, separated by `+` ("Control+Shift+KeyM", "Alt+Mouse4",
 * "F13"). The key is the browser's `KeyboardEvent.code`, and the button, `MouseN` as in the
 * push-to-talk key (push-to-talk.ts): the middle one or a side one.
 *
 * Here's everything that doesn't depend on where it's heard: parsing it, writing it,
 * whether a press matches it and whether it clashes with another. The web (Settings and
 * the focused tab) and the desktop app (the global hook) use it.
 */
import { buttonFromKeybind, keybindFromButton } from './push-to-talk.js';

/** What each shortcut does. */
export const SHORTCUT_ACTIONS = ['mute', 'deafen'] as const;

export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number];

/** A person's shortcuts on this device; `null`, no shortcut. */
export type VoiceShortcuts = Readonly<Record<ShortcutAction, string | null>>;

export const NO_SHORTCUTS: VoiceShortcuts = { mute: null, deafen: null };

export function isShortcutAction(value: unknown): value is ShortcutAction {
  return (SHORTCUT_ACTIONS as readonly unknown[]).includes(value);
}

/** The modifiers, in the order they're written. */
const MODIFIERS = ['Control', 'Alt', 'Shift', 'Meta'] as const;

type Modifier = (typeof MODIFIERS)[number];

/** A parsed shortcut. */
export interface Shortcut {
  readonly control: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  /** The key's `code` ("KeyM") or the button ("Mouse4"). */
  readonly key: string;
}

/** What a press brings, in the browser or in the desktop's hook. */
export interface Modifiers {
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
}

/** The keys that are modifiers, by their `code`, with the modifier they are. */
const MODIFIER_KEYS: Readonly<Record<string, Modifier>> = {
  ControlLeft: 'Control',
  ControlRight: 'Control',
  AltLeft: 'Alt',
  AltRight: 'Alt',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  MetaLeft: 'Meta',
  MetaRight: 'Meta',
  OSLeft: 'Meta',
  OSRight: 'Meta',
};

/** A keyboard key as `KeyboardEvent.code` gives it: letters and numbers, short. */
const KEY_CODE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

/** The cap of what's stored: four modifiers and the longest key fit easily. */
export const SHORTCUT_MAX_LENGTH = 80;

/** A modifier key ("ShiftLeft") or a modifier's name ("Shift"). */
function isModifier(code: string): boolean {
  return Object.hasOwn(MODIFIER_KEYS, code) || (MODIFIERS as readonly string[]).includes(code);
}

/** "Control+Shift+KeyM" → the shortcut; anything without that shape, null. */
export function parseShortcut(text: string | null | undefined): Shortcut | null {
  if (typeof text !== 'string' || text === '' || text.length > SHORTCUT_MAX_LENGTH) {
    return null;
  }
  const parts = text.split('+');
  const key = parts.pop() ?? '';
  // The modifiers, without repeats and in their order.
  let next = 0;
  const pressed = new Set<Modifier>();
  for (const part of parts) {
    const index = (MODIFIERS as readonly string[]).indexOf(part);
    if (index < next) return null;
    pressed.add(part as Modifier);
    next = index + 1;
  }
  const isButton = key.startsWith('Mouse');
  if (isButton ? buttonFromKeybind(key) === null : !KEY_CODE.test(key) || isModifier(key)) {
    return null;
  }
  return {
    control: pressed.has('Control'),
    alt: pressed.has('Alt'),
    shift: pressed.has('Shift'),
    meta: pressed.has('Meta'),
    key,
  };
}

export function formatShortcut(shortcut: Shortcut): string {
  const pressed: readonly boolean[] = [
    shortcut.control,
    shortcut.alt,
    shortcut.shift,
    shortcut.meta,
  ];
  return [...MODIFIERS.filter((_, i) => pressed[i]), shortcut.key].join('+');
}

/** Whether it's a shortcut text that can be stored. */
export function isValidShortcut(text: string): boolean {
  return parseShortcut(text) !== null;
}

function withModifiers(event: Modifiers, key: string): string {
  return formatShortcut({
    control: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
    meta: event.metaKey,
    key,
  });
}

/**
 * From the browser's `keydown` to the shortcut that's stored. A modifier alone (Ctrl held
 * while looking for the combination) isn't a shortcut yet: null.
 */
export function shortcutFromKey(event: Modifiers & { readonly code: string }): string | null {
  if (isModifier(event.code) || !KEY_CODE.test(event.code)) return null;
  return withModifiers(event, event.code);
}

/** From the browser's `mousedown` to the shortcut; left and right aren't allowed: null. */
export function shortcutFromButton(event: Modifiers & { readonly button: number }): string | null {
  const button = keybindFromButton(event.button);
  return button === null ? null : withModifiers(event, button);
}

/** Whether a press's modifiers are exactly the shortcut's. */
export function sameModifiers(shortcut: Shortcut, event: Modifiers): boolean {
  return (
    shortcut.control === event.ctrlKey &&
    shortcut.alt === event.altKey &&
    shortcut.shift === event.shiftKey &&
    shortcut.meta === event.metaKey
  );
}

/** Whether a browser press (key or button, already as text) matches the shortcut. */
export function matchesShortcut(shortcut: Shortcut, key: string, event: Modifiers): boolean {
  return shortcut.key === key && sameModifiers(shortcut, event);
}

/**
 * Whether two stored shortcuts clash: they're the same combination (written the same or
 * not: they're compared parsed).
 */
export function shortcutsClash(a: string | null, b: string | null): boolean {
  const first = parseShortcut(a);
  const second = parseShortcut(b);
  return first !== null && second !== null && formatShortcut(first) === formatShortcut(second);
}

/**
 * Whether a shortcut clashes with the push-to-talk key, which is heard without looking at
 * modifiers: if it's the same key (or button), or if the push-to-talk one is a modifier the
 * shortcut carries (with Ctrl to talk, Ctrl+M would open the microphone).
 */
export function clashesWithPushToTalk(shortcut: string | null, pttKey: string | null): boolean {
  const parsed = parseShortcut(shortcut);
  if (parsed === null || !pttKey) return false;
  if (parsed.key === pttKey) return true;
  const modifier = MODIFIER_KEYS[pttKey];
  if (modifier === undefined) return false;
  const pressed: Readonly<Record<Modifier, boolean>> = {
    Control: parsed.control,
    Alt: parsed.alt,
    Shift: parsed.shift,
    Meta: parsed.meta,
  };
  return pressed[modifier];
}

/**
 * Whether the shortcut gets in the way of typing: without Ctrl, Alt or ⌘, a key that isn't a
 * function key (F1-F24) is a letter, a number or something that moves the cursor. With the
 * focus on a Klang text field, that shortcut does nothing (docs/05). A mouse button doesn't
 * get in the way.
 */
export function interferesWithTyping(shortcut: Shortcut): boolean {
  if (shortcut.control || shortcut.alt || shortcut.meta) return false;
  if (buttonFromKeybind(shortcut.key) !== null) return false;
  return !/^F\d{1,2}$/.test(shortcut.key);
}

/** Whether the shortcut is a mouse button; its number in uiohook's numbering (3, 4 or 5). */
export function shortcutMouseButton(shortcut: Shortcut): number | null {
  return buttonFromKeybind(shortcut.key);
}
