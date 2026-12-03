/**
 * Pinning conversations (docs/02 and docs/03, pinned conversations; 19 October 2026): a DM
 * or a group at the top of your direct messages list (`guild_members.pinned_at`), **for
 * you**, as in Telegram or WhatsApp.
 *
 * It hangs from `@me/guilds/:guildId`, like muting a DM or a group: it's your row in its
 * guild. Only what's in your list: an open DM or a group you're a member of. A server,
 * someone else's or a closed DM answer as if they didn't exist. Each change reaches all your
 * sessions through your channel (`USER_CONVERSATION_PIN_UPDATE`), also the one that did it.
 *
 * None of this goes through the message-sending path (docs/01, critical path).
 */
import { and, eq, isNotNull, isNull, schema } from '@klang/db';
import { GatewayEvent, type UserConversationPinUpdatePayload } from '@klang/protocol';
import {
  ErrorCode,
  PINNED_CONVERSATIONS_LIMIT,
  snowflakeSchema,
  type PinnedConversation,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const guildParams = z.object({ guildId: snowflakeSchema });

type Reader = Pick<typeof db, 'select'>;

/** Your row in the guild, by its primary key. */
function myRow(guildId: bigint, userId: bigint) {
  return and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId));
}

/**
 * Your row in a conversation of your list, with its pin. If it isn't a DM or a group of
 * yours, or it's a DM you have closed, `5001`: for you it isn't a conversation of your list.
 */
async function requireConversation(
  reader: Reader,
  guildId: bigint,
  userId: bigint,
): Promise<{ readonly pinnedAt: Date | null; readonly closed: boolean }> {
  const [row] = await reader
    .select({
      type: schema.guilds.type,
      pinnedAt: schema.guildMembers.pinnedAt,
      closedAt: schema.guildMembers.closedAt,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(myRow(guildId, userId))
    .limit(1);
  if (!row || row.type === 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return { pinnedAt: row.pinnedAt, closed: row.closedAt !== null };
}

/**
 * Pins it, if it wasn't, and returns since when (and whether anything changed). The cap is
 * counted with your `users` row locked (`FOR NO KEY UPDATE`: it doesn't clash with the
 * foreign keys pointing to it, so writing a message doesn't wait), and that way two tabs
 * pinning at once don't both go over ten.
 */
async function pin(
  guildId: bigint,
  userId: bigint,
): Promise<{ readonly pinnedAt: Date; readonly changed: boolean }> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1)
      .for('no key update');

    const current = await requireConversation(tx, guildId, userId);
    if (current.closed) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    if (current.pinnedAt) return { pinnedAt: current.pinnedAt, changed: false };

    // By the partial index `guild_members_pinned_idx`: ten rows at most.
    const pinned = await tx
      .select({ guildId: schema.guildMembers.guildId })
      .from(schema.guildMembers)
      .where(and(eq(schema.guildMembers.userId, userId), isNotNull(schema.guildMembers.pinnedAt)))
      .limit(PINNED_CONVERSATIONS_LIMIT);
    if (pinned.length >= PINNED_CONVERSATIONS_LIMIT) {
      throw new ApiError(ErrorCode.CONVERSATION_PINS_LIMIT_REACHED, 400, {
        max: PINNED_CONVERSATIONS_LIMIT,
      });
    }

    const pinnedAt = new Date();
    // Only if it's still open: a close arriving at the same time wins, and leaves it unpinned.
    const updated = await tx
      .update(schema.guildMembers)
      .set({ pinnedAt })
      .where(and(myRow(guildId, userId), isNull(schema.guildMembers.closedAt)))
      .returning({ guildId: schema.guildMembers.guildId });
    if (updated.length === 0) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    return { pinnedAt, changed: true };
  });
}

/** Unpins it. Returns whether it was pinned. */
async function unpin(guildId: bigint, userId: bigint): Promise<boolean> {
  await requireConversation(db, guildId, userId);
  const removed = await db
    .update(schema.guildMembers)
    .set({ pinnedAt: null })
    .where(and(myRow(guildId, userId), isNotNull(schema.guildMembers.pinnedAt)))
    .returning({ guildId: schema.guildMembers.guildId });
  return removed.length > 0;
}

/** Tells all your sessions about the change. */
async function announce(userId: bigint, guildId: string, pinnedAt: Date | null): Promise<void> {
  const update: UserConversationPinUpdatePayload = {
    guildId,
    pinnedAt: pinnedAt?.toISOString() ?? null,
  };
  await publishToUser(userId, GatewayEvent.USER_CONVERSATION_PIN_UPDATE, update);
}

export function registerConversationPinRoutes(app: FastifyInstance): void {
  /**
   * Pins a DM or a group at the top of your list. Returns since when; if it already was, as
   * it was (it doesn't move up: it keeps its place).
   */
  app.put(
    '/api/v1/users/@me/guilds/:guildId/pin',
    async (request, reply): Promise<PinnedConversation> => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      await enforce(BUCKETS.pinConversation, session.userId.toString(), reply);

      const { pinnedAt, changed } = await pin(BigInt(guildId), session.userId);
      if (changed) await announce(session.userId, guildId, pinnedAt);
      return { guildId, pinnedAt: pinnedAt.toISOString() };
    },
  );

  /** Unpins it. Unpinned, nothing changes. */
  app.delete('/api/v1/users/@me/guilds/:guildId/pin', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await enforce(BUCKETS.pinConversation, session.userId.toString(), reply);

    if (await unpin(BigInt(guildId), session.userId)) {
      await announce(session.userId, guildId, null);
    }
    return reply.status(204).send();
  });
}
