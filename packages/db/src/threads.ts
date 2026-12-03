/**
 * Public threads (docs/02, threads) as the API and the gateway read them: a thread is a
 * `channels` row with `type = 'thread'`. Here, what both need: its shape on the wire and the
 * followed threads of the `READY`.
 */
import { READY_THREADS_PER_GUILD, activeThreadCutoff, type Thread } from '@klang/shared';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';

import type { Database } from './client.js';
import { inServerScope, scopeSize, type ServerScope } from './server-scope.js';

import { schema } from './index.js';

export type ChannelRow = typeof schema.channels.$inferSelect;

/** A thread row as it travels (`Thread`). `following` only where the reader is known. */
export function toThread(row: ChannelRow, following?: boolean): Thread {
  return {
    id: row.id.toString(),
    guildId: row.guildId.toString(),
    parentId: row.parentId?.toString() ?? '0',
    name: row.name,
    ownerId: row.ownerId?.toString() ?? null,
    locked: row.locked,
    messageCount: row.messageCount ?? 0,
    lastMessageId: row.lastMessageId?.toString() ?? null,
    ...(following === undefined ? {} : { following }),
  };
}

export interface FollowedThread {
  readonly row: ChannelRow;
  /** How far the person has read it, and their mentions in it (its `read_states` row). */
  readonly lastReadMessageId: bigint | null;
  readonly mentionCount: number;
}

/**
 * The active threads someone follows in these servers (a list, or all of theirs: `ServerScope`), at most `READY_THREADS_PER_GUILD` per
 * server (the most recent activity first), with their read state: what the `READY` brings
 * (docs/03, threads). Whether the person still sees each thread's channel isn't decided here:
 * `serverViewFor` keeps only those whose channel is in their view.
 *
 * One query: by `thread_members (user_id, thread_id)`, the threads by their primary key and the
 * read state by its own (`(user_id, channel_id)`). The window caps each server; the outer join
 * reads the rows of the ones kept.
 */
export async function followedThreadsOf(
  db: Database,
  userId: bigint,
  scope: ServerScope,
  now: number = Date.now(),
): Promise<Map<string, FollowedThread[]>> {
  const result = new Map<string, FollowedThread[]>();
  const size = scopeSize(scope);
  if (size === 0) return result;
  const c = schema.channels;
  const tm = schema.threadMembers;
  const rs = schema.readStates;

  const ranked = db
    .select({
      id: c.id,
      lastReadMessageId: rs.lastReadMessageId,
      mentionCount: rs.mentionCount,
      rank: sql<number>`row_number() over (partition by ${c.guildId} order by ${c.lastMessageId} desc)`.as(
        'rank',
      ),
    })
    .from(tm)
    .innerJoin(c, eq(c.id, tm.threadId))
    .leftJoin(rs, and(eq(rs.userId, userId), eq(rs.channelId, c.id)))
    .where(
      and(
        eq(tm.userId, userId),
        eq(c.type, 'thread'),
        inServerScope(db, c.guildId, scope),
        gte(c.lastMessageId, activeThreadCutoff(now)),
      ),
    )
    .as('ranked');

  const rows = await db
    .select({
      channel: c,
      lastReadMessageId: ranked.lastReadMessageId,
      mentionCount: ranked.mentionCount,
    })
    .from(ranked)
    .innerJoin(c, eq(c.id, ranked.id))
    .where(lte(ranked.rank, READY_THREADS_PER_GUILD))
    .orderBy(desc(c.lastMessageId))
    .limit(size * READY_THREADS_PER_GUILD);

  for (const row of rows) {
    const key = row.channel.guildId.toString();
    const list = result.get(key) ?? [];
    list.push({
      row: row.channel,
      lastReadMessageId: row.lastReadMessageId,
      mentionCount: row.mentionCount ?? 0,
    });
    result.set(key, list);
  }
  return result;
}
