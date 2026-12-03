/**
 * `/api/v10`: a channel's pinned messages (Klang 0.0.27, U12; docs/12, 12.9, "El bloque 6"). The
 * paginated list Discord uses since 2025 (`/channels/{id}/messages/pins`) and the old one
 * (`/channels/{id}/pins`, a plain array), which libraries still call. Pinning and unpinning go
 * through the pin services (services/pins.ts) with the bot as the actor: `PIN_MESSAGES` in the
 * channel (Discord's bit 51, or the old `MANAGE_MESSAGES`, which Klang translates to both), the
 * cap of 50 (`30003`), the notice and `CHANNEL_PINS_UPDATE`, as for a person.
 */
import {
  apiIdSchema,
  isVisibleToBots,
  listPinsQuerySchema,
  pinsPage,
  toApiPinsPage,
} from '@klang/bot-api';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { listPinsAs, pinMessageAs, unpinMessageAs } from '../services/pins.js';

import { botActor, botContext, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { toBotMessages } from './messages.js';
import { apiInput } from './plugin.js';
import { readerOf } from './routes-channels.js';

const channelParams = z.object({ channelId: apiIdSchema });
const pinParams = channelParams.extend({ messageId: apiIdSchema });

/** `PUT`: 204 whether it was pinned now or already (as Discord). */
async function pin(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const { channelId, messageId } = apiInput(pinParams, request.params);
  await pinMessageAs(
    botActor(request),
    BigInt(channelId),
    BigInt(messageId),
    botContext(request, reply),
  );
  return reply.status(204).send();
}

/** `DELETE`: 204 whether it was pinned or not. Klang doesn't log pins: the reason goes nowhere. */
async function unpin(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const { channelId, messageId } = apiInput(pinParams, request.params);
  await unpinMessageAs(
    botActor(request),
    BigInt(channelId),
    BigInt(messageId),
    botContext(request, reply),
  );
  return reply.status(204).send();
}

export function registerPinRoutes(app: FastifyInstance): void {
  /** The new list: `{ items: [{ pinned_at, message }], has_more }`, `before` an instant. */
  app.get('/channels/:channelId/messages/pins', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const query = apiInput(listPinsQuerySchema, request.query);
    await spendRead(request, reply, READ_BUCKETS.messages);
    const id = BigInt(channelId);
    const page = pinsPage((await listPinsAs(botActor(request), id)).filter(isVisibleToBots), query);
    // In the same order: `toBotMessages` only drops what bots can't see, already left out.
    const messages = await toBotMessages(await readerOf(request, id), page.items);
    return toApiPinsPage(
      messages.map((message, index) => ({
        pinned_at: page.items[index]?.pinnedAt ?? '',
        message,
      })),
      page.hasMore,
    );
  });

  /** The old list (deprecated by Discord in 2025, still used): every pin, newest first. */
  app.get('/channels/:channelId/pins', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.messages);
    const id = BigInt(channelId);
    return toBotMessages(await readerOf(request, id), await listPinsAs(botActor(request), id));
  });

  app.put('/channels/:channelId/messages/pins/:messageId', pin);
  app.delete('/channels/:channelId/messages/pins/:messageId', unpin);
  app.put('/channels/:channelId/pins/:messageId', pin);
  app.delete('/channels/:channelId/pins/:messageId', unpin);
}
