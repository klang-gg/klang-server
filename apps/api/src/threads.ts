/**
 * Public threads (Klang 0.0.24, docs/02, threads).
 *
 * A thread is a channel (`channels.type = 'thread'`, `parent_id` = its channel): its messages
 * go through the one message pipeline (`POST /channels/:threadId/messages`…), with the
 * permissions of its channel (docs/04). What's here is only what's specific to them: opening one
 * (from a message, with the message's own id, or standalone, with a notice in the channel), the
 * lists, renaming, locking and deleting, and who follows each.
 *
 * Every event about a thread goes to the server with `visibleIn` = its channel: the gateway
 * filters it by that channel's `VIEW_CHANNEL` and knows nothing about threads (docs/03).
 */
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  resolveForMany,
  schema,
  sql,
  toThread,
} from '@klang/db';
import { GatewayEvent, type ThreadMembersPayload } from '@klang/protocol';
import {
  ACTIVE_THREADS_LIST_LIMIT,
  ErrorCode,
  INACTIVE_THREADS_PAGE_SIZE,
  MAX_ACTIVE_THREADS_PER_GUILD,
  MessageFlag,
  Permission,
  activeThreadCutoff,
  canRenameThread,
  generate,
  has,
  type Message,
  type MessageThread,
  type Thread,
  type ThreadList,
} from '@klang/shared';
import type { FastifyBaseLogger } from 'fastify';

import { disposeChannelAttachmentsInBackground } from './attachment-disposal.js';
import { automodFor, enforceAutomod } from './automod/check.js';
import { botsSeeingChannel } from './bot-audience.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { publishToGuild, publishToUser } from './gateway.js';
import { logger } from './logger.js';
import { messageForEvent, requireMessage } from './messages.js';
import {
  assertPermission,
  assertVerification,
  missingPermissionError,
  type ChannelAccess,
} from './permissions.js';
import { audit } from './servers.js';
import { reasonChange } from './services/audit-reason.js';
import { valkey } from './valkey.js';

type ChannelRow = typeof schema.channels.$inferSelect;

/** The thread's events go to whoever sees its channel (`visibleIn`, docs/03). */
function inChannel(parentId: bigint): { readonly visibleIn: string } {
  return { visibleIn: parentId.toString() };
}

/**
 * Where a thread can be opened: a server's text channel, or a voice one's chat (docs/02). Not in
 * a category, not inside another thread, not in a DM or a group.
 */
function assertThreadsAllowed(access: ChannelAccess): void {
  if (access.guildType !== 'server') throw new ApiError(ErrorCode.THREAD_NOT_ALLOWED, 400);
  if (access.channel.type !== 'text' && access.channel.type !== 'voice') {
    throw new ApiError(ErrorCode.THREAD_NOT_ALLOWED, 400);
  }
}

/**
 * The server's active threads (docs/02, threads: 1000 at most, as Discord). Counted through
 * its channels (the partial `channels_guild_id_idx`) and each one's threads by
 * `channels_threads_idx`, with the cutoff on `last_message_id`; stopped at the cap.
 */
async function assertRoomForThread(guildId: bigint): Promise<void> {
  const c = schema.channels;
  const parents = db
    .select({ id: c.id })
    .from(c)
    .where(and(eq(c.guildId, guildId), ne(c.type, 'thread')));
  const active = db
    .select({ id: c.id })
    .from(c)
    .where(
      and(
        eq(c.type, 'thread'),
        inArray(c.parentId, parents),
        gte(c.lastMessageId, activeThreadCutoff()),
      ),
    )
    .limit(MAX_ACTIVE_THREADS_PER_GUILD)
    .as('active');
  const [tally] = await db.select({ n: count() }).from(active);
  if ((tally?.n ?? 0) >= MAX_ACTIVE_THREADS_PER_GUILD) {
    throw new ApiError(ErrorCode.THREAD_LIMIT_REACHED, 400, { max: MAX_ACTIVE_THREADS_PER_GUILD });
  }
}

