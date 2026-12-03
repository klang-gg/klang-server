/**
 * Managing a server through `/api/v10` (Klang 0.0.26, U19; docs/12, 14.4): what comes in to
 * create, change, reorder and delete channels and their overwrites, already in Klang's terms
 * (ids internal, Discord's bits split into Klang's and the compatible ones). The checks are
 * Klang's (the API's channel services); here there's only the shape Discord gives them.
 *
 * Only the channel types Klang has: text (0), voice (2) and categories (4). Anything else is a
 * `50035` on `type`, so a bot knows at once instead of getting a text channel it didn't ask for.
 */
import { MAX_OVERWRITES_PER_CHANNEL, MAX_SLOWMODE } from '@klang/shared';
import { z } from 'zod';

import { compatId } from './ids.js';
import { fromApiOverwriteBits, fromDiscordBits, parsePermissionBits } from './permissions.js';
import { apiIdSchema } from './schemas.js';
import { ApiChannelType } from './types.js';

// --- Pieces --------------------------------------------------------------------------------

/** A permission bitfield as bots send it: a string of digits or (some libraries) a number. */
export const apiPermissionBitsSchema = z
  .union([z.string(), z.number()])
  .transform((raw, context) => {
    const bits = parsePermissionBits(raw);
    if (bits === null) {
      context.addIssue({ code: 'custom', message: 'Not a valid permission bitfield.' });
      return z.NEVER;
    }
    return bits;
  });

/** Klang's channel types, from Discord's numbers. */
const CHANNEL_TYPES = {
  [ApiChannelType.GUILD_TEXT]: 'text',
  [ApiChannelType.GUILD_VOICE]: 'voice',
  [ApiChannelType.GUILD_CATEGORY]: 'category',
} as const satisfies Record<number, 'text' | 'voice' | 'category'>;

export type ManagedChannelType = (typeof CHANNEL_TYPES)[keyof typeof CHANNEL_TYPES];

const channelTypeSchema = z.number().transform((value, context): ManagedChannelType => {
  const type = (CHANNEL_TYPES as Record<number, ManagedChannelType | undefined>)[value];
  if (type === undefined) {
    context.addIssue({
      code: 'custom',
      message: 'Klang has text (0), voice (2) and category (4) channels.',
    });
    return z.NEVER;
  }
  return type;
});

/** Discord's channel number for one of Klang's types (to compare a `PATCH`'s `type`). */
export function apiChannelTypeOf(type: ManagedChannelType): number {
  if (type === 'voice') return ApiChannelType.GUILD_VOICE;
  if (type === 'category') return ApiChannelType.GUILD_CATEGORY;
  return ApiChannelType.GUILD_TEXT;
}

/**
 * An overwrite as a bot writes it, in Klang's terms: its target (internal id; a role's may be
 * the guild's id, which the route turns into `@everyone`), and its bits split (docs/12, 9.3).
 */
export interface ApiOverwriteInput {
  readonly id: string;
  readonly type: 'role' | 'member';
  readonly allow: bigint;
  readonly deny: bigint;
  readonly compatAllow: bigint;
  readonly compatDeny: bigint;
}

/** `type`: 0 (or `"role"`) a role, 1 (or `"member"`) a member. */
const overwriteTypeSchema = z
  .union([z.literal(0), z.literal(1), z.literal('role'), z.literal('member')])
  .transform((type): 'role' | 'member' => (type === 0 || type === 'role' ? 'role' : 'member'));

function splitBits(allow: bigint | null | undefined, deny: bigint | null | undefined) {
  return fromApiOverwriteBits(allow ?? 0n, deny ?? 0n);
}

/** One of `permission_overwrites`: `id`, `type` and the bits (absent ones are 0). */
const overwriteSchema = z
  .object({
    id: apiIdSchema,
    type: overwriteTypeSchema,
    allow: apiPermissionBitsSchema.nullish(),
    deny: apiPermissionBitsSchema.nullish(),
  })
  .transform((overwrite): ApiOverwriteInput => ({
    id: overwrite.id,
    type: overwrite.type,
    ...splitBits(overwrite.allow, overwrite.deny),
  }));

