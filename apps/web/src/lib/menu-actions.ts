/**
 * What the right-click menu options that don't belong to a single screen do (docs/08, right-click
 * menus): copying, marking as read and mentioning someone from outside the composer.
 */
import { MAX_READ_STATES_AT_ONCE, type ChannelRead } from '@klang/shared';
import { showToast } from '@klang/ui';

import { translate } from '../i18n/index.js';

import { ApiRequestError, api } from './api.js';
import { channelHasUnread, conversationById, useGatewayStore } from './gateway-store.js';
import { withFollowedThreads } from './threads.js';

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
 * Marks some channels as read (a server's, a category's, a conversation): up to their last
 * message, only those that have something unread.
 *
 * The mark turns off at once, in one go (a single change in the store), and the API finds out
 * afterwards with `PUT /users/@me/read-states`: one request per `MAX_READ_STATES_AT_ONCE`
 * channels, not one per channel, and a single `MESSAGE_ACK_BULK` to your other sessions. If
 * one fails, it stops; what's left unmarked shows as unread again in the next READY, which is
 * the honest thing, and it's said in a notice.
 */
export function markChannelsRead(channelIds: readonly string[]): void {
  const state = useGatewayStore.getState();
  const pending: ChannelRead[] = [];
  // With the threads you follow in them: they show under their channel and count for it.
  for (const channelId of withFollowedThreads(state, channelIds)) {
    const privateChannel = conversationById(state.privateChannels, channelId);
    const last = privateChannel ? privateChannel.lastMessageId : state.lastMessages[channelId];
    if (last == null || !channelHasUnread(last, state.readStates[channelId])) continue;
    pending.push({ channelId, messageId: last });
  }
  if (pending.length === 0) return;

  // Up to each one's last message: the mentions turn off with it.
  state.onReadAck(pending);

  void (async () => {
    for (let from = 0; from < pending.length; from += MAX_READ_STATES_AT_ONCE) {
      try {
        await api.put('/api/v1/users/@me/read-states', {
          readStates: pending.slice(from, from + MAX_READ_STATES_AT_ONCE),
        });
      } catch {
        // The mark has already turned off here: without this, it would look done and would
        // show as unread again in the next READY without anyone knowing why.
        showToast(translate('notices.markReadFailed', { ns: 'common' }), { kind: 'error' });
        return;
      }
    }
  })();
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
