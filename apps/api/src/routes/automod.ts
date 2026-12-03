/**
 * A server's AutoMod routes (docs/02, AutoMod; docs/09).
 *
 * They all require `MANAGE_GUILD` (docs/04) and that the guild is a server. The rules don't
 * travel through the people's gateway: Server Settings › AutoMod asks for them when opened, like
 * the emoji list with its author. Each change goes in the audit log and drops the compiled rules
 * in every API (automod/rules.ts). The actions live in services/automod.ts, shared with
 * `/api/v10` (0.0.27), which also tells the server's bots.
 *
 * The `changes` keys (`regla`, `antes`, `despues`) are stored (`audit_log.changes`): see the
 * notes.
 */
import { updateAutomodRuleSchema, automodRuleInputSchema, snowflakeSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { requestContext, userActor } from '../services/actor.js';
import { createRuleAs, deleteRuleAs, listRulesAs, updateRuleAs } from '../services/automod.js';
import { requireSession } from '../session.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const ruleParams = guildParams.extend({ ruleId: snowflakeSchema });

export function registerAutomodRoutes(app: FastifyInstance): void {
  /** The server's rules, for Settings › AutoMod (10 at most). */
  app.get('/api/v1/guilds/:guildId/automod/rules', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    return listRulesAs(userActor(session), BigInt(guildId));
  });

  app.post('/api/v1/guilds/:guildId/automod/rules', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const rule = automodRuleInputSchema.parse(request.body);
    const created = await createRuleAs(
      userActor(session),
      BigInt(guildId),
      rule,
      requestContext(request, reply),
    );
    return reply.status(201).send(created);
  });

  /** Saving it whole (the type doesn't change) or only turning it on and off. */
  app.patch('/api/v1/guilds/:guildId/automod/rules/:ruleId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, ruleId } = ruleParams.parse(request.params);
    const change = updateAutomodRuleSchema.parse(request.body);
    return updateRuleAs(
      userActor(session),
      BigInt(guildId),
      BigInt(ruleId),
      change,
      requestContext(request, reply),
    );
  });

  app.delete('/api/v1/guilds/:guildId/automod/rules/:ruleId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, ruleId } = ruleParams.parse(request.params);
    await deleteRuleAs(
      userActor(session),
      BigInt(guildId),
      BigInt(ruleId),
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });
}
