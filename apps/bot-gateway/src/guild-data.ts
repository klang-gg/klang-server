/**
 * What the bot gateway reads from Postgres, always **outside the fanout** (docs/03, rule 2): on
 * `IDENTIFY` and `RESUME`, on each `GUILD_CREATE`, and when a server's view is rebuilt after an
 * invalidation. Events are then translated with what this leaves in memory.
 *
 * - each server's members, for the `GUILD_CREATE` and for the `member` of every
 *   `MESSAGE_CREATE`, kept up to date by `GUILD_MEMBER_*` (gateway.ts). Up to
 *   `MEMBER_CACHE_LIMIT` per server: past it, a message from someone not loaded goes without
 *   `member`, as Discord allows;
 * - the active threads of the channels a bot sees, for the `GUILD_CREATE`.
 */
import type { MemberSource, UserSource } from '@klang/bot-api';
import { and, desc, eq, gte, inArray, schema, toThread } from '@klang/db';
import { MAX_ROLES_PER_GUILD, activeThreadCutoff, type Thread } from '@klang/shared';

import { db } from './db.js';

/** Members kept in memory per server (the bots' servers are the beta's: small). */
export const MEMBER_CACHE_LIMIT = 5_000;

/** Active threads a `GUILD_CREATE` carries at most. */
export const GUILD_CREATE_THREADS_LIMIT = 500;

type UserRow = typeof schema.users.$inferSelect;

/** A user row as the converters read it: what anyone sees of them. */
export function userSourceOf(row: UserRow): UserSource {
  return {
    id: row.id.toString(),
    username: row.username,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    bannerUrl: row.bannerUrl,
    accentColor: row.accentColor,
    flags: row.flags.toString(),
    ...(row.bot ? { bot: true } : {}),
  };
}

/**
 * A server's members, with their users and their roles: two queries. By `guild_members`'
 * primary key `(guild_id, user_id)` and `member_roles`' `(guild_id, user_id, role_id)`.
 */
export async function loadMembers(guildId: bigint): Promise<Map<string, MemberSource>> {
  const rows = await db
    .select({ member: schema.guildMembers, user: schema.users })
    .from(schema.guildMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
    .where(eq(schema.guildMembers.guildId, guildId))
    .orderBy(schema.guildMembers.userId)
    .limit(MEMBER_CACHE_LIMIT);
  if (rows.length === 0) return new Map();

  const userIds = rows.map((row) => row.user.id);
  const assignments = await db
    .select({ userId: schema.memberRoles.userId, roleId: schema.memberRoles.roleId })
    .from(schema.memberRoles)
    .where(
      and(eq(schema.memberRoles.guildId, guildId), inArray(schema.memberRoles.userId, userIds)),
    )
    .limit(userIds.length * MAX_ROLES_PER_GUILD);
  const roles = new Map<string, string[]>();
  for (const row of assignments) {
    const key = row.userId.toString();
    const list = roles.get(key);
    if (list) list.push(row.roleId.toString());
    else roles.set(key, [row.roleId.toString()]);
  }

  return new Map(
    rows.map(({ member, user }) => [
      user.id.toString(),
      {
        user: userSourceOf(user),
        roleIds: roles.get(user.id.toString()) ?? [],
        nickname: member.nickname,
        joinedAt: member.joinedAt.toISOString(),
        communicationDisabledUntil: member.communicationDisabledUntil?.toISOString() ?? null,
      },
    ]),
  );
}

/**
 * The active threads (docs/02, threads: activity in the last 7 days) of these channels, the most
 * recent first. Through `channels_threads_idx (parent_id, last_message_id DESC) WHERE type =
 * 'thread'`.
 */
export async function activeThreadsOf(parentIds: readonly string[]): Promise<Thread[]> {
  if (parentIds.length === 0) return [];
  const rows = await db
    .select()
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.type, 'thread'),
        inArray(
          schema.channels.parentId,
          parentIds.map((id) => BigInt(id)),
        ),
        gte(schema.channels.lastMessageId, activeThreadCutoff()),
      ),
    )
    .orderBy(desc(schema.channels.lastMessageId))
    .limit(GUILD_CREATE_THREADS_LIMIT);
  return rows.map((row) => toThread(row));
}

/**
 * Which of these threads a bot follows (its thread members, for `THREAD_LIST_SYNC`, 0.0.28): by the
 * primary key of `thread_members` (`thread_id`, `user_id`).
 */
export async function threadFollowsOf(
  userId: bigint,
  threadIds: readonly string[],
): Promise<{ threadId: string; joinedAt: string }[]> {
  if (threadIds.length === 0) return [];
  const rows = await db
    .select({
      threadId: schema.threadMembers.threadId,
      createdAt: schema.threadMembers.createdAt,
    })
    .from(schema.threadMembers)
    .where(
      and(
        eq(schema.threadMembers.userId, userId),
        inArray(
          schema.threadMembers.threadId,
          threadIds.map((id) => BigInt(id)),
        ),
      ),
    )
    .limit(threadIds.length);
  return rows.map((row) => ({
    threadId: row.threadId.toString(),
    joinedAt: row.createdAt.toISOString(),
  }));
}
