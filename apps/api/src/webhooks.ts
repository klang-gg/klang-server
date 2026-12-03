/**
 * Incoming webhooks (Klang 0.0.23, docs/02, incoming webhooks): managing them and finding one
 * by its URL.
 *
 * Managing (Settings › Integrations) is a normal session route with `MANAGE_WEBHOOKS` in the
 * channel; the routes check it and this module does the writing: the caps (15 per channel, 50
 * per server) counted with the server's and the channel's rows locked, the token encrypted,
 * the audit log row (never with the token) and the `WEBHOOKS_UPDATE` to the channel.
 *
 * Publishing goes by the URL alone (`findByToken`): the token is decrypted and compared in
 * constant time, and a missing webhook and a wrong token look the same.
 */
import { and, asc, channelContextOf, count, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  MAX_WEBHOOKS_PER_CHANNEL,
  MAX_WEBHOOKS_PER_GUILD,
  Permission,
  computePermissions,
  fromAnyId,
  generate,
  has,
  toCompatId,
  type MessageWebhook,
  type UpdateWebhookInput,
  type Webhook,
} from '@klang/shared';
import {
  decryptWebhookToken,
  encryptWebhookToken,
  generateWebhookToken,
  looksLikeWebhookToken,
  parseWebhookTokenKey,
  webhookTokenKeyring,
  webhookTokenMatches,
} from '@klang/shared/server-only';

import { db } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { publishToGuild } from './gateway.js';
import type { GuildAccess } from './permissions.js';
import { toPublicUser } from './serializers.js';
import { audit } from './servers.js';
import { withReason, type AuditReason } from './services/audit-reason.js';
import { publicUrlFor } from './storage.js';
import { isGuildSuspended } from './validity.js';

export type WebhookRow = typeof schema.webhooks.$inferSelect;

/** The key, read once: a wrong one already stopped the API at startup (env.ts). */
const keyring = webhookTokenKeyring(parseWebhookTokenKey(env.WEBHOOK_TOKEN_KEY));

/** The token of a stored webhook, or null if it can't be read (another key, a tampered row). */
export function webhookTokenOf(row: WebhookRow): string | null {
  return decryptWebhookToken(row.tokenEncrypted, row.id, keyring);
}

/**
 * The URL to paste into a service: the API's public origin, as Discord's
 * `https://discord.com/api/webhooks/{id}/{token}`. With the **compatible** id since 0.0.25
 * (docs/12, 11.1); the URLs handed out before, with the internal one, keep working
 * (`findByToken` takes both).
 */
export function webhookUrl(id: bigint, token: string): string {
  return `${env.BETTER_AUTH_URL.replace(/\/+$/, '')}/api/webhooks/${toCompatId(id).toString()}/${token}`;
}

export function webhookAvatarUrl(row: Pick<WebhookRow, 'avatarKey'>): string | null {
  return row.avatarKey === null ? null : publicUrlFor(row.avatarKey);
}

/** Who a message from this webhook says it's from, by default: its own name and avatar. */
export function webhookAuthorOf(row: WebhookRow): MessageWebhook {
  return { id: row.id.toString(), name: row.name, avatarUrl: webhookAvatarUrl(row) };
}

type UserRow = typeof schema.users.$inferSelect;

/** Webhooks as whoever has `MANAGE_WEBHOOKS` sees them: with their URL. One query for the creators. */
export async function serializeWebhooks(rows: readonly WebhookRow[]): Promise<Webhook[]> {
  const creatorIds = [
    ...new Set(rows.flatMap((row) => (row.creatorId === null ? [] : [row.creatorId]))),
  ];
  const creators: UserRow[] =
    creatorIds.length === 0
      ? []
      : await db
          .select()
          .from(schema.users)
          .where(inArray(schema.users.id, creatorIds))
          .limit(creatorIds.length);
  const byId = new Map(creators.map((user) => [user.id, user]));
  return rows.flatMap((row): Webhook[] => {
    const token = webhookTokenOf(row);
    // A row whose token can't be read (the key changed without keeping the old one) has no
    // URL to give: it's left out of the list rather than handing out a broken one. Regenerating
    // it isn't possible from the list either; deleting the channel or the server removes it.
    if (token === null) return [];
    const creator = row.creatorId === null ? undefined : byId.get(row.creatorId);
    return [
      {
        id: row.id.toString(),
        guildId: row.guildId.toString(),
        channelId: row.channelId.toString(),
        name: row.name,
        avatarUrl: webhookAvatarUrl(row),
        canMentionEveryone: row.canMentionEveryone,
        creator: creator === undefined ? null : toPublicUser(creator),
        createdAt: row.createdAt.toISOString(),
        url: webhookUrl(row.id, token),
      },
    ];
  });
}

