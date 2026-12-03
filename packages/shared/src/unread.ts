/**
 * "Mark unread" from a message (docs/02 `read_states`, docs/03 `MESSAGE_ACK`; Klang 0.0.20),
 * as in Discord: the read pointer goes back to just before that message, so the channel is
 * unread from there, and the mention counter is recomputed with the same rules as the API
 * when it counts what arrives (`countUnread`, `countMentions`) and the client when it adds it
 * live (`onMessage`, `mentionsMe`).
 *
 * Pure: the API reads the rows and calls this; the tests cover the rules here.
 */
import { z } from 'zod';

import type { Message } from './message.js';
import { mentionClaimsYou } from './mutes.js';
import { snowflakeSchema } from './user.js';

/**
 * How many messages are looked at, from the newest back to the marked one, to recompute the
 * counter. Marking unread is almost always something recent; going back further than this,
 * the channel is unread anyway and only the mentions older than these stop counting. It's
 * what keeps the query bounded (every list has its `LIMIT`).
 */
export const MARK_UNREAD_SCAN_LIMIT = 1000;

/**
 * The read pointer that leaves `messageId` as the first unread: the id right before it. It
 * needn't be a message: unreads are an integer comparison (`channels.last_message_id >
 * read_states.last_read_message_id`, docs/02), and the first unread is the first message
 * above it. No query to find the previous message.
 */
export function unreadPointerFor(messageId: string): string {
  return (BigInt(messageId) - 1n).toString();
}

/** What a message needs to say whether it counts for whoever marks unread. */
export interface UnreadCandidate {
  readonly type: Message['type'];
  /** `null`: its author deleted their account. It isn't yours, so it counts like anyone else's. */
  readonly authorId: string | null;
  readonly deleted: boolean;
  readonly mentionUserIds: readonly string[];
  readonly mentionRoleIds: readonly string[];
  readonly mentionsEveryone: boolean;
}

export interface UnreadViewer {
  readonly userId: string;
  /**
   * `private` in a DM or a group, where **every** message from someone else counts (docs/02,
   * `read_states`); `server`, where only what mentions you does.
   */
  readonly conversation: 'private' | 'server';
  /** Your roles in that server (without `@everyone`). */
  readonly roleIds: readonly string[];
  /**
   * The server or the channel muted right now (docs/02, muting): then `@everyone` doesn't
   * count, what's for you by name or by role does.
   */
  readonly muted: boolean;
}

/** Whether a message adds one to the counter of whoever marks it unread. */
export function countsAsUnreadMention(message: UnreadCandidate, viewer: UnreadViewer): boolean {
  if (message.deleted || message.authorId === viewer.userId) return false;
  // In private, people's messages; the system notices (a call, a pin) don't count, as when
  // they arrive (the client's `counts`, gateway.ts).
  if (viewer.conversation === 'private') {
    return message.type === 'default' || message.type === 'reply';
  }
  return mentionClaimsYou(
    {
      direct: message.mentionUserIds.includes(viewer.userId),
      byRole: message.mentionRoleIds.some((roleId) => viewer.roleIds.includes(roleId)),
      general: message.mentionsEveryone,
    },
    viewer.muted,
  );
}

/** The counter after marking unread: the messages from the marked one on that count. */
export function unreadMentionCount(
  messages: readonly UnreadCandidate[],
  viewer: UnreadViewer,
): number {
  let count = 0;
  for (const message of messages) if (countsAsUnreadMention(message, viewer)) count++;
  return count;
}

/**
 * The answer of `POST /channels/:channelId/messages/:messageId/unread`: the same as the
 * `MESSAGE_ACK` that goes to your sessions (`manual: true`), without the flag.
 */
export const markUnreadResultSchema = z.object({
  channelId: snowflakeSchema,
  /** The new read pointer: the id right before the marked message (`unreadPointerFor`). */
  messageId: snowflakeSchema,
  mentionCount: z.number().int().min(0),
});
export type MarkUnreadResult = z.infer<typeof markUnreadResultSchema>;
