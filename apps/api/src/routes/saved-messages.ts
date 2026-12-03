/**
 * Saved messages (docs/02, `saved_messages`; Klang 0.0.19): the list of yours in pages,
 * their ids, saving and removing. Only whoever saves them sees them: everything hangs from
 * `@me`.
 *
 * A reference is saved, not a copy: the list reads the messages when asked for, so they come
 * out as they are now, and what was deleted or what you can no longer see doesn't come out
 * (the row stays). Each change reaches your other sessions through your channel
 * (`SAVED_MESSAGE_ADD` and `SAVED_MESSAGE_REMOVE`, docs/03), so the client asks for the ids
 * once per session.
 */
import { and, count, desc, eq, inArray, isNull, lt, schema } from '@klang/db';
import { GatewayEvent, type SavedMessagePayload } from '@klang/protocol';
import {
  ErrorCode,
  MAX_SAVED_MESSAGES,
  SAVED_MESSAGES_PAGE_SIZE,
  generate,
  saveMessageSchema,
  savedMessagesQuerySchema,
  snowflakeSchema,
  type SavedMessageIds,
  type SavedMessage,
  type SavedMessagesPage,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { hydrate, requireMessage } from '../messages.js';
import { requireConversationAccess } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const savedParams = z.object({ messageId: snowflakeSchema });

/** The page's conversations you can still see, as when reading them (once each). */
async function visibleConversations(
  channelIds: readonly bigint[],
  userId: bigint,
): Promise<Set<bigint>> {
  const distinct = [...new Set(channelIds)];
  const visible = await Promise.all(
    distinct.map(async (channelId) => {
      try {
        await requireConversationAccess(channelId, userId);
        return true;
      } catch (error) {
        // No access (or the conversation no longer exists): it doesn't come out. Anything else is a real failure.
        if (error instanceof ApiError) return false;
        throw error;
      }
    }),
  );
  return new Set(distinct.filter((_, index) => visible[index]));
}

export function registerSavedMessageRoutes(app: FastifyInstance): void {
  /**
   * A page of your saved ones, from the last saved to the first, with the messages as they
   * are now. What you can no longer see or was deleted doesn't come out, but the cursor
   * continues after the last row read: a page with gaps doesn't cut the list.
   */
  app.get('/api/v1/users/@me/saved-messages', async (request): Promise<SavedMessagesPage> => {
    const session = await requireSession(request);
    const { before } = savedMessagesQuerySchema.parse(request.query);

    // Index: (user_id, id DESC).
    const rows = await db
      .select()
      .from(schema.savedMessages)
      .where(
        and(
          eq(schema.savedMessages.userId, session.userId),
          before === undefined ? undefined : lt(schema.savedMessages.id, BigInt(before)),
        ),
      )
      .orderBy(desc(schema.savedMessages.id))
      .limit(SAVED_MESSAGES_PAGE_SIZE);
    const last = rows.at(-1);
    const nextCursor = rows.length === SAVED_MESSAGES_PAGE_SIZE && last ? last.id.toString() : null;
    if (rows.length === 0) return { saved: [], nextCursor };

    const visible = await visibleConversations(
      rows.map((row) => row.channelId),
      session.userId,
    );
    const shown = rows.filter((row) => visible.has(row.channelId));
    if (shown.length === 0) return { saved: [], nextCursor };

    // By `messages`'s PK, with its conversation and not deleted (like `requireMessage`): a
    // message doesn't sneak in from another conversation even if the row said otherwise.
    const messages = await db
      .select()
      .from(schema.messages)
      .where(
        and(
          inArray(
            schema.messages.id,
            shown.map((row) => row.messageId),
          ),
          isNull(schema.messages.deletedAt),
        ),
      )
      .limit(SAVED_MESSAGES_PAGE_SIZE);
    const ofItsConversation = new Map(
      messages
        .filter((message) =>
          shown.some((row) => row.messageId === message.id && row.channelId === message.channelId),
        )
        .map((message) => [message.id, message]),
    );
    const hydrated = new Map(
      (await hydrate([...ofItsConversation.values()], session.userId)).map((message) => [
        message.id,
        message,
      ]),
    );

    const saved: SavedMessage[] = [];
    for (const row of shown) {
      const message = hydrated.get(row.messageId.toString());
      if (message) saved.push({ id: row.id.toString(), message });
    }
    return { saved, nextCursor };
  });

  /** The ids of the messages you have saved (500 at most): for each one's menu. */
  app.get('/api/v1/users/@me/saved-messages/ids', async (request): Promise<SavedMessageIds> => {
    const session = await requireSession(request);
    // Index: (user_id, id DESC).
    const rows = await db
      .select({ messageId: schema.savedMessages.messageId })
      .from(schema.savedMessages)
      .where(eq(schema.savedMessages.userId, session.userId))
      .orderBy(desc(schema.savedMessages.id))
      .limit(MAX_SAVED_MESSAGES);
    return { ids: rows.map((row) => row.messageId.toString()) };
  });

  /**
   * Saves a message you can see: its conversation, as when reading it, and the message, from
   * it and not deleted. Saving it again changes nothing (not even its place in the list) and
   * doesn't notify.
   */
  app.put('/api/v1/users/@me/saved-messages/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { messageId } = savedParams.parse(request.params);
    const { channelId } = saveMessageSchema.parse(request.body);
    await enforce(BUCKETS.savedMessages, session.userId.toString(), reply);

    await requireConversationAccess(BigInt(channelId), session.userId);
    await requireMessage(BigInt(messageId), BigInt(channelId));

    const ofUser = eq(schema.savedMessages.userId, session.userId);
    // By the index's prefix (user_id, message_id).
    const [saved] = await db.select({ total: count() }).from(schema.savedMessages).where(ofUser);
    if ((saved?.total ?? 0) >= MAX_SAVED_MESSAGES) {
      const [alreadyThere] = await db
        .select({ id: schema.savedMessages.id })
        .from(schema.savedMessages)
        .where(and(ofUser, eq(schema.savedMessages.messageId, BigInt(messageId))))
        .limit(1);
      if (alreadyThere) return reply.status(204).send();
      throw new ApiError(ErrorCode.SAVED_MESSAGES_FULL, 400, { max: MAX_SAVED_MESSAGES });
    }

    const [added] = await db
      .insert(schema.savedMessages)
      .values({
        id: generate(),
        userId: session.userId,
        messageId: BigInt(messageId),
        channelId: BigInt(channelId),
      })
      .onConflictDoNothing()
      .returning({ id: schema.savedMessages.id });
    // Postgres first, then the event: to your other sessions.
    if (added) {
      const notice: SavedMessagePayload = { messageId };
      await publishToUser(session.userId, GatewayEvent.SAVED_MESSAGE_ADD, notice);
    }
    return reply.status(204).send();
  });

  /** Removes it from your saved ones. Removing one that wasn't there isn't an error and doesn't notify. */
  app.delete('/api/v1/users/@me/saved-messages/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { messageId } = savedParams.parse(request.params);
    await enforce(BUCKETS.savedMessages, session.userId.toString(), reply);

    // Index: the unique (user_id, message_id).
    const removed = await db
      .delete(schema.savedMessages)
      .where(
        and(
          eq(schema.savedMessages.userId, session.userId),
          eq(schema.savedMessages.messageId, BigInt(messageId)),
        ),
      )
      .returning({ id: schema.savedMessages.id });
    if (removed.length > 0) {
      const notice: SavedMessagePayload = { messageId };
      await publishToUser(session.userId, GatewayEvent.SAVED_MESSAGE_REMOVE, notice);
    }
    return reply.status(204).send();
  });
}
