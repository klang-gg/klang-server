/**
 * "Mark as read" from a menu (a server's, a category's, a channel's, a conversation's): shared
 * by the web and the phone (docs/19); each app says how a failure is told.
 */
import { MAX_READ_STATES_AT_ONCE, type ChannelRead } from '@klang/shared';

import { api } from './api.js';
import { channelHasUnread, conversationById, useGatewayStore } from './gateway-store.js';
import { withFollowedThreads } from './threads.js';

/**
 * Marks some channels as read (a server's, a category's, a conversation): up to their last
 * message, only those that have something unread.
 *
 * The mark turns off at once, in one go (a single change in the store), and the API finds out
 * afterwards with `PUT /users/@me/read-states`: one request per `MAX_READ_STATES_AT_ONCE`
 * channels, not one per channel, and a single `MESSAGE_ACK_BULK` to your other sessions. If
 * one fails, it stops (`onFailure`); what's left unmarked shows as unread again in the next
 * READY, which is the honest thing.
 */
export function markChannelsRead(
  channelIds: readonly string[],
  onFailure: (error: unknown) => void,
): void {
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
      } catch (error) {
        // The mark has already turned off here: without telling, it would look done and would
        // show as unread again in the next READY without anyone knowing why.
        onFailure(error);
        return;
      }
    }
  })();
}
