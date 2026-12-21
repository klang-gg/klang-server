/**
 * Envelope of every gateway frame, in both directions:
 *
 *   { op: number, d?: unknown, s?: number, t?: string }
 *
 * `s` and `t` only appear in the server's DISPATCH frames. Whatever comes from the client
 * is always validated: its payload is never trusted (docs/03, rule 5).
 */
import { ACTIVITY_NAME_MAX_LENGTH, MIN_WEB_VERSION, snowflakeSchema } from '@klang/shared';
import { z } from 'zod';

import { type GatewayEvent } from './events.js';
import { Opcode } from './opcodes.js';

export const GATEWAY_VERSION = 1;
export const GATEWAY_ENCODINGS = ['json'] as const;
export type GatewayEncoding = (typeof GATEWAY_ENCODINGS)[number];

/** Milliseconds between heartbeats. The client applies jitter to the first one. */
export const HEARTBEAT_INTERVAL = 41_250;

/** Events kept per session so it can be resumed. */
export const RESUME_BUFFER_SIZE = 200;

/** Seconds the buffer of a disconnected session survives. */
export const RESUME_BUFFER_TTL_SECONDS = 180;

/**
 * What a connection may send (docs/03, limits). Going over `frames` or `presence` closes
 * with 4008 (`RATE_LIMITED`), and the client reconnects with a long backoff.
 *
 * - `frames`: everything that arrives through the socket, heartbeats included. A normal
 *   client sends a heartbeat every 41 s and little else.
 * - `presence`: op 3. Each status change is fanned out to all of the person's servers,
 *   so its cap is much tighter.
 *
 * And per **person** (all their connections on an instance together, 0.0.22), without
 * closing anything, because a quick hand can reach them:
 *
 * - `voice`: op 4. Each one is a voice state fanned out to the whole server (and, leaving,
 *   a call to LiveKit). Over it, the op is refused: that session gets its real state back.
 * - `memberSearch`: op 13 **with** `query`, which looks through the names of every member.
 *   Over it, it isn't answered (the client gives up after a second, as without network).
 * - `memberPages`: op 13 **without** `query`, the member list's pages. They go by primary key,
 *   so the bucket is looser, but each one is still a query: before, they only counted in
 *   `frames`, and 120 a minute per connection times ten sessions kept the instance's two
 *   member slots busy (the second 0.0.22 review). Over it, the same: not answered.
 */
export const GATEWAY_RATE_LIMITS = {
  frames: { capacity: 120, windowSeconds: 60 },
  presence: { capacity: 5, windowSeconds: 20 },
  voice: { capacity: 10, windowSeconds: 10 },
  memberSearch: { capacity: 10, windowSeconds: 10 },
  memberPages: { capacity: 30, windowSeconds: 10 },
} as const;

/** A connection that hasn't sent IDENTIFY or RESUME by then is closed with 4013 (0.0.22). */
export const IDENTIFY_TIMEOUT_MS = 15_000;

/**
 * Sessions one person can have open at once, across all instances (0.0.22). One more
 * closes the oldest with 4014 (`TOO_MANY_SESSIONS`).
 */
export const MAX_SESSIONS_PER_USER = 10;

export const helloPayloadSchema = z.object({
  heartbeatInterval: z.number().int().positive(),
  sessionId: z.string(),
  /**
   * The oldest web this gateway serves (`MIN_WEB_VERSION`, packages/shared/src/web-version.ts):
   * an older one reloads itself at a safe moment (docs/03, HELLO). Optional: a gateway before
   * 0.0.21 doesn't send it, and the web reads nothing from its absence.
   */
  minWebVersion: z.string().optional(),
});

export const identifyPayloadSchema = z.object({
  /** Single-use ticket issued by the API. */
  token: z.string().min(1).max(256),
  properties: z
    .object({
      os: z.string().max(64).optional(),
      browser: z.string().max(64).optional(),
      device: z.string().max(64).optional(),
    })
    .optional(),
});

export const resumePayloadSchema = z.object({
  token: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(128),
  /** Last `s` the client managed to process. */
  seq: z.number().int().min(0),
});

/**
 * The game the person has open, as the desktop app sends it. The server doesn't just
 * believe it: it trims the name, clamps `startedAt` to what's possible and decides whether
 * it's fanned out (privacy, invisible; docs/03).
 */
export const clientActivitySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(ACTIVITY_NAME_MAX_LENGTH)
    .regex(/^[^\p{Cc}]+$/u),
  /** The catalogue game, or null if it's one added by hand. */
  gameId: snowflakeSchema.nullable(),
  /** When it saw it open, in Unix milliseconds. */
  startedAt: z.number().int().min(0),
  // No cover: the gateway looks it up by `gameId` (docs/03, games). If it's sent, it's ignored.
});

/**
 * Op 3: your chosen status, your game or both. Whatever isn't sent doesn't change: the
 * status is chosen by the person on their card and the game is seen by the desktop app,
 * each at its own pace. `activity: null` means "not playing anything any more".
 */
