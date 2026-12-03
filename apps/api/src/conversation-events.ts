/**
 * What's announced through the gateway about DMs and groups: joins, changes, leaves and
 * closes (docs/03, channels).
 *
 * Everything goes through each user's channel (`user:{id}`) and each with their own view,
 * because `recipients` are "the others". And what goes through there doesn't go through
 * the gateway's channel visibility filter: it's exactly what tells them they've just
 * joined or left.
 *
 * It's separate from the routes because several use it (opening a DM, sending an invite,
 * deleting the channel) and so does sending a message itself, which reopens a closed DM.
 */
import { GatewayEvent } from '@klang/protocol';

import {
  acceptRequest,
  closeDm,
  reopenDm,
  removeGroupRecipient,
  type Conversation,
} from './conversations.js';
import { invalidatePermissions, publishToUser } from './gateway.js';
import { usersById } from './relationships.js';
import { toPublicUser } from './serializers.js';
import { removeFromVoice } from './voice.js';

/**
 * The conversation as a specific user sees it.
 *
 * `recipients` is "the others", never oneself, **in join order** (that of `memberIds`):
 * it's what READY sends and where the title, the list of people and, in a group, who it
 * passes to if the owner leaves come from. That's why the payload is built per recipient
 * instead of sending the same one to everyone.
 */
export async function describeFor(conversation: Conversation, viewerId: bigint) {
  return viewOf(conversation, viewerId, await usersOf(conversation.memberIds));
}

type Users = ReadonlyMap<bigint, Awaited<ReturnType<typeof usersById>>[number]>;

async function usersOf(ids: readonly bigint[]): Promise<Users> {
  return new Map((await usersById(ids)).map((user) => [user.id, user]));
}

/** `describeFor` with the people already loaded: without going to the database. */
function viewOf(conversation: Conversation, viewerId: bigint, byId: Users) {
  const recipients = conversation.memberIds.flatMap((id) => {
    const user = id === viewerId ? undefined : byId.get(id);
    return user ? [toPublicUser(user)] : [];
  });

  return {
    guildId: conversation.guildId.toString(),
    channelId: conversation.channelId.toString(),
    type: conversation.type,
    name: conversation.name,
    iconUrl: conversation.iconUrl,
    ownerId: conversation.ownerId?.toString() ?? null,
    recipients,
    ...(conversation.lastMessageId === undefined
      ? {}
      : { lastMessageId: conversation.lastMessageId?.toString() ?? null }),
    // Only the viewer's own message request (Klang 0.0.28, R2): the other one never learns it.
    ...requestSinceFor(conversation, viewerId),
  };
}

/** `requestSince` for this viewer, only when it's in their requests: a missing one is `null`. */
function requestSinceFor(conversation: Conversation, viewerId: bigint) {
  const since = conversation.requests?.get(viewerId);
  return since === undefined ? {} : { requestSince: since.toISOString() };
}

/**
 * Tells someone's sessions that a DM left their message requests (Klang 0.0.28, R2): accepting,
 * replying or becoming friends. A `CHANNEL_UPDATE` with the whole conversation and
 * `requestSince: null`, only to them (docs/03). Through their channel, which also drops their
 * access cache (that brought `inOwnRequests`).
 */
export async function announceRequestAccepted(
  dm: {
    readonly guildId: bigint;
    readonly channelId: bigint;
    readonly memberIds: readonly bigint[];
  },
  userId: bigint,
  people?: Users,
): Promise<void> {
  const conversation: Conversation = {
    guildId: dm.guildId,
    channelId: dm.channelId,
    type: 'dm',
    name: null,
    iconUrl: null,
    ownerId: null,
    memberIds: dm.memberIds,
  };
  await publishToUser(userId, GatewayEvent.CHANNEL_UPDATE, {
    ...viewOf(conversation, userId, people ?? (await usersOf(dm.memberIds))),
    requestSince: null,
  });
}

/**
 * Tells the whole group how it ended up, each with their own view. Deleting an account
 * uses it too, when taking it out of its groups.
 */
export async function announceGroup(conversation: Conversation): Promise<void> {
  for (const memberId of conversation.memberIds) {
    await publishToUser(
      memberId,
      GatewayEvent.CHANNEL_UPDATE,
      await describeFor(conversation, memberId),
    );
  }
}

/**
 * Announces a conversation that has just been opened (or recovered), each with their
 * view. Through their own channel: they're not subscribed to the guild's yet, because it
 * may have just been born. Without `to`, to all the members.
 */
