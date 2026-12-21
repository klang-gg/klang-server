/**
 * The phone's notifications' queue (docs/01, the phone's notifications; docs/02, `push:queue`): a
 * Valkey stream with one job per message sent. The API leaves it **after** responding and after
 * adding the unread counters (send-message.ts), so sending doesn't wait for it nor do anything
 * more before its response; the consumer (consumer.ts) decides who to notify.
 *
 * The job carries what the message already had in memory (its text, its mentions, its author's
 * name), so the consumer doesn't read the message again. It's deleted once handled: the text
 * doesn't stay in Valkey.
 */
import { messagePlainText, messageTypeSchema, snowflakeSchema, type Message } from '@klang/shared';
import { z } from 'zod';

import { valkey } from '../valkey.js';

import { pushEnabled } from './config.js';

export const PUSH_STREAM = 'push:queue';
/** Enough for minutes of traffic if the consumer stops; older jobs are no longer news. */
const MAX_JOBS = 10_000;

export const pushJobSchema = z.object({
  messageId: snowflakeSchema,
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  /** In a thread, its channel (docs/02, threads); otherwise `null`. */
  parentId: snowflakeSchema.nullable(),
  /** `null` for a webhook's message. */
  authorId: snowflakeSchema.nullable(),
  /** The author's name as the message shows it (a webhook's, the one it published with). */
  authorName: z.string().nullable(),
  type: messageTypeSchema,
  /** The message's text as written (a v2 message's, its text displays). */
  text: z.string(),
  /** A text-less webhook message: its first rich embed's title. */
  embed: z.string().nullable(),
  files: z.number().int().min(0),
  mentionUserIds: z.array(snowflakeSchema),
  mentionRoleIds: z.array(snowflakeSchema),
  everyone: z.boolean(),
});
export type PushJob = z.infer<typeof pushJobSchema>;

/** The job of a message just sent. */
export function pushJobOf(message: Message, parentId: bigint | null): PushJob {
  const embed = (message.richEmbeds ?? [])
    .map((e) => e.title ?? e.description ?? null)
    .find((text): text is string => text !== null && text.trim() !== '');
  return {
    messageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    parentId: parentId?.toString() ?? null,
    authorId: message.author?.id ?? null,
    authorName: message.webhook?.name ?? message.author?.displayName ?? null,
    type: message.type,
    text: messagePlainText(message.content, message.components).slice(0, 2000),
    embed: embed === undefined ? null : (embed.trim().split('\n', 1)[0]?.slice(0, 200) ?? null),
    files: message.attachments.length,
    mentionUserIds: message.mentionUserIds,
    mentionRoleIds: message.mentionRoleIds,
    everyone: message.mentionsEveryone,
  };
}

/**
 * Leaves a message's job in the queue. Nothing if this API has no push configured (nobody would
 * read it). One Valkey round trip, off the critical path (send-message.ts calls it after
 * responding).
 */
export async function queueMessagePush(message: Message, parentId: bigint | null): Promise<void> {
  if (!pushEnabled()) return;
  // Calls notify by themselves and a poll's end notice doesn't notify (as on the web).
  if (message.type === 'call_started' || message.type === 'poll_result') return;
  await valkey.xadd(
    PUSH_STREAM,
    'MAXLEN',
    '~',
    String(MAX_JOBS),
    '*',
    'job',
    JSON.stringify(pushJobOf(message, parentId)),
  );
}
