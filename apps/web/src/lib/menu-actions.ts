/**
 * What the right-click menu options that don't belong to a single screen do (docs/08, right-click
 * menus): copying, marking as read and mentioning someone from outside the composer.
 */
import { markChannelsRead as markChannelsReadInClient } from '@klang/client/mark-read';
import { showToast } from '@klang/ui';

import { translate } from '../i18n/index.js';

import { ApiRequestError } from './api.js';

/**
 * Copies to the clipboard. If the browser doesn't allow it (without permission, outside
 * HTTPS), it says so in a notice: a "Copy" that doesn't copy and says nothing is worse than
 * not having it. Returns whether it was copied, for whoever gives their own answer in place
 * ("Copied").
 */
export async function toClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    showToast(translate('notices.copyFailed', { ns: 'common' }), { kind: 'error' });
    return false;
  }
}

/**
 * Copies and confirms it with a floating notice ("ID copied", docs/08): what's copied from a
 * menu leaves no other trace, because the menu closes when picking.
 */
export function copyWithNotice(text: string, notice: string): void {
  void toClipboard(text).then((copied) => {
    if (copied) showToast(notice);
  });
}

/** What "Copy ID" copies: the compatible id (compat-ids.ts). */
export { copyableId, copyableRoleId } from './compat-ids.js';

/**
 * What fails after the menu has closed has nowhere to be said: it goes in an error notice,
 * with what the API says (already in its language) or, if not, `fallback`.
 */
export function notifyFailure(error: unknown, fallback: string): void {
  showToast(error instanceof ApiRequestError ? error.message : fallback, { kind: 'error' });
}

/** A server channel's address, to paste it somewhere else. */
export function channelLink(guildId: string, channelId: string): string {
  return `${window.location.origin}/servers/${guildId}/${channelId}`;
}

/**
 * Marks some channels as read (a server's, a category's, a conversation): the logic is
 * @klang/client's (shared with the phone); here, the web's notice when the API says no.
 */
export function markChannelsRead(channelIds: readonly string[]): void {
  markChannelsReadInClient(channelIds, () => {
    showToast(translate('notices.markReadFailed', { ns: 'common' }), { kind: 'error' });
  });
}

/** Someone to mention: their id and the name they're seen with where you type. */
export interface Mentionable {
  readonly id: string;
  readonly name: string;
}

type Listener = (user: Mentionable) => boolean;
const listeners = new Set<Listener>();

/**
 * The visible composer signs up here to receive "Mention" from a person's menu. Returns
 * how to unsubscribe. The listener says whether it put it in.
 */
export function onMentionRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether there's a visible composer that accepts mentions. */
export function canMention(): boolean {
  return listeners.size > 0;
}

export function requestMention(user: Mentionable): void {
  for (const listener of listeners) if (listener(user)) return;
}