/**
 * What opening a thread asks of whoever opens it: `CREATE_THREADS` in the channel, the server's
 * verification level (it's writing, docs/04) and the AutoMod on its name (everyone in the
 * channel sees it).
 */
async function assertCanOpen(
  access: ChannelAccess,
  userId: bigint,
  name: string,
  log: FastifyBaseLogger,
): Promise<void> {
  assertThreadsAllowed(access);
  assertPermission(access, Permission.CREATE_THREADS);
  assertVerification(access);
  await enforceAutomod({
    automod: automodFor(access),
    access,
    authorId: userId,
    content: name,
    log,
  });
}

/** The new thread's row. Its last activity starts at its creation (docs/02, threads, as built). */
function newThreadRow(input: {
  readonly id: bigint;
  readonly parent: ChannelRow;
  readonly name: string;
  readonly ownerId: bigint;
}) {
  return {
    id: input.id,
    guildId: input.parent.guildId,
    type: 'thread' as const,
    name: input.name,
    parentId: input.parent.id,
    ownerId: input.ownerId,
    nsfw: input.parent.nsfw,
    messageCount: 0,
    // A message's thread has the message's id, which can be old; its activity is now.
    lastMessageId: generate(),
  };
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Whoever opens it follows it and has it read up to its creation. */
async function followAsCreator(tx: Transaction, thread: ChannelRow, userId: bigint): Promise<void> {
  await tx
    .insert(schema.threadMembers)
    .values({ threadId: thread.id, userId })
    .onConflictDoNothing();
  if (thread.lastMessageId !== null) {
    await tx
      .insert(schema.readStates)
      .values({ userId, channelId: thread.id, lastReadMessageId: thread.lastMessageId })
      .onConflictDoNothing();
  }
}

/** Announces a new thread: to whoever sees its channel, and to its creator's sessions as followed. */
async function announceCreated(thread: ChannelRow, userId: bigint): Promise<Thread> {
  const parentId = thread.parentId ?? 0n;
  await publishToGuild(
    thread.guildId,
    GatewayEvent.THREAD_CREATE,
    toThread(thread),
    inChannel(parentId),
  );
  await announceFollowing(thread, [userId], true);
  return toThread(thread, true);
}

/**
 * `POST /channels/:channelId/messages/:messageId/threads`: a thread from a message, with the
 * message's own id (as Discord); the message gets `HAS_THREAD`. No notice in the channel: the
 * message itself shows it.
 */
export async function createThreadFromMessage(input: {
  readonly access: ChannelAccess;
  readonly messageId: bigint;
  readonly name: string;
  readonly userId: bigint;
  readonly log: FastifyBaseLogger;
}): Promise<Thread> {
  const { access, messageId, userId } = input;
  await assertCanOpen(access, userId, input.name, input.log);

  // Only from a message someone wrote, alive, of this channel (404 otherwise, as everywhere).
  const message = await requireMessage(messageId, access.channel.id);
  if (message.type !== 'default' && message.type !== 'reply') {
    throw new ApiError(ErrorCode.THREAD_NOT_ALLOWED, 400);
  }
  if ((message.flags & MessageFlag.HAS_THREAD) !== 0) {
    throw new ApiError(ErrorCode.THREAD_ALREADY_EXISTS, 400, { threadId: messageId.toString() });
  }
  await assertRoomForThread(access.guildId);

  const row = newThreadRow({
    id: messageId,
    parent: access.channel,
    name: input.name,
    ownerId: userId,
  });
  const thread = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(schema.channels)
      .values(row)
      .onConflictDoNothing()
      .returning();
    // Someone opened it a moment before: the same answer as if it had been there already.
    if (!inserted) {
      throw new ApiError(ErrorCode.THREAD_ALREADY_EXISTS, 400, { threadId: messageId.toString() });
    }
    const m = schema.messages;
    const [marked] = await tx
      .update(m)
      .set({ flags: sql`${m.flags} | ${MessageFlag.HAS_THREAD}` })
      .where(
        and(
          eq(m.id, messageId),
          eq(m.channelId, access.channel.id),
          isNull(m.deletedAt),
          sql`(${m.flags} & ${MessageFlag.HAS_THREAD}) = 0`,
        ),
      )
      .returning({ id: m.id });
    // Deleted (or marked) in between: nothing is left behind.
    if (!marked) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
    await followAsCreator(tx, inserted, userId);
    return inserted;
  });

  return announceCreated(thread, userId);
}