const overwritesSchema = z.array(overwriteSchema).max(MAX_OVERWRITES_PER_CHANNEL);

/** `PUT /channels/{id}/permissions/{overwrite}`: the target's type and its bits. */
export const putOverwriteBodySchema = z
  .object({
    type: overwriteTypeSchema,
    allow: apiPermissionBitsSchema.nullish(),
    deny: apiPermissionBitsSchema.nullish(),
  })
  .transform((body) => ({ type: body.type, ...splitBits(body.allow, body.deny) }));

/** A field Klang doesn't have: accepted while it says nothing (`null`, absent). */
function onlyNull(message: string) {
  return z
    .unknown()
    .refine((value) => value === null || value === undefined, { message })
    .optional();
}

const channelNameSchema = z.string().trim().min(1).max(100);
const topicSchema = z.string().max(1024).nullish();
const slowmodeSchema = z.number().int().min(0).max(MAX_SLOWMODE).nullish();
const userLimitSchema = z.number().int().min(0).max(99).nullish();
const positionSchema = z.number().int().min(0).max(1000).nullish();

/**
 * What Discord takes and Klang has no setting for, accepted and ignored: the bitrate (Klang's
 * voice quality isn't set per channel), the video quality, the default thread archive (Klang's
 * threads archive after a week, always) and the flags.
 */
const ignoredChannelFields = {
  bitrate: z.number().int().min(0).nullish(),
  video_quality_mode: z.number().int().nullish(),
  default_auto_archive_duration: z.number().int().nullish(),
  default_thread_rate_limit_per_user: z.number().int().nullish(),
  flags: z.number().int().min(0).nullish(),
  rtc_region: onlyNull('Klang has one voice region.'),
  available_tags: onlyNull('Klang has no forum channels.'),
  default_reaction_emoji: onlyNull('Klang has no forum channels.'),
  default_sort_order: onlyNull('Klang has no forum channels.'),
  default_forum_layout: onlyNull('Klang has no forum channels.'),
};

// --- Channels ------------------------------------------------------------------------------

/** What creating a channel becomes, in Klang's terms. */
export interface CreateChannelApiInput {
  readonly type: ManagedChannelType;
  readonly name: string;
  readonly topic: string | null;
  readonly parentId: string | null;
  readonly settings: {
    readonly rateLimitPerUser?: number;
    readonly nsfw?: boolean;
    readonly userLimit?: number;
  };
  readonly position: number | null;
  readonly overwrites: readonly ApiOverwriteInput[];
}

/** `POST /guilds/{id}/channels`. */
export const createChannelBodySchema = z
  .object({
    name: channelNameSchema,
    type: channelTypeSchema.nullish(),
    topic: topicSchema,
    rate_limit_per_user: slowmodeSchema,
    user_limit: userLimitSchema,
    position: positionSchema,
    permission_overwrites: overwritesSchema.nullish(),
    parent_id: apiIdSchema.nullish(),
    nsfw: z.boolean().nullish(),
    ...ignoredChannelFields,
  })
  .transform((body): CreateChannelApiInput => {
    const type = body.type ?? 'text';
    return {
      type,
      name: body.name,
      topic: type === 'text' ? (body.topic ?? null) : null,
      parentId: body.parent_id ?? null,
      settings: {
        ...(body.rate_limit_per_user == null ? {} : { rateLimitPerUser: body.rate_limit_per_user }),
        ...(body.nsfw == null ? {} : { nsfw: body.nsfw }),
        ...(body.user_limit == null || type !== 'voice' ? {} : { userLimit: body.user_limit }),
      },
      position: body.position ?? null,
      overwrites: body.permission_overwrites ?? [],
    };
  });

/**
 * What a `PATCH /channels/{id}` becomes: a server channel's fields and a thread's, side by side
 * (the route knows which the channel is). Only what was sent; `type` only to check it isn't a
 * change (Klang doesn't convert channels).
 */
export interface ModifyChannelApiInput {
  readonly type?: ManagedChannelType;
  readonly name?: string;
  readonly topic?: string | null;
  readonly parentId?: string | null;
  readonly rateLimitPerUser?: number;
  readonly nsfw?: boolean;
  readonly userLimit?: number;
  readonly position?: number;
  readonly overwrites?: readonly ApiOverwriteInput[];
  /** A thread's. */
  readonly archived?: boolean;
  readonly locked?: boolean;
}

