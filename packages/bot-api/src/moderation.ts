/**
 * Moderation through `/api/v10` (Klang 0.0.25, U19): what comes in to kick, ban, time out,
 * change a member and delete in bulk, and what goes out (a ban, and the `GUILD_BAN_*` events).
 * The checks themselves are Klang's (the API's moderation services); here there's only the
 * shape Discord gives them.
 */
import type { APIBan, GatewayGuildBanModifyDispatchData } from 'discord-api-types/v10';
import { z } from 'zod';

import { compatId } from './ids.js';
import { apiIdSchema } from './schemas.js';
import { toApiUser, type UserSource } from './users.js';

// --- The audit log's reason ----------------------------------------------------------------

/** The longest reason the audit log keeps from a bot (Discord's too). */
export const AUDIT_LOG_REASON_MAX_LENGTH = 512;

/**
 * The `X-Audit-Log-Reason` header as the audit log keeps it: URL-decoded (libraries send it
 * encoded; one that isn't well encoded goes as it came), control characters as spaces, trimmed,
 * and cut at 512 characters. `null` when there's none or it's empty.
 */
export function auditLogReasonOf(raw: unknown): string | null {
  const value = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
  if (typeof value !== 'string') return null;
  let text = value;
  try {
    text = decodeURIComponent(value);
  } catch {
    // Not URI-encoded after all (a bare `%`): the text as it came.
  }
  // eslint-disable-next-line no-control-regex -- control characters are what this removes
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (clean === '') return null;
  // By code points, so a cut never leaves half an emoji's surrogate pair.
  return Array.from(clean).slice(0, AUDIT_LOG_REASON_MAX_LENGTH).join('');
}

// --- Bulk delete ---------------------------------------------------------------------------

/** How many ids one bulk delete takes (Discord's 2 to 100). */
export const BULK_DELETE_MIN = 2;
export const BULK_DELETE_MAX = 100;

/** Older than this, a message can't go in a bulk delete (Discord's two weeks). */
export const BULK_DELETE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** Discord's epoch: the ids bots see count their milliseconds from it. */
const API_EPOCH_MS = 1_420_070_400_000;

/**
 * The instant of an id as a bot computes it (discord.js's `SnowflakeUtil.timestampFrom`,
 * discord.py's `snowflake_time`): its top 42 bits on Discord's epoch. For a compatible id it's
 * the same instant as Klang's `timestampOf` of the internal one: that's how the offset was
 * chosen (`COMPAT_ID_OFFSET`, shared).
 */
export function apiIdTimestamp(id: string | bigint): number {
  return Number(BigInt(id) >> 22n) + API_EPOCH_MS;
}

/**
 * Whether a message is too old for a bulk delete (`50034`), measured on the timeline the bot
 * sees: its compatible id. `internalId` is Klang's (the route's ids are already internal).
 */
export function tooOldToBulkDelete(internalId: string | bigint, now = Date.now()): boolean {
  return now - apiIdTimestamp(compatId(internalId)) >= BULK_DELETE_MAX_AGE_MS;
}

/** `POST /channels/{id}/messages/bulk-delete`: 2 to 100 ids, either kind. */
export const bulkDeleteBodySchema = z.object({
  messages: z
    .array(apiIdSchema)
    .min(BULK_DELETE_MIN, { message: 'At least 2 messages; delete one with its own route.' })
    .max(BULK_DELETE_MAX, { message: 'At most 100 messages at once.' }),
});

// --- Bans ----------------------------------------------------------------------------------

/**
 * `PUT /guilds/{id}/bans/{user}`. Deleting their recent messages along with the ban
 * (`delete_message_seconds`, or the old `delete_message_days`) is validated as in Discord and
 * not done: Klang doesn't do it for anyone (docs.klang.gg, differences). The reason comes in the
 * header.
 */
export const banBodySchema = z
  .object({
    delete_message_days: z.number().int().min(0).max(7).nullish(),
    delete_message_seconds: z.number().int().min(0).max(604_800).nullish(),
  })
  .nullish()
  .transform(() => ({}));

/** `GET /guilds/{id}/bans`: by user id, `before` or `after`, up to 1000 (1000 by default). */
export const listBansQuerySchema = z.object({
  before: apiIdSchema.optional(),
  after: apiIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(1000),
});

/** A ban as bots read it: the reason and who. */
export function toApiBan(ban: {
  readonly reason: string | null;
  readonly user: UserSource;
}): APIBan {
  return { reason: ban.reason, user: toApiUser(ban.user) };
}

/** `GUILD_BAN_ADD` and `GUILD_BAN_REMOVE`: the guild and the user. */
export function toApiGuildBanEvent(
  guildId: string,
  user: UserSource,
): GatewayGuildBanModifyDispatchData {
  return { guild_id: compatId(guildId), user: toApiUser(user) };
}

// --- Changing a member ---------------------------------------------------------------------

/** What `PATCH /guilds/{id}/members/{user}` asks of Klang: only what was sent. */
export interface ModifyMemberInput {
  /** Absent: unchanged; `null` (or empty): removed. Klang's rules check the text. */
  readonly nick?: string | null;
  /** The whole list (internal ids, `@everyone` already left out by the route). */
  readonly roles?: readonly string[];
  /** Absent: unchanged; `null`: the timeout lifted. */
  readonly communicationDisabledUntil?: Date | null;
}

/**
 * The body of `PATCH /guilds/{id}/members/{user}`: `nick`, `roles` and
 * `communication_disabled_until` (an ISO 8601 date; `null` lifts it). Moving, muting or
 * deafening in voice isn't done through the API yet: asking for it is a `50035`, so the bot
 * knows. `flags` is accepted and ignored (Klang has none a bot can set).
 */
export const modifyMemberBodySchema = z
  .object({
    nick: z.string().max(32).nullish(),
    roles: z.array(apiIdSchema).max(250).nullish(),
    communication_disabled_until: z.iso.datetime({ offset: true }).nullish(),
    mute: z
      .boolean()
      .nullish()
      .refine((value) => value !== true, { message: 'Klang doesn’t mute through the API yet.' }),
    deaf: z
      .boolean()
      .nullish()
      .refine((value) => value !== true, { message: 'Klang doesn’t deafen through the API yet.' }),
    channel_id: z
      .unknown()
      .refine((value) => value === undefined, {
        message: 'Klang doesn’t move or disconnect from voice through the API yet.',
      })
      .optional(),
    flags: z.number().int().min(0).nullish(),
  })
  .transform((body): ModifyMemberInput => {
    const input: {
      nick?: string | null;
      roles?: readonly string[];
      communicationDisabledUntil?: Date | null;
    } = {};
    if (body.nick !== undefined) input.nick = body.nick === '' ? null : body.nick;
    if (body.roles !== undefined && body.roles !== null) input.roles = body.roles;
    if (body.communication_disabled_until !== undefined) {
      input.communicationDisabledUntil =
        body.communication_disabled_until === null
          ? null
          : new Date(body.communication_disabled_until);
    }
    return input;
  });