/**
 * `POST /channels/:channelId/threads`: a standalone thread, with its notice in the channel
 * (“Ana opened a thread: Saturday tournament”, a `thread_created` message whose `reply_to_id`
 * is the thread), in the same transaction. Returns the thread and the notice.
 */
export async function createStandaloneThread(input: {
  readonly access: ChannelAccess;
  readonly name: string;
  readonly userId: bigint;
  readonly log: FastifyBaseLogger;
}): Promise<{ readonly thread: Thread; readonly notice: Message }> {
  const { access, userId } = input;
  await assertCanOpen(access, userId, input.name, input.log);
  await assertRoomForThread(access.guildId);

  const id = generate();
  const row = {
    ...newThreadRow({ id, parent: access.channel, name: input.name, ownerId: userId }),
    lastMessageId: id,
  };
  const noticeId = generate();
  const [thread, noticeRow] = await db.transaction(async (tx) => {
    const [inserted] = await tx.insert(schema.channels).values(row).returning();
    if (!inserted) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    await followAsCreator(tx, inserted, userId);
    // The notice carries the name it was opened with; the client paints the current one if it
    // has the thread.
    const [notice] = await tx
      .insert(schema.messages)
      .values({
        id: noticeId,
        channelId: access.channel.id,
        guildId: access.guildId,
        authorId: userId,
        type: 'thread_created',
        content: input.name,
        replyToId: id,
      })
      .returning();
    if (!notice) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    return [inserted, notice] as const;
  });

  const created = await announceCreated(thread, userId);
  const notice = await messageForEvent(noticeRow, userId);
  await publishToGuild(access.guildId, GatewayEvent.MESSAGE_CREATE, notice);
  return { thread: created, notice };
}

/**
 * `GET /channels/:channelId/threads`: the active ones (`active`, up to
 * `ACTIVE_THREADS_LIST_LIMIT`, the latest activity first) or the inactive ones by cursor
 * (`before`, a `lastMessageId`), each with whether the reader follows it. Both by
 * `channels_threads_idx (parent_id, last_message_id DESC)`.
 */
export async function listThreads(input: {
  readonly parentId: bigint;
  readonly viewerId: bigint;
  readonly active: boolean;
  readonly before?: bigint | undefined;
  readonly limit?: number | undefined;
}): Promise<ThreadList> {
  const c = schema.channels;
  const cutoff = activeThreadCutoff();
  let rows: ChannelRow[];
  let hasMore = false;
  if (input.active) {
    rows = await db
      .select()
      .from(c)
      .where(
        and(eq(c.type, 'thread'), eq(c.parentId, input.parentId), gte(c.lastMessageId, cutoff)),
      )
      .orderBy(desc(c.lastMessageId))
      .limit(ACTIVE_THREADS_LIST_LIMIT);
  } else {
    const limit = input.limit ?? INACTIVE_THREADS_PAGE_SIZE;
    const below = input.before !== undefined && input.before < cutoff ? input.before : cutoff;
    const page = await db
      .select()
      .from(c)
      .where(and(eq(c.type, 'thread'), eq(c.parentId, input.parentId), lt(c.lastMessageId, below)))
      .orderBy(desc(c.lastMessageId))
      .limit(limit + 1);
    hasMore = page.length > limit;
    rows = page.slice(0, limit);
  }
  const following = await followedAmong(
    input.viewerId,
    rows.map((row) => row.id),
  );
  return {
    threads: rows.map((row) => toThread(row, following.has(row.id))),
    hasMore,
  };
}

