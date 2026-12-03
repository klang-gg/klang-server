/**
 * The bot gateway's frames (docs/12, 4 and 12.3; docs/03, "El gateway de bots"): opcodes, close
 * codes, what comes in (`IDENTIFY`, `RESUME`, heartbeats, presence) with its Zod schemas, and
 * what goes out (`HELLO`, `READY`, dispatches). Pure: `apps/bot-gateway` does the sockets.
 */
import type { APIUser } from 'discord-api-types/v10';
import { z } from 'zod';

import { toApiUnavailableGuild } from './guilds.js';
import {
  intentsProblem,
  DEFAULT_LARGE_THRESHOLD,
  MAX_LARGE_THRESHOLD,
  MIN_LARGE_THRESHOLD,
} from './intents.js';
import { API_VERSION } from './version.js';

export const ApiGatewayOp = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  PRESENCE_UPDATE: 3,
  VOICE_STATE_UPDATE: 4,
  RESUME: 6,
  RECONNECT: 7,
  REQUEST_GUILD_MEMBERS: 8,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export const ApiCloseCode = {
  UNKNOWN_ERROR: 4000,
  UNKNOWN_OPCODE: 4001,
  DECODE_ERROR: 4002,
  NOT_AUTHENTICATED: 4003,
  AUTHENTICATION_FAILED: 4004,
  ALREADY_AUTHENTICATED: 4005,
  INVALID_SEQ: 4007,
  RATE_LIMITED: 4008,
  SESSION_TIMED_OUT: 4009,
  INVALID_SHARD: 4010,
  SHARDING_REQUIRED: 4011,
  INVALID_API_VERSION: 4012,
  INVALID_INTENTS: 4013,
  DISALLOWED_INTENTS: 4014,
} as const;

export type ApiCloseCode = (typeof ApiCloseCode)[keyof typeof ApiCloseCode];

/** The codes after which a library doesn't reconnect (docs/12, 4.4): the bot has to be fixed. */
const FINAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  ApiCloseCode.AUTHENTICATION_FAILED,
  ApiCloseCode.INVALID_SHARD,
  ApiCloseCode.SHARDING_REQUIRED,
  ApiCloseCode.INVALID_API_VERSION,
  ApiCloseCode.INVALID_INTENTS,
  ApiCloseCode.DISALLOWED_INTENTS,
]);

export function isReconnectableClose(code: number): boolean {
  return !FINAL_CLOSE_CODES.has(code);
}

/** Discord's interval (41.25 s): under Cloudflare's 100 s for a quiet WebSocket (docs/07). */
export const HEARTBEAT_INTERVAL_MS = 41_250;

/** A frame that goes out. `s` and `t` only in dispatches. */
export interface GatewayFrame<D = unknown> {
  op: number;
  d: D;
  s: number | null;
  t: string | null;
}

/** `HELLO` (op 10): the first frame, with the heartbeat interval. */
export function helloFrame(
  heartbeatInterval: number = HEARTBEAT_INTERVAL_MS,
): GatewayFrame<{ heartbeat_interval: number }> {
  return { op: ApiGatewayOp.HELLO, d: { heartbeat_interval: heartbeatInterval }, s: null, t: null };
}

/** `HEARTBEAT_ACK` (op 11). */
export function heartbeatAckFrame(): GatewayFrame<null> {
  return { op: ApiGatewayOp.HEARTBEAT_ACK, d: null, s: null, t: null };
}

/** The server asking for a heartbeat now (op 1). */
export function heartbeatRequestFrame(): GatewayFrame<null> {
  return { op: ApiGatewayOp.HEARTBEAT, d: null, s: null, t: null };
}

/** `RECONNECT` (op 7): reconnect and resume. */
export function reconnectFrame(): GatewayFrame<null> {
  return { op: ApiGatewayOp.RECONNECT, d: null, s: null, t: null };
}

/** `INVALID_SESSION` (op 9): `true` if the session can still be resumed. */
export function invalidSessionFrame(resumable: boolean): GatewayFrame<boolean> {
  return { op: ApiGatewayOp.INVALID_SESSION, d: resumable, s: null, t: null };
}

/** A dispatch (op 0) with its sequence number and its event name. */
export function dispatchFrame<D>(event: string, sequence: number, data: D): GatewayFrame<D> {
  return { op: ApiGatewayOp.DISPATCH, d: data, s: sequence, t: event };
}

// --- What comes in ------------------------------------------------------------------------

/**
 * Any frame from a bot: an opcode and its data. Anything else is a decode error (`4002`); the
 * data is checked by each opcode's schema.
 */
export const incomingFrameSchema = z.object({
  op: z.number().int(),
  d: z.unknown(),
  s: z.number().int().nullish(),
  t: z.string().nullish(),
});
export type IncomingFrame = z.infer<typeof incomingFrameSchema>;

/** Op 1: the last sequence number the bot saw, or `null`. */
export const heartbeatDataSchema = z.number().int().min(0).nullable();

/** The presence a bot sets (op 3, and `presence` in `IDENTIFY`). In 0.0.25 only `status` is kept. */
export const presenceDataSchema = z.object({
  since: z.number().nullish(),
  activities: z.array(z.unknown()).max(10).default([]),
  status: z.enum(['online', 'dnd', 'idle', 'invisible', 'offline']),
  afk: z.boolean().default(false),
});
export type PresenceData = z.infer<typeof presenceDataSchema>;

