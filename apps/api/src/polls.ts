/**
 * Polls (docs/02, polls): creating them with their message, counting them on read,
 * voting, closing them (by hand and on expiry) and seeing who voted.
 *
 * The poll hangs off the message: it's sent through the usual route (send-message.ts)
 * and read with it (`hydrate`, messages.ts), so what's here is only its own stuff. Results
 * aren't stored: they're counted over the PK of `poll_votes`, like reactions.
 */
import { and, asc, eq, gt, inArray, isNull, lte, schema, sql, type SQL } from '@klang/db';
import { GatewayEvent, type PollEndPayload, type PollVoteUpdatePayload } from '@klang/protocol';
import {
  ErrorCode,
  generate,
  parseReactionEmoji,
  pollEndSummary,
  voteRejection,
  reactionText,
  pollAnswerSchema,
  type CreatePoll,
  type Poll,
  type PublicUser,
  type PollAnswer,
  type PollResult,
} from '@klang/shared';
import { z } from 'zod';

import { db } from './db.js';
import { usableEmojis } from './emojis.js';
import { ApiError } from './errors.js';
import { publishToConversation } from './gateway.js';
import { logger } from './logger.js';
import { hydrate, type MessageRow } from './messages.js';
import { toPublicUser } from './serializers.js';
import { announceRevival, wasInactive } from './threads.js';
import { valkey } from './valkey.js';

type PollRow = typeof schema.polls.$inferSelect;
type ChannelRow = typeof schema.channels.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Transaction;

const answersSchema = z.array(pollAnswerSchema).min(1).max(10);

/** The stored answers, validated again when read: whatever doesn't comply isn't handed out. */
function answersOf(row: PollRow): PollAnswer[] {
  const parsed = answersSchema.safeParse(row.answers);
  return parsed.success ? parsed.data : [];
}

/**
 * A new poll's answers, with their id (1, 2, 3…) and the emoji that counts: a server one
 * only if the creator can use it (they're in that server), with its real name; otherwise,
 * no emoji, just like in a message it stays as `:name:`.
 */
export async function preparePollAnswers(
  authorId: bigint,
  poll: CreatePoll,
): Promise<PollAnswer[]> {
  const parsed = poll.answers.map((answer) =>
    answer.emoji == null ? null : parseReactionEmoji(answer.emoji),
  );
  const custom = parsed.flatMap((p) => (p?.kind === 'custom' ? [BigInt(p.id)] : []));
  const usable = await usableEmojis(authorId, [...new Set(custom)]);

  return poll.answers.map((answer, index) => {
    const p = parsed[index] ?? null;
    let emoji: string | null = null;
    if (p?.kind === 'unicode') emoji = p.emoji;
    if (p?.kind === 'custom') {
      const stored = usable.get(p.id);
      emoji = stored
        ? reactionText({ id: p.id, name: stored.name, animated: stored.animated })
        : null;
    }
    return { id: index + 1, text: answer.text, emoji };
  });
}

/** A new poll's row. Whoever creates the message inserts it, in their transaction. */
export function newPollRow(input: {
  readonly messageId: bigint;
  readonly channelId: bigint;
  readonly guildId: bigint;
  readonly question: string;
  readonly answers: readonly PollAnswer[];
  readonly allowMultiselect: boolean;
  /** In hours. */
  readonly duration: number;
}): typeof schema.polls.$inferInsert {
  return {
    messageId: input.messageId,
    channelId: input.channelId,
    guildId: input.guildId,
    question: input.question,
    answers: [...input.answers],
    allowMultiselect: input.allowMultiselect,
    expiresAt: new Date(Date.now() + input.duration * 60 * 60 * 1000),
  };
}

/** How a poll travels, with its results and what the viewer voted. */
export function toPoll(row: PollRow, tally: PollTally | undefined, me: readonly number[]): Poll {
  return {
    question: row.question,
    answers: answersOf(row),
    allowMultiselect: row.allowMultiselect,
    expiresAt: row.expiresAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    results: tally?.results ?? [],
    voters: tally?.voters ?? 0,
    me: [...me].sort((a, b) => a - b),
    version: row.version,
  };
}

