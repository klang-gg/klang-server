/**
 * Deleting all of an account's messages (docs/18, idea 8; docs/09, the panel in 0.0.22):
 * admins only, with a strong limit and after seeing how many ("N messages in M channels"). One
 * `content_removal` decision whose notice is composed **when it ends**, with the real count.
 *
 * In the background, in batches of 500 by `messages_author_id_id_idx`: each batch, tombstones
 * in one transaction (`tombstoneInTransaction`, the same as deleting: without text, previews,
 * reactions, poll or panels, attachments detached and disposed of after the commit) and one
 * `MESSAGE_DELETE_BULK` per channel. One at a time per account (a lock in Valkey). Not for the
 * restricted codes: their evidence is kept one by one (docs/18).
 *
 * The job lives in the API process that took it: if that process stops halfway, the lock
 * expires (an hour without a batch) and running it again finishes the rest.
 */
import { and, asc, count, eq, inArray, isNull, lte, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  deleteAllMessagesSchema,
  generate,
  reasonEntry,
  timestampOf,
  type AdminMessagesSummary,
  type DecisionFacts,
  type DecisionPlace,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { applicationOfBot } from '../applications.js';
import { disposeInBackground, keysByMessage } from '../attachment-disposal.js';
import { db } from '../db.js';
import { decide, sendDeferredNotice } from '../decisions.js';
import { ApiError } from '../errors.js';
import { publishToGuild } from '../gateway.js';
import { logger } from '../logger.js';
import { tombstoneInTransaction } from '../messages.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { anyIdSchema, optionalInternalId } from '../staff-ids.js';
import { recordStaffAction, requireStaff } from '../staff.js';
import { valkey } from '../valkey.js';

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });

/** The summary's caps: beyond them it says "more than". */
const MESSAGES_CAP = 50_000;
const CHANNELS_CAP = 500;
const BATCH = 500;
/** The places a notice names (docs/02, the facts). */
const MAX_PLACES = 5;
/** How long the lock lasts without a batch: if the process dies, it's free again after this. */
const LOCK_SECONDS = 60 * 60;
/** The preview's count may have moved this much (new messages while confirming). */
const TOLERANCE = 0.1;

const lockKey = (userId: bigint) => `staff:delete-all:${userId.toString()}`;

/** "N messages in M channels", capped, by the author index. */
export async function messagesSummary(userId: bigint): Promise<AdminMessagesSummary> {
  const mine = db
    .select({ channelId: schema.messages.channelId })
    .from(schema.messages)
    .where(and(eq(schema.messages.authorId, userId), isNull(schema.messages.deletedAt)))
    .limit(MESSAGES_CAP + 1)
    .as('mine');
  const byChannel = await db
    .select({ channelId: mine.channelId, n: count() })
    .from(mine)
    .groupBy(mine.channelId)
    .limit(CHANNELS_CAP + 1);
  const messages = byChannel.reduce((total, row) => total + row.n, 0);
  const channelIds = byChannel.slice(0, CHANNELS_CAP).map((row) => row.channelId);
  const kinds =
    channelIds.length === 0
      ? []
      : await db
          .select({ guildId: schema.guilds.id, type: schema.guilds.type })
          .from(schema.channels)
          .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
          .where(inArray(schema.channels.id, channelIds))
          .limit(channelIds.length);
  const servers = new Set(kinds.filter((k) => k.type === 'server').map((k) => k.guildId));
  return {
    messages: Math.min(messages, MESSAGES_CAP),
    channels: Math.min(byChannel.length, CHANNELS_CAP),
    servers: servers.size,
    conversations: kinds.filter((k) => k.type !== 'server').length,
    capped: messages > MESSAGES_CAP || byChannel.length > CHANNELS_CAP,
  };
}

interface Progress {
  count: number;
  first: number;
  last: number;
  readonly places: Map<string, DecisionPlace & { readonly channelId: bigint }>;
}

/**
 * One batch: up to 500 tombstones in one transaction, then one bulk delete per channel. Only
 * what was written before the decision: its id is a snowflake taken when it was decided, so
 * `id <= decision` is "the messages that existed then" without storing anything else (docs/09,
 * the 0.0.22 review: before, what the person kept writing while the job ran was deleted too,
 * and the job could go on as long as they kept writing). By `messages_author_id_id_idx`.
 */
async function deleteBatch(userId: bigint, upTo: bigint, progress: Progress): Promise<number> {
  const rows = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.authorId, userId),
        lte(schema.messages.id, upTo),
        isNull(schema.messages.deletedAt),
      ),
    )
    .orderBy(asc(schema.messages.id))
    .limit(BATCH);
  if (rows.length === 0) return 0;
  const detached = await db.transaction(async (tx) => {
    const all: { messageId: bigint; keys: string[] }[] = [];
    for (const row of rows)
      all.push({ messageId: row.id, keys: await tombstoneInTransaction(tx, row) });
    return all;
  });
  // Message by message: a reported file is kept whichever of the batch it belongs to.
  const { keys, context } = keysByMessage(detached);
  disposeInBackground(keys, context);

  const channelIds = [...new Set(rows.map((row) => row.channelId))];
  const where = await db
    .select({
      channelId: schema.channels.id,
      channelName: schema.channels.name,
      guildId: schema.guilds.id,
      guildName: schema.guilds.name,
      guildType: schema.guilds.type,
    })
    .from(schema.channels)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
    .where(inArray(schema.channels.id, channelIds))
    .limit(channelIds.length);
  for (const channel of where) {
    const ids = rows.filter((row) => row.channelId === channel.channelId).map((r) => r.id);
    await publishToGuild(channel.guildId, GatewayEvent.MESSAGE_DELETE_BULK, {
      ids: ids.map(String),
      channelId: channel.channelId.toString(),
      guildId: channel.guildId.toString(),
    });
    const key = channel.channelId.toString();
    if (!progress.places.has(key)) {
      progress.places.set(key, {
        channelId: channel.channelId,
        ...(channel.guildType === 'server'
          ? { type: 'server', server: channel.guildName ?? '', channel: channel.channelName }
          : { type: channel.guildType }),
      });
    }
  }
  for (const row of rows) {
    const at = timestampOf(row.id);
    progress.first = Math.min(progress.first, at);
    progress.last = Math.max(progress.last, at);
  }
  progress.count += rows.length;
  return rows.length;
}

