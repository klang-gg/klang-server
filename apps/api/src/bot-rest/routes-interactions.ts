/**
 * `/api/v10`: answering an interaction (Klang 0.0.26, U6; docs/12, 6.4): the callback. Like
 * Discord, without `Authorization`: the interaction's token in the URL authenticates it (the
 * plugin lets this route through, plugin.ts), and it doesn't spend the bot's global limit. A
 * wrong id or token spends the IP's (`globalIp`) and gets Discord's `10062`. The rest is
 * `respondToInteraction` (interaction-responses.ts), which U5 shares.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { receiveBody } from '../attachment-uploads.js';
import {
  interactionByIdAndToken,
  respondToInteraction,
  UNKNOWN_INTERACTION,
} from '../interaction-responses.js';
import { ipSubject } from '../ip.js';

import { BOT_BUCKETS, enforceGlobal } from './limits.js';
import { BotApiResponseError } from './plugin.js';
import {
  answerUploadPolicy,
  attachmentRequestsOf,
  editChanges,
  namedUploads,
  withOwnAttachmentMedia,
} from './uploads.js';

/** The callback's path under each prefix (plugin.ts lets it through without a token). */
export const INTERACTION_CALLBACK_ROUTE = '/interactions/:interactionId/:interactionToken/callback';

const callbackParams = z.object({
  interactionId: z.string().max(32),
  interactionToken: z.string().max(200),
});

/**
 * `?with_response=`: discord.js sends `true` or `false`; discord.py, `1`. Anything else is the
 * default (`false`), as a query Discord doesn't know.
 */
const callbackQuery = z.object({
  with_response: z
    .string()
    .optional()
    .transform((value) => value === 'true' || value === '1' || value === 'True'),
});

export function registerInteractionRoutes(app: FastifyInstance): void {
  app.post(INTERACTION_CALLBACK_ROUTE, async (request, reply) => {
    const params = callbackParams.safeParse(request.params);
    const record = params.success
      ? await interactionByIdAndToken(params.data.interactionId, params.data.interactionToken)
      : null;
    if (record === null) {
      await enforceGlobal(BOT_BUCKETS.globalIp, ipSubject(request));
      throw new BotApiResponseError(UNKNOWN_INTERACTION);
    }
    const query = callbackQuery.safeParse(request.query);
    // A form with files (0.0.27, U7): the message's, with the channel's plan limits.
    const upload = {
      uploader: `bot:${record.applicationId}`,
      policy: answerUploadPolicy(record),
      reply,
    };
    const received = await receiveBody(request, upload);
    const raw = received.body as { data?: unknown } | null | undefined;
    // A Klang attachment URL in the components: a 4 is a new message (none of its own); a 7 keeps
    // only what the component's message keeps, which its edit checks (`editedMessage`).
    const data = await withOwnAttachmentMedia(raw?.data, () => []);
    const body = raw === null || raw === undefined || data === raw.data ? raw : { ...raw, data };
    const requests = attachmentRequestsOf(data);
    const newAttachments = namedUploads(received.uploads, received.files, requests);
    const answer = await respondToInteraction(record, body, {
      withResponse: query.success && query.data.with_response,
      log: request.log,
      newAttachments,
      // A 7 (updating the component's message): the files it keeps and the new ones.
      attachments: editChanges(requests, received.files, newAttachments),
    });
    return reply.status(answer.status).send(answer.body);
  });
}
