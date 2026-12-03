/**
 * System notifications in the browser (18 October 2026): the permission and the invitation
 * to grant it.
 *
 * Browsers don't let you ask for the permission without a gesture from the person (and they
 * punish whoever asks on load), so here it's never asked by itself: "Turn on" asks for it in
 * Settings › Notifications or in the invitation, which shows once, when a notification has
 * really been missed (someone wrote to you with the tab in the background) and not before. In
 * the desktop app none of this is needed: Electron grants the permission.
 */
import { platform } from '@klang/shared';
import { create } from 'zustand';

import { readItem } from './stored-item.js';

/** `unsupported`: the browser has no notifications (Safari on iPhone without installing the web, e.g.). */
export type BrowserNotificationPermission = NotificationPermission | 'unsupported';

const INVITATION_KEY = 'klang:notifications:invite';

function currentPermission(): BrowserNotificationPermission {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

function invitationAnswered(): boolean {
  try {
    return readItem(localStorage, INVITATION_KEY) !== null;
  } catch {
    return false;
  }
}

interface BrowserNotificationsState {
  readonly permission: BrowserNotificationPermission;
  /** The strip that invites to turn them on, in view. */
  readonly inviting: boolean;
}

export const useBrowserNotifications = create<BrowserNotificationsState>(() => ({
  permission: platform.isDesktop() ? 'granted' : currentPermission(),
  inviting: false,
}));

/**
 * If the permission is removed or granted from the address bar's padlock, the browser tells
 * (without asking it every so often): Settings shows it at once.
 */
if (!platform.isDesktop() && typeof navigator !== 'undefined' && 'permissions' in navigator) {
  void navigator.permissions
    .query({ name: 'notifications' })
    .then((status) => {
      status.onchange = () => {
        useBrowserNotifications.setState({ permission: currentPermission() });
      };
    })
    .catch(() => undefined);
}

/** Whether a system notification can show here right now. */
export function notificationsAllowed(): boolean {
  return platform.isDesktop() || currentPermission() === 'granted';
}

/** Don't invite again: they've already said yes, no, or the browser has decided. */
function answerInvitation(): void {
  try {
    localStorage.setItem(INVITATION_KEY, '1');
  } catch {
    // It's removed anyway while the page lasts.
  }
  useBrowserNotifications.setState({ inviting: false });
}

/**
 * Asks for the permission. Only from a click: without a gesture, the browser denies it
 * without asking. Whatever it answers also answers the invitation.
 */
export async function requestNotificationPermission(): Promise<void> {
  if (typeof Notification === 'undefined') return;
  try {
    await Notification.requestPermission();
  } catch {
    // An old browser with the callback version: whatever is left is fine.
  }
  useBrowserNotifications.setState({ permission: currentPermission() });
  answerInvitation();
}

export function dismissNotificationInvite(): void {
  answerInvitation();
}

/**
 * Someone wrote to you with the tab in the background and a notification would have shown,
 * but the browser doesn't have permission yet: it's invited once to grant it. When blocked
 * it's no longer invited (it's only unblocked by hand, and Settings says how).
 */
export function onNotificationMissed(): void {
  if (platform.isDesktop() || currentPermission() !== 'default' || invitationAnswered()) return;
  if (!useBrowserNotifications.getState().inviting) {
    useBrowserNotifications.setState({ inviting: true });
  }
}
