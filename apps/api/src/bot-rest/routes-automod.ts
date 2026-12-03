/**
 * `/api/v10`: a server's AutoMod rules (Klang 0.0.27, U12; docs/12, 12.9, "El bloque 6"). Every
 * action goes through the AutoMod services (services/automod.ts) with the bot as the actor:
 * `MANAGE_GUILD`, the per-server bucket, the cap of 10 rules, the same validation as the app
 * (`automodRuleInputSchema`, through `autoModRuleFromApi`), the audit rows with
 * `X-Audit-Log-Reason`, and the `AUTO_MODERATION_RULE_*` events to the server's bots.
 *
 * Klang's own rule types (`links`, `invites`) have no Discord trigger: bots don't list nor read
 * them, and to a bot one of them doesn't exist (`404`). They still count towards the cap.
 */
import {
  apiAutoModRuleBodySchema,
  apiIdSchema,
  auditLogReasonOf,
  autoModRuleFromApi,
  invalidFormBody,
  isApiAutoModRuleType,
  toApiAutoModRule,
  type GuildIdContext,
} from '@klang/bot-api';
import { eq, schema } from '@klang/db';
import { ErrorCode, type AutomodRule } from '@klang/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { createRuleAs, deleteRuleAs, listRulesAs, updateRuleAs } from '../services/automod.js';

import { botActor, botContext, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { apiInput, BotApiResponseError } from './plugin.js';
import { everyoneRoleIdOf } from './reads.js';

const guildParams = z.object({ id: apiIdSchema });
const ruleParams = guildParams.extend({ ruleId: apiIdSchema });

type RuleContext = GuildIdContext & { readonly ownerId: string | null };

function reasonOf(request: FastifyRequest): string | null {
  return auditLogReasonOf(request.headers['x-audit-log-reason']);
}

/** What the rules are converted with: `@everyone`'s id and the owner (for a gone creator). */
async function contextOf(guildId: bigint): Promise<RuleContext> {
  const [everyoneRoleId, [guild]] = await Promise.all([
    everyoneRoleIdOf(guildId),
    db
      .select({ ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
  ]);
  return {
    guildId: guildId.toString(),
    everyoneRoleId,
    ownerId: guild?.ownerId?.toString() ?? null,
  };
}

/** A rule a bot can see, by its id, or Klang's `404` (one of Klang's own types too). */
function visibleRule(rules: readonly AutomodRule[], ruleId: string): AutomodRule {
  const rule = rules.find((candidate) => candidate.id === ruleId);
  if (rule === undefined || !isApiAutoModRuleType(rule.type)) {
    throw new ApiError(ErrorCode.UNKNOWN_AUTOMOD_RULE, 404);
  }
  return rule;
}

function converted(context: RuleContext, rule: AutomodRule) {
  const out = toApiAutoModRule(context, rule);
  if (out === null) throw new ApiError(ErrorCode.UNKNOWN_AUTOMOD_RULE, 404);
  return out;
}

export function registerAutomodRoutes(app: FastifyInstance): void {
  app.get('/guilds/:id/auto-moderation/rules', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const guildId = BigInt(id);
    const rules = await listRulesAs(botActor(request), guildId);
    const context = await contextOf(guildId);
    return rules.flatMap((rule) => toApiAutoModRule(context, rule) ?? []);
  });

  app.get('/guilds/:id/auto-moderation/rules/:ruleId', async (request, reply) => {
    const { id, ruleId } = apiInput(ruleParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const guildId = BigInt(id);
    const rule = visibleRule(await listRulesAs(botActor(request), guildId), ruleId);
    return converted(await contextOf(guildId), rule);
  });

  /** Creating one: Discord's fields in Klang's terms; what doesn't fit is a `50035`. */
  app.post('/guilds/:id/auto-moderation/rules', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const body = apiInput(apiAutoModRuleBodySchema, request.body ?? {});
    const guildId = BigInt(id);
    const context = await contextOf(guildId);
    const input = autoModRuleFromApi(context, body, null);
    if (!input.ok) {
      throw new BotApiResponseError(
        invalidFormBody(input.issues.map((issue) => ({ ...issue, code: 'custom' }))),
      );
    }
    const created = await createRuleAs(
      botActor(request),
      guildId,
      input.rule,
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    return converted(context, created);
  });

  /** Changing one: what isn't sent stays (merged over the stored rule and checked whole). */
  app.patch('/guilds/:id/auto-moderation/rules/:ruleId', async (request, reply) => {
    const { id, ruleId } = apiInput(ruleParams, request.params);
    const body = apiInput(apiAutoModRuleBodySchema, request.body ?? {});
    const guildId = BigInt(id);
    const actor = botActor(request);
    const current = visibleRule(await listRulesAs(actor, guildId), ruleId);
    const context = await contextOf(guildId);
    const input = autoModRuleFromApi(context, body, current);
    if (!input.ok) {
      throw new BotApiResponseError(
        invalidFormBody(input.issues.map((issue) => ({ ...issue, code: 'custom' }))),
      );
    }
    const rule = await updateRuleAs(
      actor,
      guildId,
      BigInt(ruleId),
      input.rule,
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    return converted(context, rule);
  });

  app.delete('/guilds/:id/auto-moderation/rules/:ruleId', async (request, reply) => {
    const { id, ruleId } = apiInput(ruleParams, request.params);
    const guildId = BigInt(id);
    const actor = botActor(request);
    visibleRule(await listRulesAs(actor, guildId), ruleId);
    await deleteRuleAs(actor, guildId, BigInt(ruleId), botContext(request, reply), {
      reason: reasonOf(request),
    });
    return reply.status(204).send();
  });
}