export interface PollTally {
  readonly results: PollResult[];
  readonly voters: number;
}

/**
 * Some polls' results in one query: votes per answer and users who voted, with `GROUPING
 * SETS` (the poll's total comes in the row without an answer). By the PK `(message_id,
 * answer_id, user_id)`: one index scan per poll.
 */
async function count(executor: Executor, ids: readonly bigint[]): Promise<Map<bigint, PollTally>> {
  const tallies = new Map<bigint, { results: PollResult[]; voters: number }>();
  if (ids.length === 0) return tallies;
  const v = schema.pollVotes;
  const rows = await executor
    .select({
      messageId: v.messageId,
      // Null in the poll's total row.
      answerId: sql<number | null>`${v.answerId}`,
      howMany: sql<number>`count(distinct ${v.userId})::int`,
    })
    .from(v)
    .where(inArray(v.messageId, [...ids]))
    // No Drizzle SQL for GROUPING SETS: it's the only way to get both counts (per answer
    // and distinct users) in a single scan.
    .groupBy(sql`grouping sets ((${v.messageId}, ${v.answerId}), (${v.messageId}))`)
    // Ten answers and one total per poll, at most.
    .limit(ids.length * 11);
  for (const row of rows) {
    const tally = tallies.get(row.messageId) ?? { results: [], voters: 0 };
    if (row.answerId === null) tally.voters = row.howMany;
    else if (row.howMany > 0) tally.results.push({ answerId: row.answerId, count: row.howMany });
    tallies.set(row.messageId, tally);
  }
  for (const tally of tallies.values()) tally.results.sort((a, b) => a.answerId - b.answerId);
  return tallies;
}

/**
 * Some messages' polls, as seen by `viewerId`, in one round trip (the three queries at
 * once). It's only called with the messages that carry the `ENCUESTA` bit: a page without
 * polls asks nothing.
 */
export async function pollsOf(
  messageIds: readonly bigint[],
  viewerId: bigint,
): Promise<Map<bigint, Poll>> {
  const result = new Map<bigint, Poll>();
  if (messageIds.length === 0) return result;
  const ids = [...messageIds];
  const [rows, tallies, mine] = await Promise.all([
    db.select().from(schema.polls).where(inArray(schema.polls.messageId, ids)).limit(ids.length),
    count(db, ids),
    db
      .select({ messageId: schema.pollVotes.messageId, answerId: schema.pollVotes.answerId })
      .from(schema.pollVotes)
      // By `poll_votes_user_id_idx (user_id, message_id)`.
      .where(and(eq(schema.pollVotes.userId, viewerId), inArray(schema.pollVotes.messageId, ids)))
      .limit(ids.length * 10),
  ]);
  const meByPoll = new Map<bigint, number[]>();
  for (const vote of mine)
    meByPoll.set(vote.messageId, [...(meByPoll.get(vote.messageId) ?? []), vote.answerId]);
  for (const row of rows) {
    result.set(
      row.messageId,
      toPoll(row, tallies.get(row.messageId), meByPoll.get(row.messageId) ?? []),
    );
  }
  return result;
}

/**
 * Votes (or changes or removes the vote: `answerIds` is the whole list). With the poll's
 * row locked: two votes at once get ordered, and each one counts what the previous one
 * left with its `version`. `null` if nothing changed (it's not news).
 */
