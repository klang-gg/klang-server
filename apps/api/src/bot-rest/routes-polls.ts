/**
 * `/api/v10`: a poll's routes (Klang 0.0.27, U12; docs/12, 12.9, "El bloque 6"). Sending one goes
 * with its message (`POST /channels/{id}/messages` with `poll`, routes-channels.ts). Here, who voted
 * an answer and closing it early, through the poll services (services/polls.ts) with the bot as the
 * actor: seeing the channel, and only its own poll to close it.
 */
import { apiIdSchema, pollVotersQuerySchema, toApiPollVoters, toApiUser } from '@klang/bot-api';
import { POLL_MAX_ANSWERS } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { getMessageAs } from '../services/messages.js';
import { endPollAs, pollVotersAs } from '../services/polls.js';

import { botActor, botContext } from './context.js';
import { toBotMessage } from './messages.js';
import { apiInput } from './plugin.js';
import { readerOf } from './routes-channels.js';

const pollParams = z.object({ channelId: apiIdSchema, messageId: apiIdSchema });
const answerParams = pollParams.extend({
  answerId: z.coerce.number().int().min(1).max(POLL_MAX_ANSWERS),
});

export function registerPollRoutes(app: FastifyInstance): void {
  /** Who voted an answer: `{ users }`, by id after `after`, up to 100 (25 by default). */
  app.get('/channels/:channelId/polls/:messageId/answers/:answerId', async (request, reply) => {
    const { channelId, messageId, answerId } = apiInput(answerParams, request.params);
    const query = apiInput(pollVotersQuerySchema, request.query);
    const users = await pollVotersAs(
      botActor(request),
      BigInt(channelId),
      BigInt(messageId),
      {
        answerId,
        after: query.after === undefined ? undefined : BigInt(query.after),
        limit: query.limit,
      },
      botContext(request, reply),
    );
    return toApiPollVoters(users.map((user) => toApiUser(user)));
  });

  /**
   * Closing its own poll now: the message as it ends up (Discord answers with it). An already
   * closed one is the same answer, without another notice.
   */
  app.post('/channels/:channelId/polls/:messageId/expire', async (request, reply) => {
    const { channelId, messageId } = apiInput(pollParams, request.params);
    const actor = botActor(request);
    const id = BigInt(channelId);
    await endPollAs(actor, id, BigInt(messageId), botContext(request, reply));
    const message = await getMessageAs(actor, id, BigInt(messageId));
    return toBotMessage(await readerOf(request, id), message);
  });
}
