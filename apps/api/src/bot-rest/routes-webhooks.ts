/**
 * `/api/v10`: managing incoming webhooks with the bot's token (Klang 0.0.28, U6; docs/12, 7 and
 * C.8). Every action goes through the webhook services (services/webhooks.ts) with the bot as the
 * actor: `MANAGE_WEBHOOKS` in the channel (Discord's bit 29, Klang's 31), the `webhook-manage`
 * bucket, the caps (15 per channel, `30007`; 50 per server), the audit rows with
 * `X-Audit-Log-Reason`, and `WEBHOOKS_UPDATE`, which the bot gateway sends on.
 *
 * Executing a webhook and the routes with its token (`/webhooks/{id}/{token}…`) live with the
 * webhooks (routes/webhooks.ts), outside this plugin: they need no bot.
 *
 * What goes out is Discord's webhook object (`toApiWebhook`), with its token and its URL, which
 * whoever manages it reads again, as in Discord. A webhook in a channel the bot can't see is
 * `10015`, not "unknown channel".
 */
import {
  WEBHOOK_BODY_MAX_BYTES,
  apiIdSchema,
  auditLogReasonOf,
  createWebhookBodySchema,
  modifyWebhookBodySchema,
  toApiWebhook,
} from '@klang/bot-api';
import { Permission } from '@klang/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { requireGuildPermission } from '../permissions.js';
import {
  createWebhookAs,
  deleteWebhookAs,
  listChannelWebhooksAs,
  listGuildWebhooksAs,
  manageableWebhook,
  updateWebhookAs,
} from '../services/webhooks.js';
import { serializeWebhooks, webhookTokenOf, type WebhookRow } from '../webhooks.js';

import { botActor, botContext, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { apiInput } from './plugin.js';

const channelParams = z.object({ channelId: apiIdSchema });
const guildParams = z.object({ id: apiIdSchema });
const webhookParams = z.object({ webhookId: apiIdSchema });

function reasonOf(request: FastifyRequest): string | null {
  return auditLogReasonOf(request.headers['x-audit-log-reason']);
}

/** Webhooks as a bot reads them: their creators in one query, a token that can't be read left out. */
async function toApiWebhooks(rows: readonly WebhookRow[]) {
  const byId = new Map(rows.map((row) => [row.id.toString(), row]));
  return (await serializeWebhooks(rows)).map((webhook) => {
    const row = byId.get(webhook.id);
    const token = row === undefined ? null : webhookTokenOf(row);
    return toApiWebhook({
      id: webhook.id,
      guildId: webhook.guildId,
      channelId: webhook.channelId,
      name: webhook.name,
      avatarUrl: webhook.avatarUrl,
      creator: webhook.creator,
      token,
      url: token === null ? null : webhook.url,
    });
  });
}

async function toApiWebhookOf(row: WebhookRow) {
  const [webhook] = await toApiWebhooks([row]);
  return webhook ?? null;
}

/** Discord's image data → its bytes (the API checks what they really are). */
function avatarBytes(avatar: string): Buffer {
  return Buffer.from(avatar, 'base64');
}

export function registerWebhookManagementRoutes(app: FastifyInstance): void {
  /** A channel's webhooks: `MANAGE_WEBHOOKS` there. */
  app.get('/channels/:channelId/webhooks', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.webhooks);
    return toApiWebhooks(await listChannelWebhooksAs(botActor(request), BigInt(channelId)));
  });

  /**
   * A server's webhooks: `MANAGE_WEBHOOKS` in the server, as Discord asks, and then only those of
   * the channels where the bot has it (an overwrite can take it away in one).
   */
  app.get('/guilds/:id/webhooks', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.webhooks);
    const actor = botActor(request);
    await requireGuildPermission(BigInt(id), actor.userId, Permission.MANAGE_WEBHOOKS);
    return toApiWebhooks(await listGuildWebhooksAs(actor, BigInt(id)));
  });

  /** Creating one: its name and, optionally, its avatar as Discord's image data. */
  app.post(
    '/channels/:channelId/webhooks',
    { bodyLimit: WEBHOOK_BODY_MAX_BYTES },
    async (request, reply) => {
      const { channelId } = apiInput(channelParams, request.params);
      const body = apiInput(createWebhookBodySchema, request.body ?? {});
      const row = await createWebhookAs(
        botActor(request),
        BigInt(channelId),
        {
          name: body.name,
          ...(body.avatar == null ? {} : { avatar: avatarBytes(body.avatar) }),
        },
        botContext(request, reply),
        { reason: reasonOf(request) },
      );
      return reply.status(200).send(await toApiWebhookOf(row));
    },
  );

  /** One webhook, with its token: `MANAGE_WEBHOOKS` in its channel. */
  app.get('/webhooks/:webhookId', async (request, reply) => {
    const { webhookId } = apiInput(webhookParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.webhooks);
    const { row } = await manageableWebhook(botActor(request), BigInt(webhookId));
    return toApiWebhookOf(row);
  });

  /**
   * Changing its name, its avatar (`null` removes it) or its channel (one of the same server where
   * the bot has `MANAGE_WEBHOOKS` too). Nothing sent: the webhook, as it is.
   */
  app.patch(
    '/webhooks/:webhookId',
    { bodyLimit: WEBHOOK_BODY_MAX_BYTES },
    async (request, reply) => {
      const { webhookId } = apiInput(webhookParams, request.params);
      const body = apiInput(modifyWebhookBodySchema, request.body ?? {});
      const row = await updateWebhookAs(
        botActor(request),
        BigInt(webhookId),
        {
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.channel_id === undefined ? {} : { channelId: body.channel_id }),
          ...(body.avatar === null ? { avatar: null } : {}),
          ...(typeof body.avatar === 'string' ? { avatarImage: avatarBytes(body.avatar) } : {}),
        },
        botContext(request, reply),
        { reason: reasonOf(request) },
      );
      return toApiWebhookOf(row);
    },
  );

  /** Deleting it: its URL stops working, what it published stays. 204. */
  app.delete('/webhooks/:webhookId', async (request, reply) => {
    const { webhookId } = apiInput(webhookParams, request.params);
    await deleteWebhookAs(botActor(request), BigInt(webhookId), botContext(request, reply), {
      reason: reasonOf(request),
    });
    return reply.status(204).send();
  });
}