export async function vote(input: {
  readonly messageId: bigint;
  readonly channelId: bigint;
  readonly userId: bigint;
  readonly answerIds: readonly number[];
}): Promise<PollVoteUpdatePayload | null> {
  const { messageId, channelId, userId } = input;
  const v = schema.pollVotes;
  return db.transaction(async (tx) => {
    const [poll] = await tx
      .select({
        row: schema.polls,
        // The database's clock, the same the sweep closes with.
        expired: sql<boolean>`${schema.polls.expiresAt} <= now()`,
      })
      .from(schema.polls)
      .where(and(eq(schema.polls.messageId, messageId), eq(schema.polls.channelId, channelId)))
      .limit(1)
      .for('update');
    if (!poll) throw new ApiError(ErrorCode.UNKNOWN_POLL, 404);
    const { row } = poll;
    if (row.endedAt !== null || poll.expired) throw new ApiError(ErrorCode.POLL_CLOSED, 400);
    const reason = voteRejection(
      { answers: answersOf(row), allowMultiselect: row.allowMultiselect },
      input.answerIds,
    );
    if (reason !== null) throw new ApiError(ErrorCode.INVALID_BODY, 400, { answerIds: reason });

    const before = await tx
      .select({ answerId: v.answerId })
      .from(v)
      .where(and(eq(v.userId, userId), eq(v.messageId, messageId)))
      .limit(10);
    const had = new Set(before.map((vote) => vote.answerId));
    const wants = new Set(input.answerIds);
    const toRemove = [...had].filter((id) => !wants.has(id));
    const toAdd = [...wants].filter((id) => !had.has(id));
    if (toRemove.length === 0 && toAdd.length === 0) return null;

    if (toRemove.length > 0) {
      await tx
        .delete(v)
        .where(
          and(eq(v.messageId, messageId), eq(v.userId, userId), inArray(v.answerId, toRemove)),
        );
    }
    if (toAdd.length > 0) {
      await tx
        .insert(v)
        .values(toAdd.map((answerId) => ({ messageId, answerId, userId })))
        .onConflictDoNothing();
    }
    const [bumped] = await tx
      .update(schema.polls)
      .set({ version: sql`${schema.polls.version} + 1` })
      .where(eq(schema.polls.messageId, messageId))
      .returning({ version: schema.polls.version });
    const tally = (await count(tx, [messageId])).get(messageId);

    return {
      guildId: row.guildId.toString(),
      channelId: channelId.toString(),
      messageId: messageId.toString(),
      userId: userId.toString(),
      answerIds: [...wants].sort((a, b) => a - b),
      added: toAdd.sort((a, b) => a - b),
      removed: toRemove.sort((a, b) => a - b),
      results: tally?.results ?? [],
      voters: tally?.voters ?? 0,
      version: bumped?.version ?? row.version + 1,
    };
  });
}

/** A poll that has just ended, with its notice already written in the same transaction. */
interface EndedPoll {
  /** Its `MESSAGE_POLL_END`, with the final results. */
  readonly end: PollEndPayload;
  /** Its `poll_result` notice (docs/02, polls). */
  readonly notice: MessageRow;
  /**
   * Its channel's row, read before the notice: in a thread, its `last_message_id` from before
   * says whether the notice brings it back (docs/02, threads). `undefined` can't happen (the
   * poll goes with its channel), but then it's published like a channel's.
   */
  readonly channel: ChannelRow | undefined;
}

/**
 * Ends the open polls `which` picks and writes each one's `poll_result` notice (docs/02,
 * polls), all in one transaction.
 *
 * The claim is the `UPDATE … WHERE ended_at IS NULL RETURNING` that ends them: only whoever
 * ends a poll (the sweep of any API instance, or its creator closing it) gets its row back, so
 * there's exactly one notice per poll even with several instances at once. The other waits for
 * the row lock and, re-checking `ended_at`, gets nothing. A poll deleted before it ends has no
 * row left (it goes in its tombstone's transaction), so it leaves no notice.
 *
 * The notice is on behalf of whoever created the poll (`NULL` if their account was deleted, as
 * in any message), replies to it and keeps its result in `poll_end`. Nothing else of a person's
 * message: no mentions, and the caller doesn't count unreads nor notify (`announceEnded`).
 */