/** `PATCH /channels/{id}`. */
export const modifyChannelBodySchema = z
  .object({
    name: channelNameSchema.nullish(),
    type: channelTypeSchema.nullish(),
    topic: topicSchema,
    rate_limit_per_user: slowmodeSchema,
    user_limit: userLimitSchema,
    position: positionSchema,
    permission_overwrites: overwritesSchema.nullish(),
    parent_id: apiIdSchema.nullish(),
    nsfw: z.boolean().nullish(),
    archived: z.boolean().nullish(),
    locked: z.boolean().nullish(),
    auto_archive_duration: z.number().int().nullish(),
    invitable: z.boolean().nullish(),
    applied_tags: onlyNull('Klang has no forum channels.'),
    ...ignoredChannelFields,
  })
  .transform((body): ModifyChannelApiInput => {
    const out: {
      -readonly [K in keyof ModifyChannelApiInput]: ModifyChannelApiInput[K];
    } = {};
    if (body.type != null) out.type = body.type;
    if (body.name != null) out.name = body.name;
    if (body.topic !== undefined) out.topic = body.topic;
    if (body.parent_id !== undefined) out.parentId = body.parent_id;
    if (body.rate_limit_per_user != null) out.rateLimitPerUser = body.rate_limit_per_user;
    if (body.nsfw != null) out.nsfw = body.nsfw;
    if (body.user_limit != null) out.userLimit = body.user_limit;
    if (body.position != null) out.position = body.position;
    if (body.permission_overwrites != null) out.overwrites = body.permission_overwrites;
    if (body.archived != null) out.archived = body.archived;
    if (body.locked != null) out.locked = body.locked;
    return out;
  });

/** One of `PATCH /guilds/{id}/channels`, in Klang's terms. */
export interface ChannelPositionInput {
  readonly id: string;
  readonly position: number | null;
  /** `undefined`: it stays where it is; `null`: out of its category. */
  readonly parentId?: string | null;
  /** Discord's "sync with the category": the channel's own overwrites go. */
  readonly lockPermissions: boolean;
}

/** `PATCH /guilds/{id}/channels`: a list of `{ id, position, parent_id, lock_permissions }`. */
export const channelPositionsBodySchema = z
  .array(
    z
      .object({
        id: apiIdSchema,
        position: positionSchema,
        parent_id: apiIdSchema.nullish(),
        lock_permissions: z.boolean().nullish(),
      })
      .transform((item): ChannelPositionInput => ({
        id: item.id,
        position: item.position ?? null,
        ...(item.parent_id === undefined ? {} : { parentId: item.parent_id }),
        lockPermissions: item.lock_permissions === true,
      })),
  )
  .min(1)
  .max(500)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length, {
    message: 'A channel can’t appear twice.',
  });

// --- Roles ---------------------------------------------------------------------------------

/** What creating or changing a role becomes, in Klang's terms: only what was sent. */
export interface RoleApiInput {
  readonly name?: string;
  readonly color?: number;
  /** Klang's bits, and Discord's without a pair (docs/12, 9.3). */
  readonly permissions?: { readonly klang: bigint; readonly compat: bigint };
  readonly hoist?: boolean;
  readonly mentionable?: boolean;
}

const colorSchema = z.number().int().min(0).max(0xffffff);

const roleFields = {
  name: z.string().trim().min(1).max(100).nullish(),
  permissions: apiPermissionBitsSchema.nullish(),
  color: colorSchema.nullish(),
  /** Discord's gradient colours: Klang's roles have one, so only the first. */
  colors: z
    .object({
      primary_color: colorSchema,
      secondary_color: z
        .number()
        .nullish()
        .refine((value) => value == null, { message: 'Klang roles have one colour.' }),
      tertiary_color: z
        .number()
        .nullish()
        .refine((value) => value == null, { message: 'Klang roles have one colour.' }),
    })
    .nullish(),
  hoist: z.boolean().nullish(),
  mentionable: z.boolean().nullish(),
  icon: onlyNull('Klang roles have no icons.'),
  unicode_emoji: onlyNull('Klang roles have no icons.'),
};

