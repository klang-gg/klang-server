/**
 * The inbox (docs/07, the top bar and the inbox): what's for you, behind one button at the top
 * right, with two tabs: notifications (what the bell used to hold) and saved messages.
 *
 * Its state lives here and not in the button because more than one thing opens it: the
 * button, Ctrl+I (⌘I on macOS) from anywhere, and on the phone the button in the header of
 * the conversation list. Only one of those buttons is ever mounted (`useInboxInBar`).
 */
import { platform } from '@klang/shared';
import { useSyncExternalStore } from 'react';
import { create } from 'zustand';

import { useNotificationBell } from './notifications.js';
import { isCommandShortcut, isSwitcherShortcut, type ShortcutPress } from './quick-switcher.js';

export type InboxTab = 'notifications' | 'saved';

interface InboxState {
  readonly open: boolean;
  readonly tab: InboxTab;
  /**
   * Opened with the keyboard shortcut: on closing with Escape, the focus goes back to where
   * it was (the composer, usually), not to the button, which the person never touched.
   */
  readonly fromShortcut: boolean;
}

export const useInbox = create<InboxState>(() => ({
  open: false,
  tab: 'notifications',
  fromShortcut: false,
}));

/**
 * Opens it. Without a tab, it opens on the notifications if there are unread ones (the red
 * number on the button promises them) and, if not, on the tab it was left on.
 */
export function openInbox(
  options: { readonly tab?: InboxTab; readonly fromShortcut?: boolean } = {},
): void {
  const unread = useNotificationBell.getState().unread > 0;
  useInbox.setState((state) => ({
    open: true,
    tab: options.tab ?? (unread ? 'notifications' : state.tab),
    fromShortcut: options.fromShortcut ?? false,
  }));
}

/**
 * The inbox buttons mounted now (at most one, but a list costs nothing). The shortcut only opens
 * the inbox if one of them is on screen: below 768 px in a server channel there's none, and in
 * a DM the conversation list's one is mounted but hidden; the panel would anchor to nothing or
 * to the corner, or open later when the button showed up.
 */
const inboxButtons = new Set<Element>();

/** For the button: registers its element while mounted (returns the cleanup). */
export function registerInboxButton(element: Element): () => void {
  inboxButtons.add(element);
  return () => {
    inboxButtons.delete(element);
  };
}

/** Whether an inbox button is mounted and visible (laid out: not `display: none` or inside one). */
export function inboxButtonVisible(): boolean {
  for (const element of inboxButtons) {
    if (element.isConnected && element.getClientRects().length > 0) return true;
  }
  return false;
}

export function closeInbox(): void {
  useInbox.setState({ open: false });
}

export function setInboxTab(tab: InboxTab): void {
  useInbox.setState({ tab });
}

/** On macOS the shortcut is ⌘I: by the desktop app's word, or the browser's. */
export const inboxOnMac = (): boolean =>
  platform.desktop()?.os === 'macos' || /Mac|iPhone|iPad/.test(navigator.userAgent);

/** Ctrl+I, or ⌘I on macOS, as in Discord. */
export function isInboxShortcut(press: ShortcutPress, mac: boolean): boolean {
  return isCommandShortcut(press, mac, 'i');
}

/**
 * Which of the app's own shortcuts this press would also trigger: the quick switcher's, the
 * inbox's, or none. For refusing a voice shortcut that clashes (voice-settings.tsx), it goes
 * through the same matching as those shortcuts (the layout's letter first), not the physical
 * key: on Dvorak, Ctrl+K is the key where QWERTY has V.
 */
export function appShortcutOf(press: ShortcutPress, mac: boolean): 'switcher' | 'inbox' | null {
  if (isSwitcherShortcut(press, mac)) return 'switcher';
  if (isInboxShortcut(press, mac)) return 'inbox';
  return null;
}

export function inboxShortcutLabel(): string {
  return inboxOnMac() ? '⌘I' : 'Ctrl+I';
}

// --- Where the button goes ---

/** The width from which the app has its columns side by side (Tailwind's `md`). */
const WIDE = '(min-width: 768px)';

function subscribeToWidth(onChange: () => void): () => void {
  const media = window.matchMedia(WIDE);
  media.addEventListener('change', onChange);
  return () => {
    media.removeEventListener('change', onChange);
  };
}

const isWide = (): boolean => window.matchMedia(WIDE).matches;

/**
 * Whether the inbox lives in the top bar. On the desktop always (the bar is the window's, and
 * it's there however narrow the window is); in the browser, from tablet width up. On a phone
 * there's no bar: the button goes in the header of the conversation list.
 */
export function useInboxInBar(): boolean {
  const wide = useSyncExternalStore(subscribeToWidth, isWide, () => true);
  return platform.isDesktop() || wide;
}