export async function serializeWebhook(row: WebhookRow): Promise<Webhook> {
  const [webhook] = await serializeWebhooks([row]);
  if (!webhook) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return webhook;
}

/** A channel's webhooks, oldest first. Index: `webhooks_channel_id_idx`. */
export async function channelWebhookRows(channelId: bigint): Promise<WebhookRow[]> {
  return db
    .select()
    .from(schema.webhooks)
    .where(eq(schema.webhooks.channelId, channelId))
    .orderBy(asc(schema.webhooks.id))
    .limit(MAX_WEBHOOKS_PER_CHANNEL);
}

export async function listChannelWebhooks(channelId: bigint): Promise<Webhook[]> {
  return serializeWebhooks(await channelWebhookRows(channelId));
}

/**
 * A server's webhooks in the channels where `access` (the requester's, in the server) has
 * `MANAGE_WEBHOOKS`, oldest first. Index: `webhooks_guild_id_idx`; then one query per channel
 * that has some (its overwrites and its category's), at most 50, all at once.
 */
export async function guildWebhookRows(
  guildId: bigint,
  access: GuildAccess,
): Promise<WebhookRow[]> {
  const rows = await db
    .select()
    .from(schema.webhooks)
    .where(eq(schema.webhooks.guildId, guildId))
    .orderBy(asc(schema.webhooks.id))
    .limit(MAX_WEBHOOKS_PER_GUILD);
  const channelIds = [...new Set(rows.map((row) => row.channelId))];
  const guild = {
    type: 'server' as const,
    ownerId: access.ownerId,
    everyoneRole: access.everyoneRole,
  };
  const allowed = new Set<bigint>();
  await Promise.all(
    channelIds.map(async (channelId) => {
      const channel = await channelContextOf(db, channelId);
      const permissions = computePermissions({ member: access.member, guild, channel });
      if (
        has(permissions, Permission.VIEW_CHANNEL) &&
        has(permissions, Permission.MANAGE_WEBHOOKS)
      ) {
        allowed.add(channelId);
      }
    }),
  );
  return rows.filter((row) => allowed.has(row.channelId));
}

export async function listGuildWebhooks(guildId: bigint, access: GuildAccess): Promise<Webhook[]> {
  return serializeWebhooks(await guildWebhookRows(guildId, access));
}

/** A webhook by its id, or 404 (`UNKNOWN_WEBHOOK`). The routes check the permission in its channel. */
export async function requireWebhook(id: bigint): Promise<WebhookRow> {
  const [row] = await db.select().from(schema.webhooks).where(eq(schema.webhooks.id, id)).limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
  return row;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Locks the server's and the channel's rows and checks there's room for one more webhook in
 * both (docs/02: two people creating at once don't go over the cap). The server's row first,
 * always in that order, so two creations never wait for each other crosswise.
 */
async function assertRoom(tx: Transaction, guildId: bigint, channelId: bigint): Promise<void> {
  await tx
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1)
    .for('update');
  await tx
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId))
    .limit(1)
    .for('update');
  const [[inChannel], [inGuild]] = await Promise.all([
    tx.select({ n: count() }).from(schema.webhooks).where(eq(schema.webhooks.channelId, channelId)),
    tx.select({ n: count() }).from(schema.webhooks).where(eq(schema.webhooks.guildId, guildId)),
  ]);
  if ((inChannel?.n ?? 0) >= MAX_WEBHOOKS_PER_CHANNEL) {
    throw new ApiError(ErrorCode.WEBHOOK_LIMIT_REACHED, 400, {
      scope: 'channel',
      max: MAX_WEBHOOKS_PER_CHANNEL,
    });
  }
  if ((inGuild?.n ?? 0) >= MAX_WEBHOOKS_PER_GUILD) {
    throw new ApiError(ErrorCode.WEBHOOK_LIMIT_REACHED, 400, {
      scope: 'guild',
      max: MAX_WEBHOOKS_PER_GUILD,
    });
  }
}

/** Only text channels of a server have webhooks: not voice ones (their chat), nor categories. */
export function assertWebhookChannel(channel: typeof schema.channels.$inferSelect): void {
  if (channel.type !== 'text') {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      channelId: 'Webhooks only go in text channels.',
    });
  }
}

/** Tells whoever sees the channel that its webhooks changed (nothing secret travels). */
export async function announceWebhooks(guildId: bigint, channelId: bigint): Promise<void> {
  await publishToGuild(guildId, GatewayEvent.WEBHOOKS_UPDATE, {
    guildId: guildId.toString(),
    channelId: channelId.toString(),
  });
}