async function endAndRecord(which: SQL, endedAt: SQL): Promise<EndedPoll[]> {
  const p = schema.polls;
  const m = schema.messages;
  return db.transaction(async (tx) => {
    const closed = await tx
      .update(p)
      .set({ endedAt, version: sql`${p.version} + 1` })
      .where(and(which, isNull(p.endedAt)))
      .returning();
    if (closed.length === 0) return [];

    const ids = closed.map((row) => row.messageId);
    const channelIds = [...new Set(closed.map((row) => row.channelId))];
    // The final count: with the rows locked by this UPDATE, no vote can slip in.
    const tallies = await count(tx, ids);
    // Who created each one (by the primary key of `messages`).
    const polls = await tx
      .select({ id: m.id, authorId: m.authorId })
      .from(m)
      .where(inArray(m.id, ids))
      .limit(ids.length);
    // Before the notices move it: a thread's `last_message_id` from before.
    const channels = await tx
      .select()
      .from(schema.channels)
      .where(inArray(schema.channels.id, channelIds))
      .limit(channelIds.length);
    const authorOf = new Map(polls.map((poll) => [poll.id, poll.authorId]));

    const notices = await tx
      .insert(m)
      .values(
        closed.map((row) => {
          const tally = tallies.get(row.messageId);
          return {
            id: generate(),
            channelId: row.channelId,
            guildId: row.guildId,
            authorId: authorOf.get(row.messageId) ?? null,
            type: 'poll_result' as const,
            content: '',
            replyToId: row.messageId,
            pollEnd: pollEndSummary(row.messageId.toString(), {
              question: row.question,
              answers: answersOf(row),
              results: tally?.results ?? [],
              voters: tally?.voters ?? 0,
            }),
          };
        }),
      )
      .returning();
    const noticeOf = new Map(notices.map((notice) => [notice.replyToId, notice]));

    return closed.flatMap((row): EndedPoll[] => {
      const notice = noticeOf.get(row.messageId);
      if (!notice) return [];
      const tally = tallies.get(row.messageId);
      return [
        {
          end: {
            guildId: row.guildId.toString(),
            channelId: row.channelId.toString(),
            messageId: row.messageId.toString(),
            endedAt: (row.endedAt ?? row.expiresAt).toISOString(),
            results: tally?.results ?? [],
            voters: tally?.voters ?? 0,
            version: row.version,
          },
          notice,
          channel: channels.find((channel) => channel.id === row.channelId),
        },
      ];
    });
  });
}

/**
 * After the commit: each poll's closing and then its notice, to whoever sees the conversation
 * (in a thread, `visibleIn` = its channel, like any of its messages), and a thread the notice
 * brings back after 7 days, to its followers (docs/03, `revived`).
 *
 * The notice is a message like any other for the unreads (it moves `last_message_id`, and in a
 * thread its `message_count`, in the same `INSERT`), but it mentions and notifies nobody: no
 * `countUnread` (in a DM it would add to the counter, like a person's message), no
 * notifications, no stats, and nobody follows a thread for it. Nor is it marked read for its
 * author: it was written for them, not by them (docs/02, polls).
 */
async function announceEnded(ended: readonly EndedPoll[]): Promise<void> {
  if (ended.length === 0) return;
  // Freshly made: nothing in a notice depends on who looks at it (no reactions, no poll).
  const messages = await hydrate(
    ended.map((poll) => poll.notice),
    0n,
  );
  const messageOf = new Map(messages.map((message) => [message.id, message]));
  for (const poll of ended) {
    const thread = poll.channel?.type === 'thread' ? poll.channel : null;
    const parent = thread?.parentId == null ? null : { id: thread.parentId };
    const guildId = poll.notice.guildId;
    try {
      await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_POLL_END, poll.end);
      const notice = messageOf.get(poll.notice.id.toString());
      if (notice) {
        await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_CREATE, notice);
      }
    } catch (error) {
      // It's already in Postgres: whoever has it open sees it on reload.
      logger.warn({ err: error, messageId: poll.end.messageId }, 'poll closing not published');
    }
    if (thread !== null && wasInactive(thread.lastMessageId)) {
      announceRevival(thread).catch((error: unknown) => {
        logger.warn({ err: error, threadId: thread.id.toString() }, 'revival not announced');
      });
    }
  }
}