export const clientPresenceUpdateSchema = z
  .object({
    status: z.enum(['online', 'idle', 'dnd', 'invisible']).optional(),
    activity: clientActivitySchema.nullable().optional(),
  })
  .refine((d) => d.status !== undefined || d.activity !== undefined, {
    message: 'An op 3 without a status or a game changes nothing.',
  });

/** Cap of members per `REQUEST_MEMBERS` page, and of ids per request by `userIds`. */
export const MEMBERS_CHUNK_LIMIT = 100;

/**
 * Cap of members in the answer to `online: true` (Klang 0.0.32). Servers with more people
 * online at once don't exist yet; past it, the rest arrive as their presence changes
 * (`userIds`) or with the pages (docs/03, `REQUEST_MEMBERS`).
 */
export const ONLINE_MEMBERS_LIMIT = 1000;

/**
 * Request the members of a server. Four kinds, one per request:
 *
 * - **A page** (nothing else): it walks everyone in id order; `after` is the last one of the
 *   previous page.
 * - **A search** (`query`): by the start of the name or the username, which is what mention
 *   autocomplete needs.
 * - **Who is online** (`online: true`, Klang 0.0.32): the server's members whom its path
 *   shows online, idle or busy, up to `ONLINE_MEMBERS_LIMIT`. It's what the "Online" group of
 *   the list needs at once, wherever their ids fall in the pages.
 * - **Some people** (`userIds`, Klang 0.0.32): those of them who are members, for whoever
 *   came online and isn't loaded yet.
 *
 * `online` and `userIds` go alone (with `guildId` and `nonce`): mixing them with each other
 * or with `after`, `limit` or `query` is an invalid payload. A gateway from before 0.0.32
 * strips both and answers the first page.
 *
 * `nonce` travels back in the `GUILD_MEMBERS_CHUNK`, so the client knows which request
 * each page answers.
 */
export const requestMembersPayloadSchema = z
  .object({
    guildId: snowflakeSchema,
    after: snowflakeSchema.optional(),
    limit: z.number().int().min(1).max(MEMBERS_CHUNK_LIMIT).optional(),
    query: z.string().trim().min(1).max(32).optional(),
    online: z.literal(true).optional(),
    userIds: z.array(snowflakeSchema).min(1).max(MEMBERS_CHUNK_LIMIT).optional(),
    nonce: z.string().max(64).optional(),
  })
  .refine(
    (request) =>
      (request.online === undefined && request.userIds === undefined) ||
      ((request.online === undefined || request.userIds === undefined) &&
        request.after === undefined &&
        request.limit === undefined &&
        request.query === undefined),
    { message: '`online` and `userIds` go alone: not together, nor with a page or a search.' },
  );

/**
 * Op 4: join a voice channel, switch from one to another, mute yourself or leave
 * (`channelId: null`). A person is in a single voice channel at a time.
 */
export const clientVoiceStateUpdateSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema.nullable(),
  selfMute: z.boolean(),
  selfDeaf: z.boolean(),
});

/** Frame coming from the client. The `d` is validated afterwards, depending on the opcode. */
export const clientFrameSchema = z.object({
  op: z.number().int(),
  d: z.unknown().optional(),
});

export type ClientFrame = z.infer<typeof clientFrameSchema>;
export type HelloPayload = z.infer<typeof helloPayloadSchema>;
export type IdentifyPayload = z.infer<typeof identifyPayloadSchema>;
export type ResumePayload = z.infer<typeof resumePayloadSchema>;
export type ClientPresenceUpdate = z.infer<typeof clientPresenceUpdateSchema>;
export type ClientActivity = z.infer<typeof clientActivitySchema>;
export type RequestMembersPayload = z.infer<typeof requestMembersPayloadSchema>;
export type ClientVoiceStateUpdate = z.infer<typeof clientVoiceStateUpdateSchema>;

export interface ServerFrame {
  readonly op: Opcode;
  readonly d?: unknown;
  readonly s?: number;
  readonly t?: GatewayEvent;
}

export function dispatch(event: GatewayEvent, data: unknown, seq: number): ServerFrame {
  return { op: Opcode.DISPATCH, t: event, s: seq, d: data };
}

export function hello(sessionId: string): ServerFrame {
  return {
    op: Opcode.HELLO,
    d: {
      heartbeatInterval: HEARTBEAT_INTERVAL,
      sessionId,
      minWebVersion: MIN_WEB_VERSION,
    } satisfies HelloPayload,
  };
}

export function heartbeatAck(): ServerFrame {
  return { op: Opcode.HEARTBEAT_ACK };
}

/** `d` says whether retrying the resume is worth it or a clean identify is needed. */
export function invalidSession(resumable: boolean): ServerFrame {
  return { op: Opcode.INVALID_SESSION, d: resumable };
}