/** Op 2. The token is checked apart (its shape and CRC, then its hash: docs/12, 12.5). */
export const identifyDataSchema = z.object({
  token: z.string().min(1).max(200),
  properties: z.object({
    os: z.string().max(100).default(''),
    browser: z.string().max(100).default(''),
    device: z.string().max(100).default(''),
  }),
  compress: z.boolean().optional(),
  large_threshold: z
    .number()
    .int()
    .min(MIN_LARGE_THRESHOLD)
    .max(MAX_LARGE_THRESHOLD)
    .default(DEFAULT_LARGE_THRESHOLD),
  shard: z.tuple([z.number().int().min(0), z.number().int().min(1)]).optional(),
  presence: presenceDataSchema.optional(),
  intents: z.number().int(),
});
export type IdentifyData = z.infer<typeof identifyDataSchema>;

/** Op 6. */
export const resumeDataSchema = z.object({
  token: z.string().min(1).max(200),
  session_id: z.string().min(1).max(128),
  seq: z.number().int().min(0),
});
export type ResumeData = z.infer<typeof resumeDataSchema>;

/**
 * A `RESUME` of a session the library never had: an object with its token and `session_id`
 * null or missing. discord.py sends one after its `IDENTIFY` was closed (for example with
 * `4008`, an `IDENTIFY` within 5 s of the last one, as when restarting a bot): it always tries to
 * resume first. Discord answers `INVALID_SESSION` (false) and the library identifies again; a
 * `4002` would make it try to resume the same nothing forever.
 */
export function isResumeWithoutSession(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const fields = data as Record<string, unknown>;
  return (
    typeof fields['token'] === 'string' &&
    (fields['session_id'] === null || fields['session_id'] === undefined)
  );
}

/**
 * What an `IDENTIFY` is missing besides the token, as the close code to send (docs/12, 12.3), or
 * `null` if it can go on: only one shard (`[0, 1]`, or `4010`), and the intents (`4013`, `4014`).
 *
 * `compress: true` (compression per payload) is accepted and ignored: frames go out with the
 * transport compression the URL asked for, or plain. discord.py always sends it next to
 * `zlib-stream` or `zstd-stream`, and a client that takes compressed payloads also takes plain
 * ones, so ignoring it never breaks one.
 */
export function identifyProblem(
  identify: IdentifyData,
  applicationFlags: number,
): ApiCloseCode | null {
  if (identify.shard !== undefined && (identify.shard[0] !== 0 || identify.shard[1] !== 1)) {
    return ApiCloseCode.INVALID_SHARD;
  }
  return intentsProblem(identify.intents, applicationFlags);
}

/** The `?v=` and `?encoding=` and `?compress=` of the gateway's URL. */
export const gatewayQuerySchema = z.object({
  v: z.coerce.number().int().optional(),
  encoding: z.enum(['json']).default('json'),
  compress: z.enum(['zlib-stream', 'zstd-stream']).optional(),
});
export type GatewayQuery = z.infer<typeof gatewayQuerySchema>;

/** The versions the gateway speaks: 9 is an alias of 10 (and no `v` at all is 10). */
export function supportsGatewayVersion(version: number | undefined): boolean {
  return version === undefined || version === 9 || version === API_VERSION;
}

// --- What goes out ------------------------------------------------------------------------

export interface ReadyParts {
  /** The bot's user, as `toApiUser(…, { self: true })` made it. */
  readonly user: APIUser;
  /** The internal ids of its servers: they all go as unavailable, and a `GUILD_CREATE` follows. */
  readonly guildIds: readonly string[];
  readonly sessionId: string;
  /** Where to resume: the bot gateway's public URL. */
  readonly resumeGatewayUrl: string;
  /** Its application's id and flags (`toApiReadyApplication`). */
  readonly application: { readonly id: string; readonly flags: number };
  /** Only if the bot sent `shard` (always `[0, 1]` in 0.0.25). */
  readonly shard?: readonly [number, number] | undefined;
}

/**
 * The `READY` data (docs/12, 4.3). `private_channels` is always empty, as Discord sends it to
 * bots (their DMs arrive as events), but it has to be there: JDA reads it as a required array
 * and, without it, never gets past `READY`.
 */
export function readyData(parts: ReadyParts): {
  v: number;
  user: APIUser;
  guilds: { id: string; unavailable: boolean }[];
  private_channels: never[];
  session_id: string;
  resume_gateway_url: string;
  shard?: [number, number];
  application: { id: string; flags: number };
} {
  const data: ReturnType<typeof readyData> = {
    v: API_VERSION,
    user: parts.user,
    guilds: parts.guildIds.map((id) => toApiUnavailableGuild(id)),
    private_channels: [],
    session_id: parts.sessionId,
    resume_gateway_url: parts.resumeGatewayUrl,
    application: { id: parts.application.id, flags: parts.application.flags },
  };
  if (parts.shard !== undefined) data.shard = [parts.shard[0], parts.shard[1]];
  return data;
}

/** `GET /gateway`: where to connect. */
export function gatewayInfo(url: string): { url: string } {
  return { url };
}

/**
 * `GET /gateway/bot`: the URL, one shard, and how many `IDENTIFY` are left today (1000 a day, one
 * at a time: docs/12, 12.3).
 */
export function gatewayBotInfo(
  url: string,
  sessionStart: { readonly remaining: number; readonly resetAfterMs: number },
): {
  url: string;
  shards: number;
  session_start_limit: {
    total: number;
    remaining: number;
    reset_after: number;
    max_concurrency: number;
  };
} {
  return {
    url,
    shards: 1,
    session_start_limit: {
      total: IDENTIFY_DAILY_LIMIT,
      remaining: Math.max(0, Math.min(sessionStart.remaining, IDENTIFY_DAILY_LIMIT)),
      reset_after: Math.max(0, Math.round(sessionStart.resetAfterMs)),
      max_concurrency: 1,
    },
  };
}

/** `IDENTIFY`s per application and day (docs/12, 12.5). */
export const IDENTIFY_DAILY_LIMIT = 1000;
