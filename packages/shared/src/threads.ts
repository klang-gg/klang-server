/**
 * Public threads (Klang 0.0.24, docs/02, threads).
 *
 * A thread is a channel (`channels.type = 'thread'`) whose `parent_id` is the text (or voice)
 * channel it hangs from: its messages, unreads, reactions, pins and search go through the
 * one message pipeline. This is what's specific to them: their shape on the wire, the rules of
 * their name and when a thread counts as active. Pure: no database, no network.
 */
import { z } from 'zod';

import { fromTimestamp } from './snowflake.js';
import { snowflakeSchema } from './user.js';

/** A thread's name: 1 to 100 characters, as in Discord. */
export const THREAD_NAME_MAX_LENGTH = 100;

/** A thread without messages for this long leaves the active list (and the sidebar). */
export const THREAD_ACTIVE_DAYS = 7;
export const THREAD_ACTIVE_MS = THREAD_ACTIVE_DAYS * 24 * 60 * 60 * 1000;

/** Active threads a server can have at once, as in Discord. Inactive ones don't count. */
export const MAX_ACTIVE_THREADS_PER_GUILD = 1000;

/** A channel's active threads come in one list, at most this many (the newest activity first). */
export const ACTIVE_THREADS_LIST_LIMIT = 100;

/** Inactive threads, by cursor: a page. */
export const INACTIVE_THREADS_PAGE_SIZE = 25;

/** The followed active threads the `READY` brings per server. The rest come with the list. */
export const READY_THREADS_PER_GUILD = 100;

/**
 * A thread's name as stored: trimmed, line breaks and runs of spaces turned into one space,
 * and without control characters. What's left must be 1 to 100 characters.
 */
export function normalizeThreadName(name: string): string {
  return (
    name
      // Control characters (line breaks included) become spaces before collapsing them.
      // eslint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

export const threadNameSchema = z
  .string()
  .transform(normalizeThreadName)
  .pipe(z.string().min(1).max(THREAD_NAME_MAX_LENGTH));

/**
 * The snowflake of `THREAD_ACTIVE_DAYS` ago: a thread whose last activity
 * (`last_message_id`) is at or above it is active. Comparing two integers, like unreads.
 */
export function activeThreadCutoff(now: number = Date.now()): bigint {
  return fromTimestamp(now - THREAD_ACTIVE_MS);
}

/**
 * Whether a thread is active: its last activity (`lastMessageId`, which a new thread starts
 * with its creation's snowflake, docs/02, threads, as built) is less than 7 days old.
 */
export function isThreadActive(
  lastMessageId: string | bigint | null,
  now: number = Date.now(),
): boolean {
  if (lastMessageId === null) return false;
  return BigInt(lastMessageId) >= activeThreadCutoff(now);
}

/**
 * A thread as it travels: in the list of a channel's threads, in `THREAD_CREATE` and
 * `THREAD_UPDATE`, and in the `READY` (the followed ones).
 */
export const threadSchema = z.object({
  id: snowflakeSchema,
  guildId: snowflakeSchema,
  /** The channel it hangs from. */
  parentId: snowflakeSchema,
  name: z.string(),
  /** Who opened it (it can rename it), or null if that account was deleted. */
  ownerId: snowflakeSchema.nullable(),
  locked: z.boolean(),
  /** How many messages it has (deleted ones don't count). */
  messageCount: z.number().int().min(0),
  /**
   * Its last activity: the last message's id or, before any, its creation's snowflake. It's
   * what unreads and “active” are computed from.
   */
  lastMessageId: snowflakeSchema.nullable(),
  /**
   * Whether the reader follows it. In the list and in the `READY` (where it's always true);
   * the events, which go the same to everyone, don't carry it.
   */
  following: z.boolean().optional(),
});
export type Thread = z.infer<typeof threadSchema>;

/**
 * What a message with `HAS_THREAD` carries (its thread has the message's own id): enough for
 * the “N replies · X ago” under it.
 */
export const messageThreadSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  messageCount: z.number().int().min(0),
  lastMessageId: snowflakeSchema.nullable(),
  locked: z.boolean(),
});
export type MessageThread = z.infer<typeof messageThreadSchema>;

/** `POST /channels/:channelId/messages/:messageId/threads`. */
export const createThreadFromMessageSchema = z.object({ name: threadNameSchema });

/** `POST /channels/:channelId/threads`: a standalone thread (its notice goes to the channel). */
export const createThreadSchema = z.object({ name: threadNameSchema });

/** `PATCH /channels/:threadId` on a thread: its name (owner or `MANAGE_THREADS`) or `locked`. */
export const updateThreadSchema = z
  .object({ name: threadNameSchema.optional(), locked: z.boolean().optional() })
  .refine((body) => body.name !== undefined || body.locked !== undefined, {
    message: 'Nothing to change.',
  });

/**
 * `GET /channels/:channelId/threads`: `?active=true` the active ones (up to
 * `ACTIVE_THREADS_LIST_LIMIT`), or the inactive ones by cursor (`before`, the last one's
 * `lastMessageId`).
 */
export const listThreadsSchema = z.object({
  active: z.enum(['true', 'false']).optional(),
  before: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(INACTIVE_THREADS_PAGE_SIZE).optional(),
});

export interface ThreadList {
  readonly threads: readonly Thread[];
  /** Only for the inactive ones: whether there are more after this page. */
  readonly hasMore: boolean;
}

/** `THREAD_DELETE`: the thread and where it was. */
export const threadDeletePayloadSchema = z.object({
  id: snowflakeSchema,
  guildId: snowflakeSchema,
  parentId: snowflakeSchema,
});
export type ThreadDeletePayload = z.infer<typeof threadDeletePayloadSchema>;

/** `THREAD_MEMBER_UPDATE`: you followed or unfollowed a thread (from any of your sessions). */
export const threadMemberUpdatePayloadSchema = z.object({
  threadId: snowflakeSchema,
  guildId: snowflakeSchema,
  parentId: snowflakeSchema,
  following: z.boolean(),
  /** When following: the thread as it is now, so the list under its channel can paint it. */
  thread: threadSchema.optional(),
  /**
   * You already followed it: it had gone 7 days without messages (out of the list under its
   * channel) and a message has just brought it back (docs/03, threads). It comes with the
   * thread as it is after that message, so its unread shows. Optional: an older API doesn't
   * send it, and a client that doesn't read it handles it as a follow.
   */
  revived: z.literal(true).optional(),
});
export type ThreadMemberUpdatePayload = z.infer<typeof threadMemberUpdatePayloadSchema>;