/** Which of these threads someone follows: by `thread_members_user_id_idx (user_id, thread_id)`. */
async function followedAmong(userId: bigint, threadIds: readonly bigint[]): Promise<Set<bigint>> {
  if (threadIds.length === 0) return new Set();
  const rows = await db
    .select({ threadId: schema.threadMembers.threadId })
    .from(schema.threadMembers)
    .where(
      and(
        eq(schema.threadMembers.userId, userId),
        inArray(schema.threadMembers.threadId, [...threadIds]),
      ),
    )
    .limit(threadIds.length);
  return new Set(rows.map((row) => row.threadId));
}

/** The thread of an access that must be one (`PATCH`/`DELETE /channels/:threadId`). */
function threadOf(access: ChannelAccess): { thread: ChannelRow; parent: ChannelRow } {
  if (access.channel.type !== 'thread' || access.parent === null) {
    throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  }
  return { thread: access.channel, parent: access.parent };
}

/**
 * `PATCH /channels/:threadId`: renaming (its owner while they can write in it, or
 * `MANAGE_THREADS`) and locking (`MANAGE_THREADS`). Written in the server's log
 * (`thread_update`); locking changes who writes, so it drops the access caches.
 */
export async function updateThread(input: {
  readonly access: ChannelAccess;
  readonly userId: bigint;
  readonly name?: string | undefined;
  readonly locked?: boolean | undefined;
  readonly log: FastifyBaseLogger;
  /** A bot's `X-Audit-Log-Reason` (0.0.26), into the audit row. */
  readonly reason?: string | null | undefined;
}): Promise<Thread> {
  const { access, userId } = input;
  const { thread } = threadOf(access);
  if (input.name !== undefined) {
    if (
      !canRenameThread(
        access.permissions,
        { ownerId: thread.ownerId?.toString() ?? null },
        userId.toString(),
      )
    ) {
      throw missingPermissionError(access.member);
    }
    await enforceAutomod({
      automod: automodFor(access),
      access,
      authorId: userId,
      content: input.name,
      log: input.log,
    });
  }
  if (input.locked !== undefined && !has(access.permissions, Permission.MANAGE_THREADS)) {
    throw missingPermissionError(access.member);
  }

  const [updated] = await db
    .update(schema.channels)
    .set({
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.locked === undefined ? {} : { locked: input.locked }),
    })
    .where(and(eq(schema.channels.id, thread.id), eq(schema.channels.type, 'thread')))
    .returning();
  if (!updated) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);

  const changes: Record<string, { before: unknown; after: unknown }> = {};
  if (input.name !== undefined && input.name !== thread.name) {
    changes['name'] = { before: thread.name, after: input.name };
  }
  if (input.locked !== undefined && input.locked !== thread.locked) {
    changes['locked'] = { before: thread.locked, after: input.locked };
  }
  if (Object.keys(changes).length > 0) {
    // Its name, then and before (the log names the thread even if only `locked` changed).
    changes['threadName'] = { before: thread.name, after: updated.name };
    Object.assign(changes, reasonChange(input.reason));
    await audit({
      guildId: access.guildId,
      actorId: userId,
      action: 'thread_update',
      targetId: thread.id,
      changes,
    });
  }
  await publishToGuild(access.guildId, GatewayEvent.THREAD_UPDATE, toThread(updated), {
    ...inChannel(updated.parentId ?? 0n),
    // Locking or unlocking changes who can write in it: the stored accesses go.
    changesAccess: changes['locked'] !== undefined,
  });
  return toThread(updated);
}

/**
 * `DELETE /channels/:threadId`, with `MANAGE_THREADS`: the thread goes, and with it who follows
 * it and their read states (in cascade). Its messages are left without a channel, like a
 * deleted channel's (nobody can read them; their attachments go in the background, docs/09). The
 * message it was born from stays and loses `HAS_THREAD`.
 */
