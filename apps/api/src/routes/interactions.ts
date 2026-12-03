/**
 * The bots' commands for people (Klang 0.0.26, U3; docs/12, 12.4; docs/09): what someone can use
 * in a channel and using one; from 0.0.27 (U3), pressing a bot's component and sending its modal.
 * The rest of an interaction (the bot's answer, "thinking…", the ephemeral messages, the modal,
 * the timeout) arrives through the gateway (docs/03, "Comandos e interacciones").
 */
import { interactionRequestSchema, snowflakeSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  createComponentInteraction,
  createModalSubmitInteraction,
} from '../component-interactions.js';
import { channelCommands, createInteraction } from '../interactions.js';
import { acceptLanguageOf, localeOf } from '../locale.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const channelParams = z.object({ channelId: snowflakeSchema });

/** Each kind of interaction, its own bucket per person (docs/01). */
const BUCKET_BY_KIND = {
  command: BUCKETS.interaction,
  autocomplete: BUCKETS.interactionAutocomplete,
  component: BUCKETS.interactionComponent,
  modal_submit: BUCKETS.interactionModalSubmit,
} as const;

export function registerInteractionRoutes(app: FastifyInstance): void {
  /**
   * The commands this person can use in this channel (every type), in their language: the
   * picker's and right click › Apps' list. Seeing the channel is enough to ask; what's listed is
   * what passes `canUseCommand` and whose bot sees the channel. 60 a minute per person.
   */
  app.get('/api/v1/channels/:channelId/commands', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    await enforce(BUCKETS.channelCommands, session.userId.toString(), reply);
    const language = await localeOf(session.userId, acceptLanguageOf(request.headers));
    return channelCommands(BigInt(channelId), session.userId, language);
  });

  /**
   * Uses a command, asks for suggestions while an option is typed, presses a bot's component or
   * sends its modal (`kind`; the last two from 0.0.27). Answers the interaction's id at once
   * (201); what follows comes through the gateway. Per person, every 10 s: 10 commands, 30
   * autocompletes, 20 components and 5 modals.
   */
  app.post('/api/v1/interactions', async (request, reply) => {
    const session = await requireSession(request);
    const body = interactionRequestSchema.parse(request.body);
    await enforce(BUCKET_BY_KIND[body.kind], session.userId.toString(), reply);
    const common = {
      userId: session.userId,
      acceptLanguage: acceptLanguageOf(request.headers),
      log: request.log,
    };
    const created =
      body.kind === 'component'
        ? await createComponentInteraction({ ...common, body })
        : body.kind === 'modal_submit'
          ? await createModalSubmitInteraction({ ...common, body })
          : await createInteraction({ ...common, body });
    return reply.status(201).send({ id: created.id });
  });
}
