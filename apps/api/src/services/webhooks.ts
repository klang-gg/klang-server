/**
 * Managing incoming webhooks, with an explicit actor (docs/12, 12.2; docs/02, incoming webhooks).
 * Taken out of the `/api/v1` handlers (routes/webhooks.ts) without changing what they do (0.0.28,
 * U6), so a bot (`/api/v10`) goes through the same permission (`MANAGE_WEBHOOKS` in the webhook's
 * channel, and in the destination when moving it; `MENTION_EVERYONE` to let it mention
 * `@everyone`), the same bucket (`webhook-manage`), the same caps (15 per channel, 50 per server,
 * counted with the rows locked), the same audit rows and the same `WEBHOOKS_UPDATE`.
 *
 * What's only a bot's: the **reason** (`X-Audit-Log-Reason`) in the audit rows, and an avatar
 * that comes as bytes (Discord's data URI) instead of going up to a presigned URL: it's written to
 * the same `pending/` key and checked and promoted like the app's (`storeWebhookAvatar`).
 */
import { ErrorCode, Permission, generate, type UpdateWebhookInput } from '@klang/shared';

import { storeWebhookAvatar } from '../avatars.js';
import { ApiError } from '../errors.js';
import {
  assertPermission,
  requireChannelAccess,
  requireGuildMembership,
  type ChannelAccess,
} from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { deleteObject } from '../storage.js';
import {
  assertWebhookChannel,
  channelWebhookRows,
  createWebhook,
  deleteWebhook,
  guildWebhookRows,
  requireWebhook,
  updateWebhook,
  type WebhookRow,
} from '../webhooks.js';

import type { Actor, ServiceContext } from './actor.js';
import type { AuditReason } from './audit-reason.js';

/**
 * `MANAGE_WEBHOOKS` in a server's channel, against Postgres (not the conversation cache): it's
 * what decides who reads a URL. Whoever can't see the channel gets "unknown channel".
 */
export async function requireWebhookManage(
  actor: Actor,
  channelId: bigint,
): Promise<ChannelAccess> {
  const access = assertPermission(
    await requireChannelAccess(channelId, actor.userId),
    Permission.MANAGE_WEBHOOKS,
  );
  if (access.guildType !== 'server') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  return access;
}

/**
 * The webhook and the actor's access to its channel. If they can't see its channel, the webhook
 * doesn't exist for them: `UNKNOWN_WEBHOOK`, not "unknown channel".
 */
export async function manageableWebhook(
  actor: Actor,
  webhookId: bigint,
): Promise<{ row: WebhookRow; access: ChannelAccess }> {
  const row = await requireWebhook(webhookId);
  try {
    return { row, access: await requireWebhookManage(actor, row.channelId) };
  } catch (error) {
    if (error instanceof ApiError && error.code === ErrorCode.UNKNOWN_CHANNEL) {
      throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
    }
    throw error;
  }
}

/** A channel's webhooks (oldest first), with the permission there. */
export async function listChannelWebhooksAs(
  actor: Actor,
  channelId: bigint,
): Promise<WebhookRow[]> {
  await requireWebhookManage(actor, channelId);
  return channelWebhookRows(channelId);
}

/** A server's webhooks, only in the channels where the actor has `MANAGE_WEBHOOKS`. */
export async function listGuildWebhooksAs(actor: Actor, guildId: bigint): Promise<WebhookRow[]> {
  const access = await requireGuildMembership(guildId, actor.userId);
  return guildWebhookRows(guildId, access);
}

/**
 * Creates a webhook in a text channel. With `avatar` (a bot's bytes), the image is checked and
 * stored first, under the new webhook's id; if the webhook can't be created after all (a cap),
 * the image goes.
 */
export async function createWebhookAs(
  actor: Actor,
  channelId: bigint,
  input: { readonly name: string; readonly avatar?: Uint8Array | undefined },
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<WebhookRow> {
  const access = await requireWebhookManage(actor, channelId);
  assertWebhookChannel(access.channel);
  await ctx.rateLimit(BUCKETS.webhookManage, actor.userId.toString());
  const id = generate();
  const avatarKey =
    input.avatar === undefined ? undefined : await storeWebhookAvatar(id, input.avatar);
  try {
    return await createWebhook({
      id,
      guildId: access.guildId,
      channelId,
      creatorId: actor.userId,
      name: input.name,
      avatarKey,
      reason: options.reason,
    });
  } catch (error) {
    if (avatarKey !== undefined) await deleteObject(avatarKey).catch(() => undefined);
    throw error;
  }
}

/**
 * Edits a webhook: its name, its channel (`MANAGE_WEBHOOKS` there too, a text channel of the same
 * server), whether it can mention `@everyone` (`MENTION_EVERYONE` where it will publish: to turn it
 * on, and to take a webhook that has it to another channel), removing its avatar and, a bot's,
 * setting one from bytes.
 */
export async function updateWebhookAs(
  actor: Actor,
  webhookId: bigint,
  input: UpdateWebhookInput & { readonly avatarImage?: Uint8Array | undefined },
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<WebhookRow> {
  const { row, access } = await manageableWebhook(actor, webhookId);
  let target = access;
  if (input.channelId !== undefined && BigInt(input.channelId) !== row.channelId) {
    target = await requireWebhookManage(actor, BigInt(input.channelId));
    if (target.guildId !== row.guildId) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    assertWebhookChannel(target.channel);
  }
  const mentionsEveryone = input.canMentionEveryone ?? row.canMentionEveryone;
  const turningOn = input.canMentionEveryone === true && !row.canMentionEveryone;
  if (mentionsEveryone && (turningOn || target !== access)) {
    assertPermission(target, Permission.MENTION_EVERYONE);
  }
  await ctx.rateLimit(BUCKETS.webhookManage, actor.userId.toString());
  const avatarKey =
    input.avatarImage === undefined
      ? undefined
      : await storeWebhookAvatar(row.id, input.avatarImage);
  return updateWebhook(row, input, actor.userId, { avatarKey, reason: options.reason });
}

/**
 * Edits a webhook with its own token (Discord's `PATCH /webhooks/{id}/{token}`, 0.0.28): only its
 * name and its avatar, as Discord. The token was already checked (`findByToken`) and the route
 * spent the webhook's bucket. In the audit log without an actor: whoever has the URL has no
 * account.
 */
export async function updateWebhookWithToken(
  row: WebhookRow,
  input: {
    readonly name?: string | undefined;
    readonly avatar?: null | undefined;
    readonly avatarImage?: Uint8Array | undefined;
  },
  options: AuditReason = {},
): Promise<WebhookRow> {
  const avatarKey =
    input.avatarImage === undefined
      ? undefined
      : await storeWebhookAvatar(row.id, input.avatarImage);
  return updateWebhook(
    row,
    {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.avatar === null ? { avatar: null } : {}),
    },
    null,
    { avatarKey, reason: options.reason },
  );
}

/** Deletes a webhook with its own token (Discord's `DELETE /webhooks/{id}/{token}`, 0.0.28). */
export async function deleteWebhookWithToken(
  row: WebhookRow,
  options: AuditReason = {},
): Promise<void> {
  await deleteWebhook(row, null, { ...options, byToken: true });
}

/** Deletes a webhook: its URL stops working; what it published stays. */
export async function deleteWebhookAs(
  actor: Actor,
  webhookId: bigint,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<void> {
  const { row } = await manageableWebhook(actor, webhookId);
  await ctx.rateLimit(BUCKETS.webhookManage, actor.userId.toString());
  await deleteWebhook(row, actor.userId, options);
}
