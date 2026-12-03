/**
 * The mute and deafen shortcuts (docs/05, mute and deafen shortcuts).
 *
 * They're stored on this device (`klang:shortcuts:*`; docs/02) and do the same as the buttons on
 * your card, with their sounds. On desktop the system hears them, with the window behind or
 * minimized (the `atajosDeVoz` bridge); in the browser, or with an app version that doesn't
 * have it, only with the page in front.
 *
 * With the focus on a Klang text field, a shortcut that's a letter (without Ctrl, Alt or ⌘)
 * does nothing: you're typing (`interferesWithTyping`).
 */
import {
  SHORTCUT_ACTIONS,
  NO_SHORTCUTS,
  matchesShortcut,
  interferesWithTyping,
  parseShortcut,
  platform,
  keybindFromButton,
  type ShortcutAction,
  type Shortcut,
  type VoiceShortcuts,
} from '@klang/shared';
import { useEffect } from 'react';
import { create } from 'zustand';

import { readItem } from './stored-item.js';
import { toggleDeafen, toggleMute } from './voice.js';

const KEY: Readonly<Record<ShortcutAction, string>> = {
  mute: 'klang:shortcuts:mute',
  deafen: 'klang:shortcuts:deafen',
};

function readStored(): VoiceShortcuts {
  const read: Record<ShortcutAction, string | null> = { ...NO_SHORTCUTS };
  for (const action of SHORTCUT_ACTIONS) {
    try {
      const stored = readItem(localStorage, KEY[action]);
      read[action] = parseShortcut(stored) ? stored : null;
    } catch {
      // Without storage, without shortcuts.
    }
  }
  return read;
}

interface ShortcutsState {
  readonly shortcuts: VoiceShortcuts;
  /** Settings is waiting for a key: meanwhile, no shortcut does anything. */
  readonly capturing: boolean;
}

export const useVoiceShortcuts = create<ShortcutsState>(() => ({
  shortcuts: readStored(),
  capturing: false,
}));

export function setVoiceShortcut(action: ShortcutAction, shortcut: string | null): void {
  const valid = shortcut !== null && parseShortcut(shortcut) !== null ? shortcut : null;
  useVoiceShortcuts.setState((state) => ({ shortcuts: { ...state.shortcuts, [action]: valid } }));
  try {
    if (valid === null) localStorage.removeItem(KEY[action]);
    else localStorage.setItem(KEY[action], valid);
  } catch {
    // It holds while the page lasts.
  }
}

export function setCapturingShortcut(capturing: boolean): void {
  useVoiceShortcuts.setState({ capturing });
}

const DO: Readonly<Record<ShortcutAction, () => void>> = {
  mute: toggleMute,
  deafen: toggleDeafen,
};

/** A text field: there a letter is for typing. */
function isEditable(element: Element | null): boolean {
  const html = element as HTMLElement | null;
  return (
    html?.isContentEditable === true ||
    html?.tagName === 'INPUT' ||
    html?.tagName === 'TEXTAREA' ||
    html?.tagName === 'SELECT'
  );
}

/** Whether, with the focus where it is, the shortcut is for typing and not for voice. */
function typing(shortcut: Shortcut, focus: Element | null): boolean {
  return document.hasFocus() && isEditable(focus) && interferesWithTyping(shortcut);
}

function run(action: ShortcutAction): void {
  const { shortcuts, capturing } = useVoiceShortcuts.getState();
  const shortcut = parseShortcut(shortcuts[action]);
  if (capturing || !shortcut || typing(shortcut, document.activeElement)) return;
  DO[action]();
}

/** The parsed shortcuts, by action, from what's stored now. */
function parsed(): [ShortcutAction, Shortcut][] {
  const { shortcuts } = useVoiceShortcuts.getState();
  return SHORTCUT_ACTIONS.flatMap((action) => {
    const shortcut = parseShortcut(shortcuts[action]);
    return shortcut ? [[action, shortcut] as [ShortcutAction, Shortcut]] : [];
  });
}

/** With the page in front: the key or the button, from the browser's event. */
function listenInPage(): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || useVoiceShortcuts.getState().capturing) return;
    for (const [action, shortcut] of parsed()) {
      if (!matchesShortcut(shortcut, event.code, event)) continue;
      if (isEditable(event.target as Element | null) && interferesWithTyping(shortcut)) return;
      event.preventDefault();
      DO[action]();
      return;
    }
  };
  // An assigned button stops doing its own thing on the page ("back" doesn't navigate), like
  // the push-to-talk one (docs/05).
  const shortcutOf = (event: MouseEvent): ShortcutAction | null => {
    const key = keybindFromButton(event.button);
    if (key === null) return null;
    return parsed().find(([, shortcut]) => matchesShortcut(shortcut, key, event))?.[0] ?? null;
  };
  const onMouseDown = (event: MouseEvent): void => {
    if (useVoiceShortcuts.getState().capturing) return;
    const action = shortcutOf(event);
    if (action === null) return;
    event.preventDefault();
    DO[action]();
  };
  const withoutItsEffect = (event: MouseEvent): void => {
    if (!useVoiceShortcuts.getState().capturing && shortcutOf(event) !== null) {
      event.preventDefault();
    }
  };
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('mousedown', onMouseDown, { capture: true });
  window.addEventListener('mouseup', withoutItsEffect, { capture: true });
  window.addEventListener('auxclick', withoutItsEffect, { capture: true });
  return () => {
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('mousedown', onMouseDown, { capture: true });
    window.removeEventListener('mouseup', withoutItsEffect, { capture: true });
    window.removeEventListener('auxclick', withoutItsEffect, { capture: true });
  };
}

const globalShortcuts = platform.desktop()?.voiceShortcuts;

/** On desktop: the system hears them and notifies through the bridge. */
function listenInSystem(bridge: NonNullable<typeof globalShortcuts>): () => void {
  const stopListening = bridge.onPress(run);
  let applied: VoiceShortcuts | null = null;
  const sync = ({ shortcuts: current }: ShortcutsState): void => {
    if (current === applied) return;
    applied = current;
    bridge.set(current);
  };
  sync(useVoiceShortcuts.getState());
  const stopSyncing = useVoiceShortcuts.subscribe(sync);
  return () => {
    stopListening();
    stopSyncing();
    bridge.set(NO_SHORTCUTS);
  };
}

/** The shortcuts work while there's a session. It goes in the shell, once. */
export function useVoiceShortcutsListener(withSession: boolean): void {
  useEffect(() => {
    if (!withSession) return;
    return globalShortcuts ? listenInSystem(globalShortcuts) : listenInPage();
  }, [withSession]);
}