export async function announceConversation(
  conversation: Conversation,
  to: readonly bigint[] = conversation.memberIds,
): Promise<void> {
  for (const memberId of to) {
    await publishToUser(
      memberId,
      GatewayEvent.CHANNEL_CREATE,
      await describeFor(conversation, memberId),
    );
  }
}

/**
 * What comes out of `findOrCreateDirectMessage`: a new one, to both; one that already
 * existed, only to the requester (it was just reopened for them, if they had it closed).
 * The other user isn't told anything: they already have it or have it closed, and in both
 * cases it stays as it is.
 */
export async function announceDm(
  conversation: Conversation & { readonly isNew: boolean },
  requester: bigint,
): Promise<void> {
  await announceConversation(conversation, conversation.isNew ? undefined : [requester]);
}

/**
 * Takes someone out of a group (or they leave), with everything that gets announced.
 *
 * Permissions first: the gateway keeps what each one sees for five minutes (docs/04), and
 * whoever rejoined in that time would still have the "can't see it" from when they left.
 * Then, to whoever leaves, who is no longer on the list and wouldn't get it otherwise (with
 * that their gateway drops the guild), and to those who stay, with the new owner if it
 * was them.
 */
export async function removeFromGroup(
  channelId: bigint,
  actorId: bigint,
  targetId: bigint,
): Promise<void> {
  const conversation = await removeGroupRecipient(channelId, actorId, targetId);

  // Out of the group's call too, if they were in it (0.0.22): their voice state let them back
  // into the room, and the end-to-end keys only rotate when someone leaves LiveKit. The
  // invalidation below would catch it too (voice-access.ts); this is the direct way.
  await removeFromVoice(conversation.guildId.toString(), targetId.toString());
  await invalidatePermissions(conversation.guildId);
  await publishToUser(targetId, GatewayEvent.CHANNEL_DELETE, {
    guildId: conversation.guildId.toString(),
    channelId: conversation.channelId.toString(),
  });
  await announceGroup(conversation);
}

/**
 * Closes a DM for the requester and tells all their sessions (`closed`: they're still
 * inside, and the gateway doesn't drop the guild). The other user, nothing.
 */
export async function closeConversation(
  guildId: bigint,
  channelId: bigint,
  userId: bigint,
): Promise<void> {
  await closeDm(guildId, userId);
  await publishToUser(userId, GatewayEvent.CHANNEL_DELETE, {
    guildId: guildId.toString(),
    channelId: channelId.toString(),
    closed: true,
  });
}

/**
 * Reopening a DM when someone writes in it (docs/02, closing a DM). It goes at the same
 * time as the message's `INSERT`, so it doesn't add any round trip in a row: the
 * conditional `UPDATE` (`reopenDm`) and the DM's people, at once. It returns the notice,
 * which is sent when the message already has an id and **before** the `MESSAGE_CREATE`:
 * both go through Valkey in that order and each gateway reads them from a single
 * connection, so the client already has the conversation when the message arrives. When
 * closing it, the gateway didn't drop the guild: the message reaches them.
 */
export async function prepareReopen(
  guildId: bigint,
  channelId: bigint,
  members: readonly [bigint, bigint],
): Promise<(messageId: bigint) => Promise<void>> {
  const [to, users] = await Promise.all([reopenDm(guildId), usersOf(members)]);

  return async (messageId) => {
    const dm: Conversation = {
      guildId,
      channelId,
      type: 'dm',
      name: null,
      iconUrl: null,
      ownerId: null,
      memberIds: members,
      lastMessageId: messageId,
      // An ignored request comes back to Requests, not to the list (Klang 0.0.28, R2).
      requests: new Map(
        to.flatMap((row) =>
          row.requestSince === null ? [] : [[row.userId, row.requestSince] as const],
        ),
      ),
    };
    for (const { userId } of to) {
      await publishToUser(userId, GatewayEvent.CHANNEL_CREATE, viewOf(dm, userId, users));
    }
  };
}

/**
 * Replying to a DM in your message requests accepts it (Klang 0.0.28, R2), in the same send: the
 * conditional `UPDATE` and the DM's people at the same time as the `INSERT`, like the reopen
 * above (no round trip in a row). The notice goes before the `MESSAGE_CREATE`, so your client
 * has it in the list when your message arrives. Only when the access says it's in your requests.
 */
export async function prepareAccept(
  guildId: bigint,
  channelId: bigint,
  members: readonly [bigint, bigint],
  userId: bigint,
): Promise<() => Promise<void>> {
  const [accepted, users] = await Promise.all([acceptRequest(guildId, userId), usersOf(members)]);
  return async () => {
    if (accepted) {
      await announceRequestAccepted({ guildId, channelId, memberIds: members }, userId, users);
    }
  };
}
