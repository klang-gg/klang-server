/**
 * Calls in DMs and groups (docs/05).
 *
 * A call is being in voice in the conversation's channel: it reuses everything from voice
 * (states, token, LiveKit). What it adds is **who it's ringing** and the message it leaves
 * in the conversation.
 *
 * The live call is in Valkey (it's ephemeral, like voice). Only the \`call_started\`
 * message stays in Postgres, which records when it ended and who joined once it's over.
 */
import { z } from 'zod';

import { snowflakeSchema } from './user.js';

/** How long a call rings before it's considered missed for that person. */
export const RING_MS = 45_000;

export const callSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  /** The \`call_started\` message that tells it in the conversation. */
  messageId: snowflakeSchema,
  startedBy: snowflakeSchema,
  startedAt: z.string(),
  /** Who it's ringing, and until when (ISO). After that moment it no longer rings. */
  ringing: z.array(z.object({ userId: snowflakeSchema, until: z.string() })),
});

export type Call = z.infer<typeof callSchema>;

/** Where each call lives in Valkey. */
export const CALL_KEYS = {
  /** The call (JSON of \`Call\`), per channel. */
  call: (channelId: string): string => `call:${channelId}`,
  /** Set of who managed to join: what the message tells when it ends. */
  participants: (channelId: string): string => `call:${channelId}:participants`,
};

/** Who it's ringing right now (expired entries no longer count). */
export function ringingUserIds(call: Pick<Call, 'ringing'>, now = Date.now()): string[] {
  return call.ringing.filter((r) => Date.parse(r.until) > now).map((r) => r.userId);
}

/** Stops ringing someone: they joined or declined. */
export function stopRinging<T extends Pick<Call, 'ringing'>>(call: T, userId: string): T {
  return { ...call, ringing: call.ringing.filter((r) => r.userId !== userId) };
}

/** Rings (again) these people, 45 seconds from now. */
export function ring<T extends Pick<Call, 'ringing'>>(
  call: T,
  userIds: readonly string[],
  now = Date.now(),
): T {
  const until = new Date(now + RING_MS).toISOString();
  const others = call.ringing.filter((r) => !userIds.includes(r.userId));
  return { ...call, ringing: [...others, ...userIds.map((userId) => ({ userId, until }))] };
}

/** What the \`call_started\` message knows about its call. */
export const messageCallSchema = z.object({
  /** When it ended, or null if it's ongoing. */
  endedAt: z.string().nullable(),
  /** Who managed to join, whoever started it included. */
  participantIds: z.array(snowflakeSchema),
});

export type MessageCall = z.infer<typeof messageCallSchema>;

export type CallSummary =
  | { readonly kind: 'ongoing' }
  | { readonly kind: 'missed' }
  | { readonly kind: 'ended'; readonly durationMs: number };

/**
 * How a call is told in the conversation: ongoing, missed (nobody other than the caller
 * managed to join) or ended, with how long it lasted.
 */
export function callSummary(
  call: MessageCall,
  authorId: string | null,
  startedAt: string,
): CallSummary {
  if (call.endedAt === null) return { kind: 'ongoing' };
  const others = call.participantIds.filter((id) => id !== authorId);
  if (others.length === 0) return { kind: 'missed' };
  return {
    kind: 'ended',
    durationMs: Math.max(0, Date.parse(call.endedAt) - Date.parse(startedAt)),
  };
}
