/**
 * Pinning, with an explicit actor (docs/12, 12.2; docs/02, pins): listing a channel's pinned
 * messages, pinning and unpinning. Taken out of the `/api/v1` handlers (0.0.27, U12) so the bots'
 * routes (`/api/v10`, both the paginated `…/messages/pins` and the old `…/pins`) run the same
 * checks, write the same rows and emit the same events as a person.
 *
 * What can't half-fail (the cap of 50 and the notice, in one transaction) stays in pins.ts.
 */
import { GatewayEvent } from '@klang/protocol';
import { Permission, type Message } from '@klang/shared';

import { publishToConversation } from '../gateway.js';
import { requireConversationAccess } from '../permissions.js';
import { listPinnedMessages, pinMessage, unpinMessage } from '../pins.js';
import { BUCKETS } from '../rate-limit.js';
import { assertNotLimited } from '../validity.js';

import type { Actor, ServiceContext } from './actor.js';
import { conversationPermissionAs } from './messages.js';

/**
 * The channel's pinned messages as the actor sees them, from the last pinned to the first (50 at
 * most, which is the cap). Seeing the channel is enough.
 */
export async function listPinsAs(actor: Actor, channelId: bigint): Promise<Message[]> {
  await requireConversationAccess(channelId, actor.userId);
  return listPinnedMessages(channelId, actor.userId);
}

/**
 * Pins a message as the actor: `PIN_MESSAGES` in the channel (in DMs and groups, everyone;
 * docs/04), the `direct_messages` limit outside a server, and the edit bucket (pinning changes a
 * message and leaves a notice for the whole channel). Whoever sees the channel gets the change
 * (`CHANNEL_PINS_UPDATE`) and the notice (a pin-type `MESSAGE_CREATE`), in that order: Postgres
 * first. `false` if it was already pinned (no event, no notice).
 */
export async function pinMessageAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  ctx: ServiceContext,
): Promise<boolean> {
  const { parent, guildId, guildType } = await conversationPermissionAs(
    actor,
    channelId,
    Permission.PIN_MESSAGES,
  );
  if (guildType !== 'server') assertNotLimited(actor.account, 'direct_messages');
  await ctx.rateLimit(BUCKETS.messageEdit, actor.userId.toString());

  const pinned = await pinMessage({ channelId, guildId, messageId, actorId: actor.userId });
  if (!pinned) return false;

  await publishToConversation(parent, guildId, GatewayEvent.CHANNEL_PINS_UPDATE, {
    guildId: guildId.toString(),
    channelId: channelId.toString(),
    messageId: messageId.toString(),
    pinnedAt: pinned.pinnedAt,
  });
  await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_CREATE, pinned.notice);
  return true;
}

/**
 * Unpins a message as the actor: the same permission and bucket; it leaves no notice. `false` if
 * it wasn't pinned (no event).
 */
export async function unpinMessageAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  ctx: ServiceContext,
): Promise<boolean> {
  const { parent, guildId } = await conversationPermissionAs(
    actor,
    channelId,
    Permission.PIN_MESSAGES,
  );
  await ctx.rateLimit(BUCKETS.messageEdit, actor.userId.toString());

  const unpinned = await unpinMessage(channelId, messageId);
  if (!unpinned) return false;
  await publishToConversation(parent, guildId, GatewayEvent.CHANNEL_PINS_UPDATE, {
    guildId: guildId.toString(),
    channelId: channelId.toString(),
    messageId: messageId.toString(),
    pinnedAt: null,
  });
  return true;
}