export async function deleteThread(
  access: ChannelAccess,
  userId: bigint,
  options: { readonly reason?: string | null | undefined } = {},
): Promise<void> {
  const { thread, parent } = threadOf(access);
  if (!has(access.permissions, Permission.MANAGE_THREADS))
    throw missingPermissionError(access.member);

  await db.transaction(async (tx) => {
    await tx
      .delete(schema.channels)
      .where(and(eq(schema.channels.id, thread.id), eq(schema.channels.type, 'thread')));
    const m = schema.messages;
    await tx
      .update(m)
      .set({ flags: sql`${m.flags} & ~(${MessageFlag.HAS_THREAD}::int)` })
      .where(
        and(
          eq(m.id, thread.id),
          eq(m.channelId, parent.id),
          sql`(${m.flags} & ${MessageFlag.HAS_THREAD}) <> 0`,
        ),
      );
  });
  disposeChannelAttachmentsInBackground([thread.id]);
  await audit({
    guildId: access.guildId,
    actorId: userId,
    action: 'thread_delete',
    targetId: thread.id,
    changes: {
      threadName: { before: thread.name, after: thread.name },
      ...reasonChange(options.reason),
    },
  });
  await publishToGuild(
    access.guildId,
    GatewayEvent.THREAD_DELETE,
    {
      id: thread.id.toString(),
      guildId: access.guildId.toString(),
      parentId: parent.id.toString(),
    },
    // Its stored accesses go too: nothing can be written in it any more.
    { ...inChannel(parent.id), changesAccess: true },
  );
}

/** Most of who follows a thread a bot is told about: Discord's `member_count` stops at 50. */
const THREAD_MEMBER_COUNT_CAP = 50;

/**
 * Who started (`added`, with when) or stopped following a thread, to the bots of the server that
 * see its channel (0.0.28, U6; docs/03, the bot gateway): Discord's `THREAD_MEMBERS_UPDATE`. A
 * server without bots asks only which bots it has. A failure is logged: the bot reads who follows
 * it with `GET /channels/{id}/thread-members`.
 */
async function announceThreadMembers(
  thread: ChannelRow,
  change: {
    readonly added: readonly { readonly userId: bigint; readonly createdAt: Date }[];
    readonly removedIds: readonly bigint[];
  },
): Promise<void> {
  if (thread.parentId === null) return;
  try {
    const bots = await botsSeeingChannel(thread.guildId, thread.parentId);
    if (bots.length === 0) return;
    // How many follow it, up to the cap: by the primary key of `thread_members`.
    const [counted] = await db
      .select({ n: count() })
      .from(
        db
          .select({ userId: schema.threadMembers.userId })
          .from(schema.threadMembers)
          .where(eq(schema.threadMembers.threadId, thread.id))
          .limit(THREAD_MEMBER_COUNT_CAP)
          .as('followers'),
      );
    const payload: ThreadMembersPayload = {
      guildId: thread.guildId.toString(),
      threadId: thread.id.toString(),
      parentId: thread.parentId.toString(),
      memberCount: counted?.n ?? 0,
      added: change.added.map((row) => ({
        userId: row.userId.toString(),
        joinedAt: row.createdAt.toISOString(),
      })),
      removedIds: change.removedIds.map((id) => id.toString()),
    };
    for (const botId of bots) {
      await publishToUser(botId, GatewayEvent.THREAD_MEMBERS_UPDATE, payload);
    }
  } catch (error) {
    logger.warn({ err: error, threadId: thread.id.toString() }, 'thread members not announced');
  }
}

/** Tells these people's sessions that they now follow (or no longer follow) a thread. */
async function announceFollowing(
  thread: ChannelRow,
  userIds: readonly bigint[],
  following: boolean,
): Promise<void> {
  const payload = {
    threadId: thread.id.toString(),
    guildId: thread.guildId.toString(),
    parentId: thread.parentId?.toString() ?? '0',
    following,
    ...(following ? { thread: toThread(thread, true) } : {}),
  };
  for (const userId of userIds) {
    await publishToUser(userId, GatewayEvent.THREAD_MEMBER_UPDATE, payload);
  }
}