function roleInputOf(body: {
  name?: string | null | undefined;
  permissions?: bigint | null | undefined;
  color?: number | null | undefined;
  colors?: { primary_color: number } | null | undefined;
  hoist?: boolean | null | undefined;
  mentionable?: boolean | null | undefined;
}): RoleApiInput {
  const out: { -readonly [K in keyof RoleApiInput]: RoleApiInput[K] } = {};
  if (body.name != null) out.name = body.name;
  const color = body.color ?? body.colors?.primary_color;
  if (color != null) out.color = color;
  if (body.permissions != null) {
    const { klang, compat } = fromDiscordBits(body.permissions);
    out.permissions = { klang, compat };
  }
  if (body.hoist != null) out.hoist = body.hoist;
  if (body.mentionable != null) out.mentionable = body.mentionable;
  return out;
}

/** The name Discord gives a role created without one. */
export const DEFAULT_ROLE_NAME = 'new role';

/** `POST /guilds/{id}/roles`: everything optional, the name `new role` by default. */
export const createRoleBodySchema = z
  .object(roleFields)
  .nullish()
  .transform((body) => {
    const input = roleInputOf(body ?? {});
    return { ...input, name: input.name ?? DEFAULT_ROLE_NAME };
  });

/** `PATCH /guilds/{id}/roles/{role}`: only what's sent changes. */
export const modifyRoleBodySchema = z
  .object(roleFields)
  .nullish()
  .transform((body) => roleInputOf(body ?? {}));

/** `PATCH /guilds/{id}/roles`: a list of `{ id, position }`. */
export const rolePositionsBodySchema = z
  .array(z.object({ id: apiIdSchema, position: z.number().int().min(0).max(1000).nullish() }))
  .min(1)
  .max(250);

/** A role as `rolePositionChanges` reads it: its id (internal), position and whether it's `@everyone`. */
export interface PositionedRole {
  readonly id: string;
  readonly position: number;
  readonly isEveryone: boolean;
}

/**
 * Which roles really move when a bot asks for positions, in Klang's positions. Libraries send
 * the whole hierarchy with each role's **index** in their sorted list (discord.js and discord.py
 * do), `@everyone` and the roles above the bot included, and Klang's positions can have gaps
 * (a deleted role leaves one). So the request is read as indexes: a role asked for at its own
 * index (or at its own position) stays; one asked elsewhere takes the position of the role that
 * is at that index now. `@everyone` never moves. Without this, a bot moving one role low down
 * would be refused for "moving" every role above it.
 */
export function rolePositionChanges(
  roles: readonly PositionedRole[],
  requested: readonly { readonly id: string; readonly position?: number | null | undefined }[],
): { id: string; position: number }[] {
  const sorted = [...roles].sort(
    (a, b) => a.position - b.position || (BigInt(a.id) < BigInt(b.id) ? -1 : 1),
  );
  const indexOf = new Map(sorted.map((role, index) => [role.id, index]));
  const highest = sorted.at(-1)?.position ?? 0;
  const positionAt = (index: number): number =>
    index < sorted.length
      ? (sorted[index]?.position ?? highest)
      : highest + index - sorted.length + 1;

  const changes: { id: string; position: number }[] = [];
  for (const item of requested) {
    if (item.position == null) continue;
    const role = sorted.find((candidate) => candidate.id === item.id);
    // Unknown ids go through as they are: the service answers `10011`.
    if (role === undefined) {
      changes.push({ id: item.id, position: Math.max(1, item.position) });
      continue;
    }
    if (role.isEveryone) continue;
    if (item.position === indexOf.get(role.id) || item.position === role.position) continue;
    const position = Math.max(1, positionAt(item.position));
    if (position !== role.position) changes.push({ id: role.id, position });
  }
  return changes;
}

// --- Invites -------------------------------------------------------------------------------

/** Discord's longest invite: a week. Klang's own go up to 30 days, but a bot asks for Discord's. */
export const INVITE_MAX_AGE_SECONDS = 604_800;
/** Discord's default: a day (Klang's app makes a week). */
export const INVITE_DEFAULT_MAX_AGE_SECONDS = 86_400;