export async function createWebhook(input: {
  readonly guildId: bigint;
  readonly channelId: bigint;
  readonly creatorId: bigint;
  readonly name: string;
  /** Chosen beforehand when the avatar is stored first, under the webhook's id (a bot's, 0.0.28). */
  readonly id?: bigint | undefined;
  /** That avatar, already checked and in its place (`storeWebhookAvatar`). */
  readonly avatarKey?: string | undefined;
  /** `X-Audit-Log-Reason` (a bot's). */
  readonly reason?: string | null | undefined;
}): Promise<WebhookRow> {
  const id = input.id ?? generate();
  const token = generateWebhookToken();
  const row = await db.transaction(async (tx) => {
    await assertRoom(tx, input.guildId, input.channelId);
    const [inserted] = await tx
      .insert(schema.webhooks)
      .values({
        id,
        guildId: input.guildId,
        channelId: input.channelId,
        creatorId: input.creatorId,
        name: input.name,
        avatarKey: input.avatarKey ?? null,
        tokenEncrypted: encryptWebhookToken(token, id, keyring),
      })
      .returning();
    return inserted;
  });
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  await audit({
    guildId: input.guildId,
    actorId: input.creatorId,
    action: 'webhook_create',
    targetId: id,
    ...withReason(
      {
        name: { before: null, after: row.name },
        channelId: { before: null, after: row.channelId.toString() },
        ...(row.avatarKey === null ? {} : { avatar: { before: false, after: true } }),
      },
      input.reason,
    ),
  });
  await announceWebhooks(input.guildId, input.channelId);
  return row;
}

/**
 * Edits a webhook: its name, its channel (with room there: the caps are checked with the rows
 * locked), whether it can mention `@everyone`, and removing its avatar. The route already
 * checked the permissions (in both channels when moving it, `MENTION_EVERYONE` to turn it on).
 * `actorId` null: someone with its URL (Discord's `PATCH /webhooks/{id}/{token}`, 0.0.28), who has
 * no account to name in the audit log.
 */
export async function updateWebhook(
  row: WebhookRow,
  input: UpdateWebhookInput,
  actorId: bigint | null,
  options: {
    /** A new avatar already checked and in its place (a bot's data URI, 0.0.28). */
    readonly avatarKey?: string | undefined;
    /** `X-Audit-Log-Reason` (a bot's). */
    readonly reason?: string | null | undefined;
  } = {},
): Promise<WebhookRow> {
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  const set: Partial<typeof schema.webhooks.$inferInsert> = {};
  if (input.name !== undefined && input.name !== row.name) {
    set.name = input.name;
    changes['name'] = { before: row.name, after: input.name };
  }
  const moveTo =
    input.channelId === undefined || BigInt(input.channelId) === row.channelId
      ? null
      : BigInt(input.channelId);
  if (moveTo !== null) {
    set.channelId = moveTo;
    changes['channelId'] = { before: row.channelId.toString(), after: moveTo.toString() };
  }
  if (
    input.canMentionEveryone !== undefined &&
    input.canMentionEveryone !== row.canMentionEveryone
  ) {
    set.canMentionEveryone = input.canMentionEveryone;
    changes['canMentionEveryone'] = {
      before: row.canMentionEveryone,
      after: input.canMentionEveryone,
    };
  }
  if (options.avatarKey !== undefined) {
    // The old file stays: the messages it already published keep painting with it.
    set.avatarKey = options.avatarKey;
    changes['avatar'] = { before: row.avatarKey !== null, after: true };
  } else if (input.avatar === null && row.avatarKey !== null) {
    set.avatarKey = null;
    changes['avatar'] = { before: true, after: false };
  }
  if (Object.keys(set).length === 0) return row;

  const updated = await db.transaction(async (tx) => {
    if (moveTo !== null) await assertRoom(tx, row.guildId, moveTo);
    const [result] = await tx
      .update(schema.webhooks)
      .set(set)
      .where(eq(schema.webhooks.id, row.id))
      .returning();
    return result;
  });
  if (!updated) throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
  await audit({
    guildId: row.guildId,
    actorId,
    action: 'webhook_update',
    targetId: row.id,
    ...withReason(changes, options.reason),
  });
  await announceWebhooks(row.guildId, row.channelId);
  if (moveTo !== null) await announceWebhooks(row.guildId, moveTo);
  return updated;
}

/** Sets the avatar already checked and promoted (`confirmWebhookAvatarUpload`). */
export async function setWebhookAvatar(
  row: WebhookRow,
  avatarKey: string,
  actorId: bigint,
): Promise<WebhookRow> {
  const [updated] = await db
    .update(schema.webhooks)
    .set({ avatarKey })
    .where(eq(schema.webhooks.id, row.id))
    .returning();
  if (!updated) throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
  // The old file stays: the messages it already published keep painting with it.
  await audit({
    guildId: row.guildId,
    actorId,
    action: 'webhook_update',
    targetId: row.id,
    changes: { avatar: { before: row.avatarKey !== null, after: true } },
  });
  await announceWebhooks(row.guildId, row.channelId);
  return updated;
}