/**
 * Closes a poll early, with its notice. Only its creator (the route checks it with the
 * message). `false` if it was already closed: there's nothing to tell. An expired one the
 * sweep hasn't closed yet is closed with the time it expired.
 */
export async function endPoll(messageId: bigint, channelId: bigint): Promise<boolean> {
  const p = schema.polls;
  const ended = await endAndRecord(
    and(eq(p.messageId, messageId), eq(p.channelId, channelId)) ?? sql`false`,
    sql`least(now(), ${p.expiresAt})`,
  );
  if (ended.length > 0) {
    await announceEnded(ended);
    return true;
  }

  const [exists] = await db
    .select({ messageId: p.messageId })
    .from(p)
    .where(and(eq(p.messageId, messageId), eq(p.channelId, channelId)))
    .limit(1);
  if (!exists) throw new ApiError(ErrorCode.UNKNOWN_POLL, 404);
  return false;
}

/**
 * Who voted for an answer, by id and `limit` at a time (`after` is the previous page's
 * last one). By the PK `(message_id, answer_id, user_id)`.
 */
export async function pollVoters(input: {
  readonly messageId: bigint;
  readonly channelId: bigint;
  readonly answerId: number;
  readonly after: bigint | undefined;
  readonly limit: number;
}): Promise<PublicUser[]> {
  const [poll] = await db
    .select()
    .from(schema.polls)
    .where(
      and(eq(schema.polls.messageId, input.messageId), eq(schema.polls.channelId, input.channelId)),
    )
    .limit(1);
  if (!poll) throw new ApiError(ErrorCode.UNKNOWN_POLL, 404);
  if (!answersOf(poll).some((answer) => answer.id === input.answerId)) {
    throw new ApiError(ErrorCode.INVALID_PARAMS, 400, {
      answerId: 'That answer isn’t in this poll.',
    });
  }

  const v = schema.pollVotes;
  const rows = await db
    .select({ user: schema.users })
    .from(v)
    .innerJoin(schema.users, eq(schema.users.id, v.userId))
    .where(
      and(
        eq(v.messageId, input.messageId),
        eq(v.answerId, input.answerId),
        input.after === undefined ? undefined : gt(v.userId, input.after),
      ),
    )
    .orderBy(asc(v.userId))
    .limit(input.limit);
  return rows.map((row) => toPublicUser(row.user));
}

/** The sweep: every 5 s, in a single instance (the one that takes the lock). */
const EVERY_MS = 5_000;
const BATCH = 100;
const LOCK = 'polls:closing:lock';

/**
 * Closes the polls past their time (`ended_at = expires_at`), a hundred at a time through
 * `polls_open_idx`, with their notices, and publishes it all. Returns how many.
 */
export async function endExpiredPolls(): Promise<number> {
  const p = schema.polls;
  const candidates = db
    .select({ messageId: p.messageId })
    .from(p)
    .where(and(isNull(p.endedAt), lte(p.expiresAt, sql`now()`)))
    .orderBy(asc(p.expiresAt))
    .limit(BATCH);
  // `ended_at IS NULL` again outside (`endAndRecord` adds it): if a vote, a manual close or
  // another instance's sweep had the row locked, Postgres re-checks it on the new row.
  const ended = await endAndRecord(inArray(p.messageId, candidates), sql`${p.expiresAt}`);
  await announceEnded(ended);
  return ended.length;
}

export function schedulePollClosing(): () => void {
  let running = false;
  const pass = async (): Promise<void> => {
    if (running) return;
    const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 500, 'NX');
    if (taken !== 'OK') return;
    running = true;
    try {
      // If there was more than one batch, the next one without waiting.
      while ((await endExpiredPolls()) === BATCH) {
        /* keep going */
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to close the expired polls');
    });
  }, EVERY_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

export type { PollRow };