/**
 * `POST /channels/{id}/invites`: `max_age` (0 never expires) and `max_uses` (0 no cap). A
 * temporary membership and the targeted invites (a stream, an activity) don't exist in Klang: a
 * `50035`. `unique` is accepted: every invite Klang makes is new.
 */
export const createInviteBodySchema = z
  .object({
    max_age: z.number().int().min(0).max(INVITE_MAX_AGE_SECONDS).nullish(),
    max_uses: z.number().int().min(0).max(100).nullish(),
    temporary: z
      .boolean()
      .nullish()
      .refine((value) => value !== true, { message: 'Klang has no temporary membership.' }),
    unique: z.boolean().nullish(),
    target_type: onlyNull('Klang invites lead to a server.'),
    target_user_id: onlyNull('Klang invites lead to a server.'),
    target_application_id: onlyNull('Klang invites lead to a server.'),
  })
  .nullish()
  .transform((body) => ({
    maxAgeSeconds: body?.max_age ?? INVITE_DEFAULT_MAX_AGE_SECONDS,
    maxUses: body?.max_uses ?? 0,
  }));

/** `GET /invites/{code}`: `with_counts` (members and online). The rest is accepted and ignored. */
export const getInviteQuerySchema = z.object({
  with_counts: z
    .enum(['true', 'false', 'True', 'False', '1', '0'])
    .optional()
    .transform((value) => value === 'true' || value === 'True' || value === '1'),
  with_expiration: z.string().optional(),
  guild_scheduled_event_id: z.string().optional(),
});

// --- Threads -------------------------------------------------------------------------------

/**
 * A thread's own slowmode: Klang's threads take their channel's (docs/04), so only "none" (or
 * nothing) is accepted.
 */
const threadSlowmodeSchema = z
  .number()
  .int()
  .nullish()
  .refine((value) => value == null || value === 0, {
    message: 'A Klang thread takes its channel’s slowmode.',
  });

/**
 * What Discord takes when starting a thread and Klang has no setting for: how long until it
 * archives (Klang's archive after a week without messages, always) and whether others can invite
 * (Klang's threads are public).
 */
const ignoredThreadFields = {
  auto_archive_duration: z.number().int().nullish(),
  invitable: z.boolean().nullish(),
  rate_limit_per_user: threadSlowmodeSchema,
};

/** `POST /channels/{id}/messages/{message}/threads`: its name (normalized by the route). */
export const startThreadFromMessageBodySchema = z
  .object({ name: z.string().max(100), ...ignoredThreadFields })
  .transform((body) => ({ name: body.name }));

/**
 * `POST /channels/{id}/threads`, without a message: a public thread (type 11, or none). Private
 * and announcement threads, and forum posts (`message`), don't exist in Klang: a `50035`.
 */
export const startThreadBodySchema = z
  .object({
    name: z.string().max(100),
    type: z
      .number()
      .int()
      .nullish()
      .refine((value) => value == null || value === ApiChannelType.PUBLIC_THREAD, {
        message: 'Klang has public threads (11) only.',
      }),
    message: onlyNull('Klang has no forum channels.'),
    applied_tags: onlyNull('Klang has no forum channels.'),
    ...ignoredThreadFields,
  })
  .transform((body) => ({ name: body.name }));

/** `GET /channels/{id}/threads/archived/public`: before an ISO 8601 instant, up to 100. */
export const archivedThreadsQuerySchema = z.object({
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** `GET /channels/{id}/thread-members`: by user id, up to 100. `with_member` is ignored. */
export const threadMembersQuerySchema = z.object({
  after: apiIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  with_member: z.string().optional(),
});

/** Someone who follows a thread, as bots read it (Klang's "follow" is Discord's "join"). */
export function toApiThreadMember(member: {
  readonly threadId: string | bigint;
  readonly userId: string | bigint;
  readonly joinedAt: Date | string;
}): { id: string; user_id: string; join_timestamp: string; flags: number } {
  return {
    id: compatId(member.threadId),
    user_id: compatId(member.userId),
    join_timestamp:
      typeof member.joinedAt === 'string' ? member.joinedAt : member.joinedAt.toISOString(),
    flags: 0,
  };
}