/** A new token: the old URL stops working right away. */
export async function regenerateWebhookToken(
  row: WebhookRow,
  actorId: bigint,
): Promise<WebhookRow> {
  const token = generateWebhookToken();
  const [updated] = await db
    .update(schema.webhooks)
    .set({ tokenEncrypted: encryptWebhookToken(token, row.id, keyring) })
    .where(eq(schema.webhooks.id, row.id))
    .returning();
  if (!updated) throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
  await audit({
    guildId: row.guildId,
    actorId,
    action: 'webhook_update',
    targetId: row.id,
    changes: { tokenRegenerated: { before: false, after: true } },
  });
  await announceWebhooks(row.guildId, row.channelId);
  return updated;
}

/**
 * Deletes a webhook: its URL stops working, and what it published stays, painted as it was
 * (docs/02). `actorId` null: the staff removed it (their log is the staff's, not the server's),
 * unless `byToken`: someone with its URL deleted it (Discord's `DELETE /webhooks/{id}/{token}`,
 * 0.0.28), which goes to the server's log without an actor.
 */
export async function deleteWebhook(
  row: WebhookRow,
  actorId: bigint | null,
  options: AuditReason & { readonly byToken?: boolean } = {},
): Promise<void> {
  const deleted = await db
    .delete(schema.webhooks)
    .where(eq(schema.webhooks.id, row.id))
    .returning({ id: schema.webhooks.id });
  if (deleted.length === 0) throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
  if (actorId !== null || options.byToken === true) {
    await audit({
      guildId: row.guildId,
      actorId,
      action: 'webhook_delete',
      targetId: row.id,
      ...withReason(
        {
          name: { before: row.name, after: null },
          channelId: { before: row.channelId.toString(), after: null },
        },
        options.reason,
      ),
    });
  }
  await announceWebhooks(row.guildId, row.channelId);
}

/**
 * The webhook a URL points to, or null: it doesn't exist, the token isn't its own (compared
 * in constant time) or its server is suspended. Whoever calls answers the same 404 for all
 * three. By the primary key, one query.
 */
export async function findByToken(id: string, token: string): Promise<WebhookRow | null> {
  if (!/^\d{1,20}$/.test(id) || !looksLikeWebhookToken(token)) return null;
  // The internal id (the URLs handed out before 0.0.25) or the compatible one (docs/12, 11.1).
  const webhookId = fromAnyId(BigInt(id));
  if (webhookId === null) return null;
  const [row] = await db
    .select()
    .from(schema.webhooks)
    .where(eq(schema.webhooks.id, webhookId))
    .limit(1);
  if (!row) return null;
  const stored = webhookTokenOf(row);
  if (stored === null || !webhookTokenMatches(stored, token)) return null;
  if (await isGuildSuspended(row.guildId)) return null;
  return row;
}

/** The channel a webhook publishes to (its row), or null if it no longer is a text channel. */
export async function webhookChannel(
  row: WebhookRow,
): Promise<typeof schema.channels.$inferSelect | null> {
  const [channel] = await db
    .select()
    .from(schema.channels)
    .where(and(eq(schema.channels.id, row.channelId), eq(schema.channels.guildId, row.guildId)))
    .limit(1);
  return channel?.type === 'text' ? channel : null;
}

/**
 * The thread a webhook's `?thread_id=` names (docs/02, webhooks in threads): one of its own
 * channel's threads. Anything else (a thread of another channel, a channel that isn't a thread,
 * an id that doesn't exist) is "unknown channel", as in Discord, without telling which. By the
 * primary key of `channels`.
 */
export async function webhookThread(
  row: WebhookRow,
  threadId: bigint,
): Promise<typeof schema.channels.$inferSelect> {
  const [thread] = await db
    .select()
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.id, threadId),
        eq(schema.channels.type, 'thread'),
        eq(schema.channels.parentId, row.channelId),
        eq(schema.channels.guildId, row.guildId),
      ),
    )
    .limit(1);
  if (!thread) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  return thread;
}

/** For the data export (GDPR): the webhooks someone created, without their token. */
export async function webhooksCreatedBy(userId: bigint) {
  return db
    .select({
      id: schema.webhooks.id,
      name: schema.webhooks.name,
      guildId: schema.webhooks.guildId,
      guildName: schema.guilds.name,
      channelId: schema.webhooks.channelId,
      channelName: schema.channels.name,
      createdAt: schema.webhooks.createdAt,
    })
    .from(schema.webhooks)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.webhooks.guildId))
    .innerJoin(schema.channels, eq(schema.channels.id, schema.webhooks.channelId))
    .where(eq(schema.webhooks.creatorId, userId))
    .orderBy(asc(schema.webhooks.id))
    .limit(1000);
}
