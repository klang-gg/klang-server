/**
 * Pinned messages (docs/02, pins; October 2026).
 *
 * Pinning is setting `pinned_at` and leaving in the conversation a `pin` notice that points
 * to the message (`reply_to_id`). The route checks the permission (`PIN_MESSAGES`,
 * docs/04); here lives what can't half-fail: the cap of 50 per channel and the notice, in
 * the same transaction.
 */
import { and, count, desc, eq, isNotNull, isNull, schema } from '@klang/db';
import { ErrorCode, PINS_MAX_PER_CHANNEL, generate, type Message } from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { hydrate } from './messages.js';

/**
 * A channel's pins, from the last pinned to the first. 50 at most, which is the cap: the
 * whole list fits in one page.
 *
 * Index: `messages_pinned_idx (channel_id, pinned_at DESC) WHERE pinned_at IS NOT NULL`.
 */
export async function listPinnedMessages(channelId: bigint, viewerId: bigint): Promise<Message[]> {
  const rows = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.channelId, channelId),
        isNotNull(schema.messages.pinnedAt),
        isNull(schema.messages.deletedAt),
      ),
    )
    .orderBy(desc(schema.messages.pinnedAt))
    .limit(PINS_MAX_PER_CHANNEL);

  return hydrate(rows, viewerId);
}

export interface PinResult {
  /** The "X pinned a message" notice, ready for the `MESSAGE_CREATE`. */
  readonly notice: Message;
  readonly pinnedAt: string;
}

/**
 * Pins one of the channel's messages. Returns null if it was already pinned: repeating it
 * isn't an error, but it doesn't leave another notice nor notify anyone either.
 *
 * The cap is counted with the channel's row locked (`FOR UPDATE`): without that, two
 * people pinning the 50th at once would both see 49 and the channel would end up with 51.
 */
export async function pinMessage(options: {
  readonly channelId: bigint;
  readonly guildId: bigint;
  readonly messageId: bigint;
  readonly actorId: bigint;
}): Promise<PinResult | null> {
  const { channelId, guildId, messageId, actorId } = options;
  const noticeId = generate();

  const pinnedAt = await db.transaction(async (tx) => {
    await tx
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .limit(1)
      .for('update');

    // The message has to be from this channel: the permission was checked on the URL's
    // (the same hole `requireMessage` closed in the audit, docs/09).
    const [message] = await tx
      .select({
        type: schema.messages.type,
        deletedAt: schema.messages.deletedAt,
        pinnedAt: schema.messages.pinnedAt,
      })
      .from(schema.messages)
      .where(and(eq(schema.messages.id, messageId), eq(schema.messages.channelId, channelId)))
      .limit(1);

    if (message?.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
    if (message.type !== 'default' && message.type !== 'reply') {
      throw new ApiError(ErrorCode.MESSAGE_NOT_PINNABLE, 400);
    }
    if (message.pinnedAt !== null) return null;

    const [tally] = await tx
      .select({ pinned: count() })
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, channelId), isNotNull(schema.messages.pinnedAt)));
    if ((tally?.pinned ?? 0) >= PINS_MAX_PER_CHANNEL) {
      throw new ApiError(ErrorCode.PINS_LIMIT_REACHED, 400, { max: PINS_MAX_PER_CHANNEL });
    }

    const now = new Date();
    await tx
      .update(schema.messages)
      .set({ pinnedAt: now })
      .where(eq(schema.messages.id, messageId));
    // The notice: written by whoever pins, without text, and pointing to the pinned one.
    await tx.insert(schema.messages).values({
      id: noticeId,
      channelId,
      guildId,
      authorId: actorId,
      type: 'pin',
      content: '',
      replyToId: messageId,
    });
    return now;
  });

  if (pinnedAt === null) return null;

  const [row] = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, noticeId))
    .limit(1);
  const [notice] = row ? await hydrate([row], actorId) : [];
  if (!notice) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

  return { notice, pinnedAt: pinnedAt.toISOString() };
}

/**
 * Unpins one of the channel's messages. Returns whether anything changed; if it wasn't
 * pinned, there's nothing to tell. Unpinning leaves no notice, like in Discord.
 */
export async function unpinMessage(channelId: bigint, messageId: bigint): Promise<boolean> {
  const removed = await db
    .update(schema.messages)
    .set({ pinnedAt: null })
    .where(
      and(
        eq(schema.messages.id, messageId),
        eq(schema.messages.channelId, channelId),
        isNotNull(schema.messages.pinnedAt),
      ),
    )
    .returning({ id: schema.messages.id });
  if (removed.length > 0) return true;

  // A message that isn't from this channel is "unknown", not "already unpinned".
  const [exists] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(and(eq(schema.messages.id, messageId), eq(schema.messages.channelId, channelId)))
    .limit(1);
  if (!exists) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  return false;
}
