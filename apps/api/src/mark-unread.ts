/**
 * "Mark as unread" from a message (docs/02 `read_states`; Klang 0.0.20), as in Discord.
 *
 * The read pointer goes **back** to just before the marked message (`unreadPointerFor`):
 * the channel is unread from there, the first unread is that message and the client puts
 * its "New" divider above it. The mention counter is recomputed with the rules it was
 * counted with (`countsAsUnreadMention`, @klang/shared): in a DM or a group, every message
 * from someone else; in a server, what mentions you, without `@everyone` if you have the
 * server, the channel or what it hangs from muted. It's the only write that moves the pointer backwards:
 * reading (`markRead`) still only moves it forward.
 */
import { and, desc, eq, gt, gte, inArray, schema } from '@klang/db';
import {
  MARK_UNREAD_SCAN_LIMIT,
  isMutedNow,
  unreadMentionCount,
  unreadPointerFor,
  type MarkUnreadResult,
} from '@klang/shared';

import { db } from './db.js';
import { requireMessage } from './messages.js';
import type { ChannelAccess } from './permissions.js';

/**
 * Whether the server, that channel or what it hangs from are muted for this person right now
 * (docs/02, muting): its category (Klang 0.0.24) and, in a thread, its channel and that one's
 * category, as the client and `countMentions` say.
 */
async function mutedNow(guildId: bigint, access: ChannelAccess, userId: bigint): Promise<boolean> {
  const own = access.parent ?? access.channel;
  const covering = [access.channel.id, own.id, own.parentId].filter(
    (id): id is bigint => id !== null,
  );
  const [[member], [readState]] = await Promise.all([
    db
      .select({ mutedUntil: schema.guildMembers.mutedUntil })
      .from(schema.guildMembers)
      .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
      .limit(1),
    db
      .select({ mutedUntil: schema.readStates.mutedUntil })
      .from(schema.readStates)
      .where(
        and(
          eq(schema.readStates.userId, userId),
          inArray(schema.readStates.channelId, [...new Set(covering)]),
          gt(schema.readStates.mutedUntil, new Date()),
        ),
      )
      .limit(1),
  ]);
  return isMutedNow(member?.mutedUntil?.getTime(), Date.now()) || readState !== undefined;
}

/**
 * Marks the channel unread from `messageId` on and returns the new pointer and counter. The
 * caller has already checked the access (`requireConversationAccess`) and publishes the
 * `MESSAGE_ACK` with `manual: true` afterwards.
 */
export async function markUnread(
  userId: bigint,
  access: ChannelAccess,
  messageId: bigint,
): Promise<MarkUnreadResult> {
  const channelId = access.channel.id;
  // It has to be a message of this channel (also one of yours): what doesn't exist, or was
  // deleted, is a 404 like everywhere else.
  await requireMessage(messageId, channelId);

  const m = schema.messages;
  // From the newest back to the marked one, with what decides whether each counts and nothing
  // else (no text): by `(channel_id, id DESC)`, the index of every page.
  const [rows, muted] = await Promise.all([
    db
      .select({
        type: m.type,
        authorId: m.authorId,
        deletedAt: m.deletedAt,
        mentionUserIds: m.mentionUserIds,
        mentionRoleIds: m.mentionRoleIds,
        mentionsEveryone: m.mentionsEveryone,
      })
      .from(m)
      .where(and(eq(m.channelId, channelId), gte(m.id, messageId)))
      .orderBy(desc(m.id))
      .limit(MARK_UNREAD_SCAN_LIMIT),
    access.guildType === 'server' ? mutedNow(access.guildId, access, userId) : false,
  ]);

  const mentionCount = unreadMentionCount(
    rows.map((row) => ({
      type: row.type,
      authorId: row.authorId?.toString() ?? null,
      deleted: row.deletedAt !== null,
      mentionUserIds: row.mentionUserIds.map(String),
      mentionRoleIds: row.mentionRoleIds.map(String),
      mentionsEveryone: row.mentionsEveryone,
    })),
    {
      userId: userId.toString(),
      conversation: access.guildType === 'server' ? 'server' : 'private',
      roleIds: access.member.roles.map((role) => role.id),
      muted,
    },
  );

  const pointer = unreadPointerFor(messageId.toString());
  await db
    .insert(schema.readStates)
    .values({ userId, channelId, lastReadMessageId: BigInt(pointer), mentionCount })
    .onConflictDoUpdate({
      target: [schema.readStates.userId, schema.readStates.channelId],
      // As asked, not the greater one: it's the only write that goes backwards. The mute
      // isn't touched (docs/02).
      set: { lastReadMessageId: BigInt(pointer), mentionCount },
    });

  return { channelId: channelId.toString(), messageId: pointer, mentionCount };
}
