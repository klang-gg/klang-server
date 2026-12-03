import { and, eq, isNull, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { createRelationshipSchema, snowflakeSchema, updateRelationshipSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { announceRequestAccepted } from '../conversation-events.js';
import {
  acceptRequestsOf,
  closeRequest,
  findDirectMessage,
  type Conversation,
} from '../conversations.js';
import { db } from '../db.js';
import { publishToUser, userChannel } from '../gateway.js';
import { markNotificationsRead, notify, type NewNotification } from '../notifications.js';
import { announceFriendshipEnded, presencesForNewFriends } from '../presence.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import {
  acceptFriendship,
  areFriends,
  blockUser,
  listRelationships,
  removeRelationship,
  requestFriendship,
  usersById,
  type RelationshipChange,
} from '../relationships.js';
import { toPublicUser } from '../serializers.js';
import { requireSession } from '../session.js';
import { assertNotLimited } from '../validity.js';
import { valkey } from '../valkey.js';
import { evictWithoutVoiceAccess } from '../voice-access.js';

const targetParams = z.object({ userId: snowflakeSchema });

/**
 * Notifies each side with **its** version of the relationship: the same friendship is
 * `pending_outgoing` for whoever asks and `pending_incoming` for whoever receives it.
 */
export async function announce(changes: readonly RelationshipChange[]): Promise<void> {
  if (changes.length === 0) return;

  const users = await usersById(changes.map((change) => change.withUser));
  const byId = new Map(users.map((user) => [user.id.toString(), user]));

  // Each new friend's presence, computed for whoever gets it (R6, `presencesForNewFriends`).
  const presences = await presencesForNewFriends(
    changes.flatMap((change) =>
      change.type === 'friend' ? [[change.forUser, change.withUser] as const] : [],
    ),
  );

  for (const change of changes) {
    const user = byId.get(change.withUser.toString());
    if (!user) continue;

    await publishToUser(change.forUser, GatewayEvent.RELATIONSHIP_ADD, {
      user: toPublicUser(user),
      type: change.type,
      createdAt: new Date().toISOString(),
    });

    // Just became friends: their presence and current game, which didn't reach them until
    // now if they shared nothing (docs/03, presence for friends). What follows arrives by itself.
    const presence = presences.get(`${change.forUser.toString()}:${change.withUser.toString()}`);
    if (change.type === 'friend' && presence !== undefined) {
      await valkey.publish(userChannel(change.forUser), presence);
    }
  }
}

/**
 * What goes to the bell: a new request to whoever receives it, and "has accepted" to whoever
 * sent it. Whoever does the action is never notified themselves.
 */
async function notifyFriendship(me: bigint, changes: readonly RelationshipChange[]): Promise<void> {
  await notify(
    changes.flatMap((change): NewNotification[] =>
      change.forUser === me
        ? []
        : change.type === 'pending_incoming'
          ? [{ userId: change.forUser, type: 'friend_request', actorId: change.withUser }]
          : change.type === 'friend'
            ? [{ userId: change.forUser, type: 'friend_accept', actorId: change.withUser }]
            : [],
    ),
  );
}

/**
 * Becoming friends takes the DM between the two out of their message requests (Klang 0.0.28, R2;
 * docs/02, `request_since`): a friend's DM never waits in Requests. Only if the DM exists and
 * someone had it there; each of them gets their `CHANNEL_UPDATE` with `requestSince: null`.
 */
async function acceptDmRequestsOf(changes: readonly RelationshipChange[]): Promise<void> {
  const friendship = changes.find((change) => change.type === 'friend');
  if (!friendship) return;
  const dm = await findDirectMessage(friendship.forUser, friendship.withUser);
  if (!dm) return;
  for (const userId of await acceptRequestsOf(dm.guildId)) {
    await announceRequestAccepted(dm, userId);
  }
}

/**
 * Blocking someone whose DM is in your message requests takes it out of them (docs/07,
 * acceptance 6): it's closed for you, like ignoring it, with its `CHANNEL_DELETE` (`closed`) to
 * your sessions. The other person isn't told anything.
 */
async function closeBlockedRequest(dm: Conversation, userId: bigint): Promise<void> {
  if (!(await closeRequest(dm.guildId, userId))) return;
  await publishToUser(userId, GatewayEvent.CHANNEL_DELETE, {
    guildId: dm.guildId.toString(),
    channelId: dm.channelId.toString(),
    closed: true,
  });
}

/** An answered request (accepted or declined) is no longer pending in the bell. */
async function requestHandled(me: bigint, other: bigint): Promise<void> {
  const [row] = await db
    .select({ id: schema.notifications.id })
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.userId, me),
        eq(schema.notifications.actorId, other),
        eq(schema.notifications.type, 'friend_request'),
        isNull(schema.notifications.readAt),
      ),
    )
    .limit(1);
  if (row) await markNotificationsRead(me, [row.id]);
}

