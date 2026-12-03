/**
 * Muting (docs/02 and docs/03, muting; 18 October 2026): a server, a DM or a group (its
 * guild, `guild_members.muted_until`) or a server's channel or, since 0.0.24, a whole
 * category (`read_states.muted_until`), **for you**, as in Discord.
 *
 * They hang from `@me` because they're yours: only what's yours can be muted (a guild you're
 * a member of, a channel you see). What isn't answers as if it didn't exist, like in the
 * rest of the API. Each change reaches all your sessions through your channel
 * (`USER_MUTE_UPDATE`), also the one that did it, which has already rendered it.
 *
 * None of this goes through the message-sending path (docs/01, critical path): the client
 * uses it to decide what sounds and what counts as unread, and `countMentions` after
 * responding.
 */
import { and, eq, schema, serverFor } from '@klang/db';
import { GatewayEvent, type UserMuteUpdatePayload } from '@klang/protocol';
import {
  ErrorCode,
  muteUntil,
  muteRequestSchema,
  activeMute,
  snowflakeSchema,
  type MuteScope,
  type Mute,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { requireConversationAccess } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import { isGuildSuspended } from '../validity.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const channelParams = z.object({ channelId: snowflakeSchema });

/** Your row in the guild, by its primary key. */
function myRow(guildId: bigint, userId: bigint) {
  return and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId));
}

/**
 * Sets (or removes, with `null`) a guild's mute in your row. If you're not a member there's
 * no row to touch: 404, like a server that doesn't exist.
 */
async function saveInGuild(userId: bigint, guildId: bigint, until: Date | null) {
  const rows = await db
    .update(schema.guildMembers)
    .set({ mutedUntil: until })
    .where(myRow(guildId, userId))
    .returning({ guildId: schema.guildMembers.guildId });
  if (rows.length === 0) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
}

/**
 * Checks that the channel belongs to a server and that you see it (`VIEW_CHANNEL`), with the
 * usual access (text or voice, which have a conversation). A DM or a group is muted whole, by
 * its guild: its channel doesn't exist here.
 *
 * A category (Klang 0.0.24) has no conversation: it's muted if it's in your view of the
 * server, which shows it when you see it **or** something inside (`serverViewFor`). The same
 * view decides, so what you can mute is exactly what your list shows.
 */
async function requireServerChannel(userId: bigint, channelId: bigint): Promise<void> {
  const [row] = await db
    .select({ type: schema.channels.type, guildId: schema.channels.guildId })
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId))
    .limit(1);
  if (row?.type === 'category') {
    if (await isGuildSuspended(row.guildId)) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    const view = await serverFor(db, row.guildId, userId);
    const id = channelId.toString();
    if (!view?.channels.some((channel) => channel.id === id)) {
      throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    }
    return;
  }
  const access = await requireConversationAccess(channelId, userId);
  if (access.guildType !== 'server') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  // A thread isn't muted on its own (docs/02, threads: unfollowing it is enough).
  if (access.channel.type === 'thread') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
}

/**
 * Sets (or removes) a channel's mute in your `read_states` row. If you don't have it (you've
 * never read it), muting creates it without marking anything as read; removing creates
 * nothing.
 */
async function saveInChannel(userId: bigint, channelId: bigint, until: Date | null) {
  if (until === null) {
    await db
      .update(schema.readStates)
      .set({ mutedUntil: null })
      .where(and(eq(schema.readStates.userId, userId), eq(schema.readStates.channelId, channelId)));
    return;
  }
  await db
    .insert(schema.readStates)
    .values({ userId, channelId, lastReadMessageId: null, mentionCount: 0, mutedUntil: until })
    .onConflictDoUpdate({
      target: [schema.readStates.userId, schema.readStates.channelId],
      // Only the mute: what was read and the counter stay as they were.
      set: { mutedUntil: until },
    });
}

/** Tells all your sessions about the change. */
async function announce(
  userId: bigint,
  scope: MuteScope,
  id: string,
  active: { readonly until: string | null } | null,
): Promise<void> {
  const update: UserMuteUpdatePayload = {
    scope,
    id,
    muted: active !== null,
    until: active?.until ?? null,
  };
  await publishToUser(userId, GatewayEvent.USER_MUTE_UPDATE, update);
}

export function registerMuteRoutes(app: FastifyInstance): void {
  /**
   * Mutes a server, a DM or a group: `{ durationSeconds }`, one of the menu's or `null`
   * (until you turn it back on). Returns the mute as it ends up.
   */
  app.put('/api/v1/users/@me/guilds/:guildId/mute', async (request, reply): Promise<Mute> => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await enforce(BUCKETS.mute, session.userId.toString(), reply);
    const { durationSeconds } = muteRequestSchema.parse(request.body);

    const now = Date.now();
    const until = muteUntil(durationSeconds, now);
    await saveInGuild(session.userId, BigInt(guildId), until);
    const active = activeMute(until, now) ?? { until: until.toISOString() };
    await announce(session.userId, 'guild', guildId, active);
    return { scope: 'guild', id: guildId, ...active };
  });

  /** Removes a server's, DM's or group's mute. Without a mute, nothing changes. */
  app.delete('/api/v1/users/@me/guilds/:guildId/mute', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await enforce(BUCKETS.mute, session.userId.toString(), reply);

    await saveInGuild(session.userId, BigInt(guildId), null);
    await announce(session.userId, 'guild', guildId, null);
    return reply.status(204).send();
  });

  /** Mutes a server channel you see (text or voice) or a category of your list. */
  app.put('/api/v1/users/@me/channels/:channelId/mute', async (request, reply): Promise<Mute> => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    await enforce(BUCKETS.mute, session.userId.toString(), reply);
    const { durationSeconds } = muteRequestSchema.parse(request.body);

    await requireServerChannel(session.userId, BigInt(channelId));
    const now = Date.now();
    const until = muteUntil(durationSeconds, now);
    await saveInChannel(session.userId, BigInt(channelId), until);
    const active = activeMute(until, now) ?? { until: until.toISOString() };
    await announce(session.userId, 'channel', channelId, active);
    return { scope: 'channel', id: channelId, ...active };
  });

  /** Removes a channel's mute. */
  app.delete('/api/v1/users/@me/channels/:channelId/mute', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    await enforce(BUCKETS.mute, session.userId.toString(), reply);

    await requireServerChannel(session.userId, BigInt(channelId));
    await saveInChannel(session.userId, BigInt(channelId), null);
    await announce(session.userId, 'channel', channelId, null);
    return reply.status(204).send();
  });
}