/**
 * The job: batch after batch until none is left, then the notice with the real count. A bot's
 * (U20) names its application, whose owner gets the notice.
 */
async function runDeletion(
  userId: bigint,
  decisionId: bigint,
  application: string | null,
): Promise<void> {
  const progress: Progress = {
    count: 0,
    first: Number.POSITIVE_INFINITY,
    last: 0,
    places: new Map(),
  };
  try {
    for (;;) {
      const done = await deleteBatch(userId, decisionId, progress);
      if (done === 0) break;
      await valkey.expire(lockKey(userId), LOCK_SECONDS);
    }
    if (progress.count > 0) {
      const places = [...progress.places.values()].map(
        ({ channelId: _channel, ...place }) => place,
      );
      const facts: DecisionFacts = {
        kind: 'messages',
        count: progress.count,
        first: new Date(progress.first).toISOString(),
        last: new Date(progress.last).toISOString(),
        places: places.slice(0, MAX_PLACES),
        ...(places.length > MAX_PLACES ? { morePlaces: places.length - MAX_PLACES } : {}),
        ...(application === null ? {} : { application }),
      };
      await sendDeferredNotice(decisionId, facts);
    }
    logger.info(
      { userId: userId.toString(), decision: decisionId.toString(), deleted: progress.count },
      'all messages of an account deleted',
    );
  } catch (error) {
    logger.error(
      { err: error, userId: userId.toString(), deleted: progress.count },
      'failed to delete all the messages of an account',
    );
  } finally {
    await valkey.del(lockKey(userId)).catch(() => undefined);
  }
}

export function registerAdminDeleteAllRoutes(app: FastifyInstance): void {
  app.get(
    '/api/admin/v1/users/:id/messages/summary',
    async (request): Promise<AdminMessagesSummary> => {
      await requireStaff(request, { admin: true });
      const { id } = idParams.parse(request.params);
      return messagesSummary(id);
    },
  );

  app.post('/api/admin/v1/users/:id/messages/delete-all', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const body = deleteAllMessagesSchema.parse(request.body);
    await enforce(BUCKETS.deleteAllMessages, me.userId.toString(), reply);
    const userId = id;
    if (reasonEntry(body.reasonCode).treatment === 'restricted') {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        reasonCode: 'Not with a restricted code: its evidence is kept one message at a time.',
      });
    }
    const [onStaff] = await db
      .select({ userId: schema.staffMembers.userId })
      .from(schema.staffMembers)
      .where(eq(schema.staffMembers.userId, userId))
      .limit(1);
    if (onStaff) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);

    const now = await messagesSummary(userId);
    if (Math.abs(now.messages - body.expectedCount) > body.expectedCount * TOLERANCE) {
      throw new ApiError(ErrorCode.MESSAGE_COUNT_CHANGED, 409, { count: now.messages });
    }
    const taken = await valkey.set(lockKey(userId), me.userId.toString(), 'EX', LOCK_SECONDS, 'NX');
    if (taken !== 'OK') throw new ApiError(ErrorCode.MESSAGES_DELETION_RUNNING, 409);

    // A bot's messages are about its application (U20): its owner gets the notice.
    const bot = await applicationOfBot(userId);
    let decisionId: bigint;
    try {
      const { row } = await decide(
        {
          staffId: me.userId,
          type: 'content_removal',
          target:
            bot === null
              ? { kind: 'user', userId }
              : { kind: 'application', applicationId: bot.id },
          reasonCode: body.reasonCode,
          statement: body.statement,
          internalNote: body.internalNote,
          automatedDetection: body.automatedDetection,
          reportId: optionalInternalId(body.reportId),
          facts: null,
        },
        { id: generate(), deferNotice: true },
      );
      decisionId = row.id;
    } catch (error) {
      await valkey.del(lockKey(userId));
      throw error;
    }
    await recordStaffAction({
      staffId: me.userId,
      action: 'messages_delete_all',
      targetType: 'user',
      targetId: userId,
      reason: body.internalNote,
      details: {
        decision: decisionId.toString(),
        reasonCode: body.reasonCode,
        expectedCount: body.expectedCount,
        report: body.reportId ?? null,
      },
    });
    void runDeletion(userId, decisionId, bot?.name ?? null);
    return reply.status(202).send({ decision: decisionId.toString(), expectedCount: now.messages });
  });
}

/** For the tests: whether a deletion is running for that account. */
export async function deletionRunning(userId: bigint): Promise<boolean> {
  return (await valkey.exists(lockKey(userId))) === 1;
}
