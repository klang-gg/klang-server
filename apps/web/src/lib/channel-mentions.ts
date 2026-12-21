/**
 * Channel mentions (`<#id>`, docs/00): a link to a channel inside a message.
 *
 * The name is set by whoever paints it with the servers they have in the gateway, which only
 * bring the channels they can see (docs/02, per-person view): of a channel they don't see
 * they don't even know the name, so a mention leaks nothing.
 */
import { channelsToMention as channelsToMentionIn } from '@klang/client/channel-mentions';
import type { Server, ServerChannel } from '@klang/shared';

import { orderedChannels } from './servers.js';

export {
  MAX_SUGGESTED_CHANNELS,
  channelById,
  convertTypedChannels,
  withReadableChannels,
  type MentionedChannel,
} from '@klang/client/channel-mentions';

/**
 * What the composer suggests after a `#`: the server's channels (text and voice) whose name
 * contains what's typed, first those that start with it (not counting the emoji in front),
 * in the sidebar's order.
 */
export function channelsToMention(server: Server, query: string): ServerChannel[] {
  return channelsToMentionIn(orderedChannels(server), query);
}