export function registerRelationshipRoutes(app: FastifyInstance): void {
  app.get('/api/v1/users/@me/relationships', async (request) => {
    const session = await requireSession(request);
    return listRelationships(session.userId);
  });

  /** Friend request by username, without a discriminator (docs/00). */
  app.post('/api/v1/users/@me/relationships', async (request, reply) => {
    const session = await requireSession(request);
    const { username } = createRelationshipSchema.parse(request.body);
    // A `friend_requests` limit (docs/02, limiting features): accepting one is still allowed.
    assertNotLimited(session.account, 'friend_requests');
    // It also serves to find out which names exist: rate-limited (docs/01).
    await enforce(BUCKETS.friendRequest, session.userId.toString(), reply);

    const changes = await requestFriendship(session.userId, username);
    await announce(changes);
    await notifyFriendship(session.userId, changes);
    // Crossing requests is accepting: their DM leaves the message requests too.
    await acceptDmRequestsOf(changes);

    return { ok: true };
  });

  /** Accepting a request or blocking someone. */
  app.put('/api/v1/users/@me/relationships/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { userId } = targetParams.parse(request.params);
    const { type } = updateRelationshipSchema.parse(request.body);

    // Blocking ends a friendship: each one's presence is told to the other again (R6), before the
    // block is announced.
    const wereFriends = type === 'blocked' && (await areFriends(session.userId, BigInt(userId)));
    const changes =
      type === 'friend'
        ? await acceptFriendship(session.userId, BigInt(userId))
        : await blockUser(session.userId, BigInt(userId));

    if (wereFriends) await announceFriendshipEnded(session.userId, BigInt(userId));
    await announce(changes);
    if (type === 'friend') {
      await notifyFriendship(session.userId, changes);
      await requestHandled(session.userId, BigInt(userId));
      await acceptDmRequestsOf(changes);
    } else {
      // A block closes the DM, `CONNECT` included (docs/04): if they were in its call, out
      // (0.0.22; the gateway no longer lets them back in, op 4).
      const dm = await findDirectMessage(session.userId, BigInt(userId));
      if (dm) {
        await evictWithoutVoiceAccess(dm.guildId);
        await closeBlockedRequest(dm, session.userId);
      }
    }
    return reply.status(204).send();
  });

  /** Declining, unfriending or unblocking: all three delete the relationship. */
  app.delete('/api/v1/users/@me/relationships/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { userId } = targetParams.parse(request.params);

    const wereFriends = await areFriends(session.userId, BigInt(userId));
    const affected = await removeRelationship(session.userId, BigInt(userId));
    await requestHandled(session.userId, BigInt(userId));
    // Before the `RELATIONSHIP_REMOVE`, which takes the friend path away (R6, docs/03).
    if (wereFriends) await announceFriendshipEnded(session.userId, BigInt(userId));

    for (const notified of affected) {
      const other = notified === session.userId ? BigInt(userId) : session.userId;
      await publishToUser(notified, GatewayEvent.RELATIONSHIP_REMOVE, {
        userId: other.toString(),
      });
    }

    return reply.status(204).send();
  });
}
