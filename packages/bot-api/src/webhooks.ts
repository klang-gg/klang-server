/**
 * Managing incoming webhooks through `/api/v10` (Klang 0.0.28, U6; docs/12, 7 and C.8): what a bot
 * sends, validated, and the webhook object it reads back.
 *
 * - **The name**: Klang's rules (1-80 characters, never `everyone`, `here` nor anything that reads
 *   as "klang"), which take the place of Discord's.
 * - **The avatar**: Discord's image data (`data:image/png;base64,…`), up to
 *   `WEBHOOK_AVATAR_DATA_MAX_BYTES`; the API checks its real type on the bytes. `null` removes it.
 * - **The object**: type 1 (incoming), with its token and its URL, which whoever manages the
 *   webhook can read again, as in Discord. `application_id` is always `null` (Klang's webhooks
 *   belong to no application), and `user` is who created it.
 */
import { webhookNameSchema } from '@klang/shared';
import type { APIWebhook } from 'discord-api-types/v10';
import { z } from 'zod';

import { imageHash } from './cdn.js';
import { imageDataSchema } from './expressions.js';
import { compatId } from './ids.js';
import { apiIdSchema } from './schemas.js';
import { toApiUser, type UserSource } from './users.js';

/**
 * The most a webhook's avatar may weigh when a bot sends it in the JSON. Less than the app's 8 MB
 * (an upload with a presigned URL): this one travels inside the request, which the API reads
 * whole.
 */
export const WEBHOOK_AVATAR_DATA_MAX_BYTES = 1024 * 1024;

/** The body a route that takes such an avatar accepts: its base64 and the rest of the JSON. */
export const WEBHOOK_BODY_MAX_BYTES = 2 * 1024 * 1024;

const avatarSchema = imageDataSchema(WEBHOOK_AVATAR_DATA_MAX_BYTES);

/** `POST /channels/{id}/webhooks`: a name and, optionally, its avatar. */
export const createWebhookBodySchema = z.object({
  name: webhookNameSchema,
  avatar: avatarSchema.nullish(),
});

/**
 * `PATCH /webhooks/{id}`: its name, its avatar (`null` removes it) and the channel it publishes to
 * (one of the same server). What isn't sent stays.
 */
export const modifyWebhookBodySchema = z.object({
  name: webhookNameSchema.optional(),
  avatar: avatarSchema.nullish(),
  channel_id: apiIdSchema.optional(),
});

/** What a webhook is made from: Klang's row as the API reads it, ids as text. */
export interface WebhookSource {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  /** Who created it (null if that account is gone). */
  readonly creator: UserSource | null;
  /** Its token and its URL: null if the stored token can't be read (it's then left out). */
  readonly token: string | null;
  readonly url: string | null;
}

/** A webhook as `/api/v10` gives it to whoever manages it. */
export function toApiWebhook(webhook: WebhookSource): APIWebhook {
  const out: APIWebhook = {
    id: compatId(webhook.id),
    type: 1,
    guild_id: compatId(webhook.guildId),
    channel_id: compatId(webhook.channelId),
    name: webhook.name,
    avatar: imageHash(webhook.avatarUrl),
    application_id: null,
  };
  if (webhook.creator !== null) out.user = toApiUser(webhook.creator);
  if (webhook.token !== null) out.token = webhook.token;
  if (webhook.url !== null) out.url = webhook.url;
  return out;
}

/** `WEBHOOKS_UPDATE` (`GUILD_WEBHOOKS`): only where they changed, nothing secret. */
export function toApiWebhooksUpdateEvent(data: {
  readonly guildId: string;
  readonly channelId: string;
}): { guild_id: string; channel_id: string } {
  return { guild_id: compatId(data.guildId), channel_id: compatId(data.channelId) };
}

/**
 * `PATCH /webhooks/{id}/{token}`: with the webhook's own token, only its name and its avatar, as
 * Discord (`channel_id` needs a bot, and is ignored here).
 */
export const modifyWebhookWithTokenBodySchema = modifyWebhookBodySchema.omit({ channel_id: true });
