/**
 * Who reacted with an emoji to a message (`GET …/reactions/:emoji`, like in Discord): what
 * a chip's tooltip and the "View reactions" dialog show.
 *
 * By user id and with a cursor (`after`), never OFFSET, over the
 * `(message_id, emoji, user_id)` index (docs/02, `reactions`): the query reads exactly the
 * page's rows, already in order.
 */
import { and, asc, eq, gt, schema } from '@klang/db';
import { parseReactionEmoji, type Reactor } from '@klang/shared';

import { db } from './db.js';
import { requireMessage } from './messages.js';
import { toPublicUser } from './serializers.js';

/**
 * The key the reaction is stored under. A server emoji is stored with its name
 * (`name:id`), which may not be the one the requester asks for (it was renamed, or a bot
 * asks for it by its id with another name): it's looked up by id among that message's
 * ones, like when adding it (emojis.ts, `customEmojiReaction`). Null if there's none.
 * The routes that remove other people's reactions use it too (routes/channels.ts).
 */
export async function storedReactionKey(messageId: bigint, emoji: string): Promise<string | null> {
  const parsed = parseReactionEmoji(emoji);
  if (parsed?.kind !== 'custom') return emoji;
  const present = await db
    .selectDistinct({ emoji: schema.reactions.emoji })
    .from(schema.reactions)
    .where(eq(schema.reactions.messageId, messageId))
    .limit(200);
  return present.find((r) => r.emoji.endsWith(`:${parsed.id}`))?.emoji ?? null;
}

export async function reactionUsers(input: {
  readonly messageId: bigint;
  readonly channelId: bigint;
  readonly guildId: bigint;
  /** In a server the nickname is fetched; in a DM or a group there's none. */
  readonly inServer: boolean;
  readonly emoji: string;
  readonly after: bigint | undefined;
  readonly limit: number;
}): Promise<Reactor[]> {
  // The message, from that channel and not deleted (otherwise, the neighbouring routes'
  // 404), at the same time as the key: they don't depend on each other.
  const [, key] = await Promise.all([
    requireMessage(input.messageId, input.channelId),
    storedReactionKey(input.messageId, input.emoji),
  ]);
  if (key === null) return [];

  const r = schema.reactions;
  const condition = and(
    eq(r.messageId, input.messageId),
    eq(r.emoji, key),
    input.after === undefined ? undefined : gt(r.userId, input.after),
  );

  if (!input.inServer) {
    const rows = await db
      .select({ user: schema.users })
      .from(r)
      .innerJoin(schema.users, eq(schema.users.id, r.userId))
      .where(condition)
      .orderBy(asc(r.userId))
      .limit(input.limit);
    return rows.map((row) => ({ ...toPublicUser(row.user), nickname: null }));
  }

  // The nickname, by the PK of `guild_members` `(guild_id, user_id)`. Whoever is no longer
  // in the server still shows up (their reaction stays), without a nickname.
  const m = schema.guildMembers;
  const rows = await db
    .select({ user: schema.users, nickname: m.nickname })
    .from(r)
    .innerJoin(schema.users, eq(schema.users.id, r.userId))
    .leftJoin(m, and(eq(m.guildId, input.guildId), eq(m.userId, r.userId)))
    .where(condition)
    .orderBy(asc(r.userId))
    .limit(input.limit);
  return rows.map((row) => ({ ...toPublicUser(row.user), nickname: row.nickname }));
}
