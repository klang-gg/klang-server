import { and, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  POLL_MAX_ANSWERS,
  ErrorCode,
  fromTimestamp,
  Permission,
  has,
  confirmAvatarUploadSchema,
  createAttachmentSchema,
  createAvatarUploadSchema,
  createMessageSchema,
  createPrivateChannelSchema,
  editMessageSchema,
  listMessagesSchema,
  listReactorsSchema,
  listPollVotersSchema,
  markReadSchema,
  reactionEmojiSchema,
  snowflakeSchema,
  updateChannelSchema,
  updateGroupSchema,
  updateThreadSchema,
  votePollSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { createAttachmentUpload } from '../attachments.js';
import { GROUP_NO_ANIMATION, confirmGroupIconUpload, createGroupIconUpload } from '../avatars.js';
import {
  announceConversation,
  announceGroup,
  announceDm,
  describeFor,
  removeFromGroup,
} from '../conversation-events.js';
import {
  addGroupRecipient,
  createGroup,
  findOrCreateDirectMessage,
  groupIdOf,
  memberIdsOf,
  renameGroup,
  setGroupIcon,
} from '../conversations.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { invalidatePermissions, publishToConversation, publishToUser } from '../gateway.js';
import { entitlementsInChannel } from '../limits.js';
import { markUnread } from '../mark-unread.js';
import {
  markRead,
  markReadMany,
  removeAllReactions,
  suppressEmbeds,
  removeReaction,
  requireMessage,
} from '../messages.js';
import { markReadOnChannelRead, markReadOnChannelsRead } from '../notifications.js';
import {
  requireChannelAccess,
  requireConversationAccess,
  requireConversationPermission,
} from '../permissions.js';
import { vote } from '../polls.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { storedReactionKey, reactionUsers } from '../reaction-users.js';
import { usersById } from '../relationships.js';
import { toPublicUser } from '../serializers.js';
import { requestContext, userActor } from '../services/actor.js';
import { updateChannelAs } from '../services/channels.js';
import {
  addOwnReactionAs,
  deleteMessageAs,
  editMessageAs,
  listMessagesAs,
  removeOwnReactionAs,
  sendMessageAs,
  triggerTypingAs,
} from '../services/messages.js';
import { listPinsAs, pinMessageAs, unpinMessageAs } from '../services/pins.js';
import { endPollAs, pollVotersAs } from '../services/polls.js';
import { requireSession } from '../session.js';
import { updateThread } from '../threads.js';
import { phase } from '../timing.js';
import { assertNotLimited } from '../validity.js';

/** How far ahead of this server's clock a read message's id may be (another API's clock). */
const READ_STATE_CLOCK_SKEW_MS = 60_000;

const channelParams = z.object({ channelId: snowflakeSchema });

/** An optional snowflake of the body or the query, as the services take it. */
function optionalId(id: string | undefined): bigint | undefined {
  return id === undefined ? undefined : BigInt(id);
}

/**
 * What a channel is, for the routes that change it: a server's (its own route), a thread of a
 * server's (docs/02, threads: renamed and locked with its own rules) or a DM's or a group's. A
 * channel that doesn't exist isn't a server's.
 */
async function channelKind(channelId: bigint): Promise<'server' | 'thread' | 'conversation'> {
  const [row] = await db
    .select({ guildType: schema.guilds.type, type: schema.channels.type })
    .from(schema.channels)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
    .where(eq(schema.channels.id, channelId))
    .limit(1);
  if (row?.guildType !== 'server') return 'conversation';
  return row.type === 'thread' ? 'thread' : 'server';
}

const messageParams = channelParams.extend({ messageId: snowflakeSchema });
const reactionParams = messageParams.extend({ emoji: reactionEmojiSchema });
const othersReactionParams = reactionParams.extend({ userId: snowflakeSchema });

/**
 * Removing other people's reactions (docs/04): `MANAGE_MESSAGES` in the channel (the owner
 * and `ADMINISTRATOR` have it), and only in a server. In a DM or a group it no longer comes
 * from the fixed table (nobody has `MANAGE_MESSAGES` there, not even a group's owner), but
 * it's checked separately: if that table ever granted it, it wouldn't slip through here.
 */
async function accessToRemoveReactions(channelId: bigint, userId: bigint) {
  const access = await requireConversationPermission(channelId, userId, Permission.MANAGE_MESSAGES);
  if (access.guildType !== 'server') throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  return access;
}
const votersParams = messageParams.extend({
  answerId: z.coerce.number().int().min(1).max(POLL_MAX_ANSWERS),
});
const recipientParams = channelParams.extend({ userId: snowflakeSchema });
const readStateBody = z.object({ messageId: snowflakeSchema });

export function registerChannelRoutes(app: FastifyInstance): void {
  /**
   * Opens (or recovers) a DM or creates a group.
   *
   * A DM's guild isn't created when becoming friends but here, when going to talk:
   * otherwise, anyone would pile up hundreds of empty conversations.
   */
  app.post('/api/v1/users/@me/channels', async (request, reply) => {
    const session = await requireSession(request);
    const body = createPrivateChannelSchema.parse(request.body);
    // A `direct_messages` limit (docs/02, limiting features): from the account state the
    // request already has, without another query; not in the permissions, which are per guild.
    assertNotLimited(session.account, 'direct_messages');
    const recipientIds = body.recipientIds.map(BigInt);

    if (recipientIds.length === 1 && body.name === undefined) {
      const dm = await findOrCreateDirectMessage(
        session.userId,
        recipientIds[0] ?? 0n,
        session.account,
        () => enforce(BUCKETS.dmCreate, session.userId.toString(), reply),
      );
      await announceDm(dm, session.userId);
      return describeFor(dm, session.userId);
    }

    const group = await createGroup(session.userId, recipientIds, body.name ?? null);
    await announceConversation(group);
    return describeFor(group, session.userId);
  });

  /**
   * Changes a channel.
   *
   * In a server, name, topic and category, with `MANAGE_CHANNELS`; the change reaches the
   * others with their rebuilt view (see `routes/servers.ts`).
   *
   * In a group, only the name, and anyone inside can: they're groups of friends, not servers
   * with a hierarchy. DMs aren't renamed, and the route rejects it.
   */
  app.patch('/api/v1/channels/:channelId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);

    const kind = await channelKind(BigInt(channelId));
    // A thread: its name (its owner or `MANAGE_THREADS`) and `locked` (`MANAGE_THREADS`).
    if (kind === 'thread') {
      const body = updateThreadSchema.parse(request.body);
      const access = await requireChannelAccess(BigInt(channelId), session.userId);
      await enforce(BUCKETS.threadManage, session.userId.toString(), reply);
      return updateThread({
        access,
        userId: session.userId,
        name: body.name,
        locked: body.locked,
        log: request.log,
      });
    }
    if (kind === 'server') {
      const changes = updateChannelSchema.parse(request.body);
      // `MANAGE_CHANNELS`, `MANAGE_ROLES` to change category (docs/04), the audit row, the
      // rebuilt views and Discovery: the channel services (services/channels.ts).
      await updateChannelAs(userActor(session), BigInt(channelId), changes);

      return { id: channelId, ...changes };
    }

    const { name } = updateGroupSchema.parse(request.body);
    // Renaming a group reaches everyone in it: a `direct_messages` limit covers it.
    assertNotLimited(session.account, 'direct_messages');

    const conversation = await renameGroup(BigInt(channelId), session.userId, name);
    await announceGroup(conversation);

    return describeFor(conversation, session.userId);
  });

  /** Adds a friend to the group. */
  app.put('/api/v1/channels/:channelId/recipients/:userId', async (request) => {
    const session = await requireSession(request);
    const { channelId, userId } = recipientParams.parse(request.params);
    assertNotLimited(session.account, 'direct_messages');

    const conversation = await addGroupRecipient(BigInt(channelId), session.userId, BigInt(userId));

    // The permissions first: if they left less than five minutes ago, the gateway still keeps
    // that they don't see it, and its messages wouldn't reach them (docs/04, cache).
    await invalidatePermissions(conversation.guildId);
    // Whoever joins gets a create: the conversation is new for them, and their gateway isn't
    // subscribed to the guild yet.
    await publishToUser(
      BigInt(userId),
      GatewayEvent.CHANNEL_CREATE,
      await describeFor(conversation, BigInt(userId)),
    );
    await announceGroup(conversation);

    return describeFor(conversation, session.userId);
  });

  /** Removes someone from the group. Leaving oneself is always fine; removing another, only the owner. */
  app.delete('/api/v1/channels/:channelId/recipients/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, userId } = recipientParams.parse(request.params);

    await removeFromGroup(BigInt(channelId), session.userId, BigInt(userId));
    return reply.status(204).send();
  });

  /** Asks for permission to upload the group's icon. Same path as the avatar. */
  app.post('/api/v1/channels/:channelId/icon', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const { format, size } = createAvatarUploadSchema.parse(request.body);
    // A group's icon reaches everyone in it and is a file in R2: a `direct_messages` limit covers it.
    assertNotLimited(session.account, 'direct_messages');

    const guildId = await groupIdOf(BigInt(channelId), session.userId);
    await enforce(BUCKETS.upload, session.userId.toString(), reply);

    return createGroupIconUpload(guildId, format, size, GROUP_NO_ANIMATION);
  });

  /** Checks what was really uploaded and, only then, sets it as the icon. */
  app.put('/api/v1/channels/:channelId/icon', async (request) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const { key } = confirmAvatarUploadSchema.parse(request.body);
    assertNotLimited(session.account, 'direct_messages');

    const guildId = await groupIdOf(BigInt(channelId), session.userId);
    const iconUrl = await confirmGroupIconUpload(guildId, key, GROUP_NO_ANIMATION);

    const conversation = await setGroupIcon(BigInt(channelId), session.userId, iconUrl);
    await announceGroup(conversation);

    return describeFor(conversation, session.userId);
  });

  /**
   * Asks for permission to attach a file. Returns the signed URL the browser uploads to
   * directly, and the id that then travels with the message.
   */
  app.post('/api/v1/channels/:channelId/attachments', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const body = createAttachmentSchema.parse(request.body);

    const { guildType } = await requireConversationPermission(
      BigInt(channelId),
      session.userId,
      Permission.ATTACH_FILES,
    );
    // Uploading for a DM or a group is spending R2 to reach someone: a `direct_messages` limit
    // covers it (docs/02, limiting features), like sending the message.
    if (guildType !== 'server') assertNotLimited(session.account, 'direct_messages');
    await enforce(BUCKETS.upload, session.userId.toString(), reply);

    const limits = await entitlementsInChannel(BigInt(channelId), session.userId);
    return createAttachmentUpload({ uploaderId: session.userId, ...body }, limits);
  });

  app.get('/api/v1/channels/:channelId/messages', async (request) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const query = listMessagesSchema.parse(request.query);

    return listMessagesAs(userActor(session), BigInt(channelId), {
      before: optionalId(query.before),
      after: optionalId(query.after),
      around: optionalId(query.around),
      limit: query.limit,
    });
  });

  /**
   * Sending a message. The checks (access, limits, rate limit, AutoMod, slowmode) and the
   * path, in `sendMessageAs` (services/messages.ts), the same one `/api/v10` calls.
   */
  app.post('/api/v1/channels/:channelId/messages', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const body = createMessageSchema.parse(request.body);

    const message = await sendMessageAs(
      userActor(session),
      BigInt(channelId),
      {
        content: body.content,
        replyToId: optionalId(body.replyToId),
        attachmentIds: body.attachmentIds?.map(BigInt),
        nonce: body.nonce,
        poll: body.poll,
        stickerId: optionalId(body.stickerId),
      },
      requestContext(request, reply),
    );
    return reply.status(201).send(message);
  });

  /**
   * Voting in a poll, changing the vote or removing it (empty `answerIds`), like Discord's
   * `PUT …/answers/@me`. Seeing the channel is enough (docs/04): it's reading and answering,
   * like reacting. If nothing changes, 204 without an event.
   */
  app.put('/api/v1/channels/:channelId/polls/:messageId/answers/@me', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);
    const body = votePollSchema.parse(request.body);

    const { parent, guildId, guildType } = await requireConversationAccess(
      BigInt(channelId),
      session.userId,
    );
    // A vote is an event to everyone in the conversation: a `direct_messages` limit covers it.
    if (guildType !== 'server') assertNotLimited(session.account, 'direct_messages');
    await enforce(BUCKETS.pollVote, session.userId.toString(), reply);

    const updated = await vote({
      messageId: BigInt(messageId),
      channelId: BigInt(channelId),
      userId: session.userId,
      answerIds: body.answerIds,
    });
    if (updated)
      await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_POLL_VOTE_UPDATE, updated);

    return reply.status(204).send();
  });

  /**
   * Closing a poll early: only its creator (Discord too). It publishes the closing and its
   * `poll_result` notice (docs/02, polls). If it was already closed, 204 without an event.
   */
  app.post('/api/v1/channels/:channelId/polls/:messageId/expire', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);
    await endPollAs(
      userActor(session),
      BigInt(channelId),
      BigInt(messageId),
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });

  /** Who voted for an answer, 100 at a time. Whoever sees the channel sees it. */
  app.get(
    '/api/v1/channels/:channelId/polls/:messageId/answers/:answerId',
    async (request, reply) => {
      const session = await requireSession(request);
      const { channelId, messageId, answerId } = votersParams.parse(request.params);
      const query = listPollVotersSchema.parse(request.query);
      const users = await pollVotersAs(
        userActor(session),
        BigInt(channelId),
        BigInt(messageId),
        {
          answerId,
          after: query.after === undefined ? undefined : BigInt(query.after),
          limit: query.limit,
        },
        requestContext(request, reply),
      );
      return { users };
    },
  );

  app.patch('/api/v1/channels/:channelId/messages/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);
    const body = editMessageSchema.parse(request.body);

    // Editing is writing (services/messages.ts): it used to ask only for seeing the channel
    // (docs/09, the 0.0.22 review).
    return editMessageAs(
      userActor(session),
      BigInt(channelId),
      BigInt(messageId),
      { content: body.content },
      requestContext(request, reply),
    );
  });

  /**
   * Removing a message's link previews, like "Remove embeds" in Discord: its author, or
   * whoever manages the channel's messages. They don't come back, not even when editing it.
   */
  app.delete('/api/v1/channels/:channelId/messages/:messageId/embeds', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);

    const { parent, guildId, permissions } = await requireConversationAccess(
      BigInt(channelId),
      session.userId,
    );
    await enforce(BUCKETS.messageEdit, session.userId.toString(), reply);
    const message = await suppressEmbeds(
      BigInt(messageId),
      BigInt(channelId),
      session.userId,
      has(permissions, Permission.MANAGE_MESSAGES),
    );

    await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_UPDATE, message);
    return reply.status(204).send();
  });

  app.delete('/api/v1/channels/:channelId/messages/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);

    await deleteMessageAs(
      userActor(session),
      BigInt(channelId),
      BigInt(messageId),
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });

  /** The channel's pinned ones, from last to first (50 at most, which is the cap). */
  app.get('/api/v1/channels/:channelId/pins', async (request) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);

    return listPinsAs(userActor(session), BigInt(channelId));
  });

  /**
   * Pins a message. With PIN_MESSAGES in the channel (in DMs and groups, everyone; docs/04).
   * Whoever sees the channel gets the change (CHANNEL_PINS_UPDATE) and the conversation's
   * notice (a pin-type MESSAGE_CREATE), in that order: Postgres first (services/pins.ts).
   */
  app.put('/api/v1/channels/:channelId/pins/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);
    await pinMessageAs(
      userActor(session),
      BigInt(channelId),
      BigInt(messageId),
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });

  /** Unpins a message. The same permission; it leaves no notice. */
  app.delete('/api/v1/channels/:channelId/pins/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);
    await unpinMessageAs(
      userActor(session),
      BigInt(channelId),
      BigInt(messageId),
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });

  app.put(
    '/api/v1/channels/:channelId/messages/:messageId/reactions/:emoji/@me',
    async (request, reply) => {
      const session = await requireSession(request);
      const { channelId, messageId, emoji } = reactionParams.parse(request.params);

      // Added or already there, the same 204 (an event only if it's new).
      await addOwnReactionAs(
        userActor(session),
        BigInt(channelId),
        BigInt(messageId),
        emoji,
        requestContext(request, reply),
      );
      return reply.status(204).send();
    },
  );

  app.delete(
    '/api/v1/channels/:channelId/messages/:messageId/reactions/:emoji/@me',
    async (request, reply) => {
      const session = await requireSession(request);
      const { channelId, messageId, emoji } = reactionParams.parse(request.params);

      await removeOwnReactionAs(userActor(session), BigInt(channelId), BigInt(messageId), emoji);
      return reply.status(204).send();
    },
  );

  /**
   * Removing someone else's reaction, like Discord's `DELETE …/reactions/{emoji}/{user.id}`:
   * with `MANAGE_MESSAGES` in the channel (docs/04, removing others' reactions). The
   * event is the usual `MESSAGE_REACTION_REMOVE`, with the `userId` of whose it's removed. If
   * it wasn't there, 204 without an event, as when removing yours.
   */
  app.delete(
    '/api/v1/channels/:channelId/messages/:messageId/reactions/:emoji/:userId',
    async (request, reply) => {
      const session = await requireSession(request);
      const { channelId, messageId, emoji, userId } = othersReactionParams.parse(request.params);

      const { parent, guildId } = await accessToRemoveReactions(BigInt(channelId), session.userId);
      await enforce(BUCKETS.reactionRemoveOther, session.userId.toString(), reply);

      const storedKey = await storedReactionKey(BigInt(messageId), emoji);
      const removed =
        storedKey !== null &&
        (await removeReaction(BigInt(messageId), BigInt(channelId), BigInt(userId), storedKey));
      if (!removed) {
        // Without that reaction there's nothing to announce; a message that isn't there, 404.
        if (storedKey === null) await requireMessage(BigInt(messageId), BigInt(channelId));
        return reply.status(204).send();
      }

      await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_REACTION_REMOVE, {
        messageId,
        channelId,
        guildId: guildId.toString(),
        userId,
        emoji: storedKey,
      });

      return reply.status(204).send();
    },
  );

  /**
   * Removing all of an emoji's reactions from a message (Discord's `DELETE …/reactions/{emoji}`),
   * with `MANAGE_MESSAGES`. A single `DELETE` and one `MESSAGE_REACTION_REMOVE_EMOJI`.
   */
  app.delete(
    '/api/v1/channels/:channelId/messages/:messageId/reactions/:emoji',
    async (request, reply) => {
      const session = await requireSession(request);
      const { channelId, messageId, emoji } = reactionParams.parse(request.params);

      const { parent, guildId } = await accessToRemoveReactions(BigInt(channelId), session.userId);
      await enforce(BUCKETS.reactionRemoveBulk, session.userId.toString(), reply);

      const storedKey = await storedReactionKey(BigInt(messageId), emoji);
      if (storedKey === null) {
        await requireMessage(BigInt(messageId), BigInt(channelId));
        return reply.status(204).send();
      }
      const removed = await removeAllReactions(BigInt(messageId), BigInt(channelId), storedKey);
      if (!removed) return reply.status(204).send();

      await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI, {
        messageId,
        channelId,
        guildId: guildId.toString(),
        emoji: storedKey,
      });

      return reply.status(204).send();
    },
  );

  /**
   * Removing all of a message's reactions (Discord's `DELETE …/reactions`), with
   * `MANAGE_MESSAGES`. A single `DELETE` and one `MESSAGE_REACTION_REMOVE_ALL`.
   */
  app.delete(
    '/api/v1/channels/:channelId/messages/:messageId/reactions',
    async (request, reply) => {
      const session = await requireSession(request);
      const { channelId, messageId } = messageParams.parse(request.params);

      const { parent, guildId } = await accessToRemoveReactions(BigInt(channelId), session.userId);
      await enforce(BUCKETS.reactionRemoveBulk, session.userId.toString(), reply);

      const removed = await removeAllReactions(BigInt(messageId), BigInt(channelId), null);
      if (!removed) return reply.status(204).send();

      await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_REACTION_REMOVE_ALL, {
        messageId,
        channelId,
        guildId: guildId.toString(),
      });

      return reply.status(204).send();
    },
  );

  /**
   * Who reacted with an emoji, like Discord's `GET …/reactions/{emoji}`: `after` and `limit`
   * (25 by default, 100 at most), by user id. Whoever can read the channel sees it, the same
   * as for reading its messages.
   */
  app.get(
    '/api/v1/channels/:channelId/messages/:messageId/reactions/:emoji',
    async (request, reply) => {
      const session = await requireSession(request);
      const { channelId, messageId, emoji } = reactionParams.parse(request.params);
      const query = listReactorsSchema.parse(request.query);

      const { guildId, guildType } = await requireConversationAccess(
        BigInt(channelId),
        session.userId,
      );
      await enforce(BUCKETS.reactionUsers, session.userId.toString(), reply);

      return reactionUsers({
        messageId: BigInt(messageId),
        channelId: BigInt(channelId),
        guildId,
        inServer: guildType === 'server',
        emoji,
        after: query.after === undefined ? undefined : BigInt(query.after),
        limit: query.limit,
      });
    },
  );

  /**
   * "Is typing".
   *
   * It isn't stored anywhere: it's ephemeral and goes off by itself (docs/02). The client
   * repeats it every few seconds while it keeps typing.
   */
  app.post('/api/v1/channels/:channelId/typing', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);

    // Whoever can't write here isn't "typing" either (services/messages.ts).
    await triggerTypingAs(userActor(session), BigInt(channelId), requestContext(request, reply));
    return reply.status(204).send();
  });

  /** Marks how far the user has read in this channel. */
  app.put('/api/v1/channels/:channelId/read-state', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const body = readStateBody.parse(request.body);

    await phase('permissions', () => requireConversationAccess(BigInt(channelId), session.userId));
    // One after the other: a mention's notification is written after the message, and
    // `notificar` marks it read if this read is already recorded. With both at once, the read
    // could arrive too late for `notificar` and the mark too early for the notification, and
    // the bell kept announcing something already read.
    await phase('read', async () => {
      await markRead(session.userId, BigInt(channelId), BigInt(body.messageId));
      // What the bell was announcing about this channel has been seen.
      await markReadOnChannelRead(session.userId, BigInt(channelId), BigInt(body.messageId));
    });
    // Postgres first and then the notice to your other sessions (docs/03, multiple sessions):
    // without it, reading on the laptop left the dot lit on the desktop until reloading. What was
    // asked, without reading the row again: each session applies it with the same rule as the
    // database (it only moves forward), and the one that asked already has it.
    await phase('publish', () =>
      publishToUser(session.userId, GatewayEvent.MESSAGE_ACK, {
        channelId,
        messageId: body.messageId,
      }),
    );

    return reply.status(204).send();
  });

  /**
   * "Mark as unread" from a message (docs/02, `read_states`): the channel is unread from that
   * message on, with the counter recomputed, in all your sessions. The `MESSAGE_ACK` carries
   * `manual: true` so they take the pointer backwards instead of keeping the greater one, and
   * the open conversation doesn't read it again straight away (docs/03).
   */
  app.post('/api/v1/channels/:channelId/messages/:messageId/unread', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);

    const access = await requireConversationAccess(BigInt(channelId), session.userId);
    await enforce(BUCKETS.markUnread, session.userId.toString(), reply);

    const result = await markUnread(session.userId, access, BigInt(messageId));
    // Postgres first, then the notice to your sessions (also this one, which already has it).
    await publishToUser(session.userId, GatewayEvent.MESSAGE_ACK, { ...result, manual: true });
    return result;
  });

  /**
   * Marks several channels as read at once ("Mark as read" on a server, a category or a
   * conversation): one request, one statement and a single `MESSAGE_ACK_BULK` to your
   * sessions, instead of one per channel. What you don't see (or no longer exists) is just
   * skipped: the rest is marked anyway, as if you had read them one by one.
   */
  app.put('/api/v1/users/@me/read-states', async (request, reply) => {
    const session = await requireSession(request);
    const body = markReadSchema.parse(request.body);

    // First, in one query, the channels of a server, group or DM one is in: made-up ids
    // used to cost the access check's queries each, a hundred per request (docs/09, the
    // 0.0.22 review). And never a message from the future: a made-up huge id marked the
    // channel read for good.
    const latest = fromTimestamp(Date.now() + READ_STATE_CLOCK_SKEW_MS);
    const candidates = body.readStates.filter((r) => BigInt(r.messageId) <= latest);
    const reachable =
      candidates.length === 0
        ? new Set<string>()
        : new Set(
            (
              await db
                .select({ id: schema.channels.id })
                .from(schema.channels)
                .innerJoin(
                  schema.guildMembers,
                  and(
                    eq(schema.guildMembers.guildId, schema.channels.guildId),
                    eq(schema.guildMembers.userId, session.userId),
                  ),
                )
                .where(
                  inArray(
                    schema.channels.id,
                    candidates.map((r) => BigInt(r.channelId)),
                  ),
                )
                .limit(candidates.length)
            ).map((row) => row.id.toString()),
          );

    // Almost always from the in-memory cache (access-cache.ts), and all at once.
    const checked = await phase('permissions', () =>
      Promise.all(
        candidates
          .filter((readState) => reachable.has(readState.channelId))
          .map(async (readState) => {
            try {
              await requireConversationAccess(BigInt(readState.channelId), session.userId);
              return readState;
            } catch (error) {
              if (error instanceof ApiError) return null;
              throw error;
            }
          }),
      ),
    );
    const allowed = checked.filter((readState) => readState !== null);
    if (allowed.length === 0) return reply.status(204).send();

    const asBigints = allowed.map(({ channelId, messageId }) => ({
      channelId: BigInt(channelId),
      messageId: BigInt(messageId),
    }));
    // In order, for the same reason as when reading a channel.
    await phase('read', async () => {
      await markReadMany(session.userId, asBigints);
      await markReadOnChannelsRead(session.userId, asBigints);
    });
    await phase('publish', () =>
      publishToUser(session.userId, GatewayEvent.MESSAGE_ACK_BULK, { readStates: allowed }),
    );

    return reply.status(204).send();
  });

  /** Who's in the conversation. Useful to render the header and avatars. */
  app.get('/api/v1/channels/:channelId/recipients', async (request) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);

    const { guildId } = await requireChannelAccess(BigInt(channelId), session.userId);
    const members = await usersById(await memberIdsOf(guildId));
    if (members.length === 0) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);

    return members.map(toPublicUser);
  });
}