/** `PUT /channels/:threadId/members/@me` (follow) and `DELETE` (unfollow). */
export async function setFollowing(
  access: ChannelAccess,
  userId: bigint,
  following: boolean,
): Promise<void> {
  const { thread } = threadOf(access);
  const changed = following
    ? await db
        .insert(schema.threadMembers)
        .values({ threadId: thread.id, userId })
        .onConflictDoNothing()
        .returning({
          userId: schema.threadMembers.userId,
          createdAt: schema.threadMembers.createdAt,
        })
    : await db
        .delete(schema.threadMembers)
        .where(
          and(
            eq(schema.threadMembers.threadId, thread.id),
            eq(schema.threadMembers.userId, userId),
          ),
        )
        .returning({
          userId: schema.threadMembers.userId,
          createdAt: schema.threadMembers.createdAt,
        });
  if (changed.length === 0) return;
  await announceFollowing(thread, [userId], following);
  await announceThreadMembers(
    thread,
    following ? { added: changed, removedIds: [] } : { added: [], removedIds: [userId] },
  );
}

/**
 * Who follows a thread on their own (docs/02, threads): whoever writes in it and whoever is
 * mentioned in it (by name: not `@everyone` nor a role). After the message, in the background.
 * Whoever is mentioned only if they see it: the notice to their sessions carries the thread.
 */
export async function followOnMessage(input: {
  readonly thread: ChannelRow;
  readonly authorId: bigint | null;
  readonly mentionedIds: readonly bigint[];
}): Promise<void> {
  const { thread } = input;
  const mentioned = input.mentionedIds.filter((id) => id !== input.authorId);
  let visibleMentioned: bigint[] = [];
  if (mentioned.length > 0 && thread.parentId !== null) {
    const permissions = await resolveForMany(db, {
      guildId: thread.guildId,
      channelId: thread.parentId,
      userIds: mentioned,
    });
    visibleMentioned = mentioned.filter((id) =>
      has(permissions.get(id.toString()) ?? 0n, Permission.VIEW_CHANNEL),
    );
  }
  const userIds = [
    ...new Set([...(input.authorId === null ? [] : [input.authorId]), ...visibleMentioned]),
  ];
  if (userIds.length === 0) return;
  const added = await db
    .insert(schema.threadMembers)
    .values(userIds.map((userId) => ({ threadId: thread.id, userId })))
    .onConflictDoNothing()
    .returning({ userId: schema.threadMembers.userId, createdAt: schema.threadMembers.createdAt });
  if (added.length === 0) return;
  // As it is now (its count and its last activity moved with the message).
  const [current] = await db
    .select()
    .from(schema.channels)
    .where(eq(schema.channels.id, thread.id))
    .limit(1);
  if (current) {
    await announceFollowing(
      current,
      added.map((row) => row.userId),
      true,
    );
    await announceThreadMembers(current, { added, removedIds: [] });
  }
}

/** The most followers a revived thread is announced to (docs/03, `revived`). */
const REVIVAL_FOLLOWERS_LIMIT = 1000;

/** Whether a thread was out of the active window before a message (its activity, then). */
export function wasInactive(lastMessageIdBefore: bigint | null): boolean {
  return lastMessageIdBefore !== null && lastMessageIdBefore < activeThreadCutoff();
}

/**
 * A message has brought a thread back after 7 days without any (docs/03, `THREAD_MEMBER_UPDATE`
 * with `revived`): its followers who see its channel get it again, as it is now, through their
 * own channel, so the list under its channel shows it with its unread without anyone asking.
 * After the message, in the background. Bounded: `REVIVAL_FOLLOWERS_LIMIT` followers by the
 * primary key of `thread_members`, their permissions resolved at once on the channel.
 */
export async function announceRevival(thread: ChannelRow): Promise<void> {
  if (thread.parentId === null) return;
  const parentId = thread.parentId;
  // Once: the thread's row in the access cache (up to a minute old) may still say it was
  // inactive for the next messages of that minute.
  const first = await valkey.set(`thread:revived:${thread.id.toString()}`, '1', 'EX', 60, 'NX');
  if (first === null) return;
  const [followers, [current]] = await Promise.all([
    db
      .select({ userId: schema.threadMembers.userId })
      .from(schema.threadMembers)
      .where(eq(schema.threadMembers.threadId, thread.id))
      .limit(REVIVAL_FOLLOWERS_LIMIT),
    db.select().from(schema.channels).where(eq(schema.channels.id, thread.id)).limit(1),
  ]);
  if (current?.type !== 'thread' || followers.length === 0) return;
  const userIds = followers.map((row) => row.userId);
  const permissions = await resolveForMany(db, {
    guildId: thread.guildId,
    channelId: parentId,
    userIds,
  });
  const payload = {
    threadId: current.id.toString(),
    guildId: current.guildId.toString(),
    parentId: parentId.toString(),
    following: true,
    revived: true,
    thread: toThread(current, true),
  };
  await Promise.all(
    userIds
      .filter((userId) => has(permissions.get(userId.toString()) ?? 0n, Permission.VIEW_CHANNEL))
      .map((userId) => publishToUser(userId, GatewayEvent.THREAD_MEMBER_UPDATE, payload)),
  );
}

/**
 * The “N replies” of the messages with `HAS_THREAD` in a page (docs/02, threads): one query by
 * the primary key of `channels` for the whole page, like the polls.
 */
export async function threadSummariesOf(
  messageIds: readonly bigint[],
): Promise<ReadonlyMap<bigint, MessageThread>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.channels.id,
      name: schema.channels.name,
      messageCount: schema.channels.messageCount,
      lastMessageId: schema.channels.lastMessageId,
      locked: schema.channels.locked,
    })
    .from(schema.channels)
    .where(and(inArray(schema.channels.id, [...messageIds]), eq(schema.channels.type, 'thread')))
    .limit(messageIds.length);
  return new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.id.toString(),
        name: row.name,
        messageCount: row.messageCount ?? 0,
        lastMessageId: row.lastMessageId?.toString() ?? null,
        locked: row.locked,
      },
    ]),
  );
}

/** Threads by id, for what points at them (search results): by the primary key. */
export async function threadsById(ids: readonly bigint[]): Promise<Thread[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select()
    .from(schema.channels)
    .where(and(inArray(schema.channels.id, [...ids]), eq(schema.channels.type, 'thread')))
    .limit(ids.length);
  return rows.map((row) => toThread(row));
}

/** More threads than a server's search can take at once (docs/02, search): the newest. */
const SEARCH_THREADS_LIMIT = 2000;

/**
 * The threads of these channels, for the search (docs/02, threads: “the search finds what's
 * written in the threads”): the most recently active first, by `channels_threads_idx`.
 */
export async function threadIdsIn(channelIds: readonly bigint[]): Promise<bigint[]> {
  if (channelIds.length === 0) return [];
  const rows = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(
      and(eq(schema.channels.type, 'thread'), inArray(schema.channels.parentId, [...channelIds])),
    )
    .orderBy(desc(schema.channels.lastMessageId))
    .limit(SEARCH_THREADS_LIMIT);
  return rows.map((row) => row.id);
}

/**
 * Writing in a thread (docs/04): in a locked one, without `MANAGE_THREADS`, the error says it's
 * locked (`THREAD_LOCKED`) and not a bare "missing permissions". Then, as in any channel,
 * `SEND_MESSAGES` (which in a thread already means writing in it, `threadPermissions`).
 */
export function assertCanWrite(access: ChannelAccess): ChannelAccess {
  if (
    access.channel.type === 'thread' &&
    access.channel.locked &&
    has(access.permissions, Permission.VIEW_CHANNEL) &&
    !has(access.permissions, Permission.MANAGE_THREADS)
  ) {
    throw new ApiError(ErrorCode.THREAD_LOCKED, 403);
  }
  return assertPermission(access, Permission.SEND_MESSAGES);
}
