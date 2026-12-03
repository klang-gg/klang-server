/**
 * A server's AutoMod rules, with an explicit actor (docs/12, 12.2; docs/02, AutoMod): listing,
 * creating, changing and deleting them. Taken out of the `/api/v1` handlers (routes/automod.ts)
 * without changing what they do (0.0.27, U12), so a bot (`/api/v10`) goes through the same
 * permission (`MANAGE_GUILD`, docs/04), the same per-server bucket, the same cap of 10 and the
 * same audit rows, with its `X-Audit-Log-Reason`.
 *
 * And what's new for bots: the events. People's clients read the rules when they open Settings ›
 * AutoMod and never get them; Discord sends them to the bots that can manage the server. So
 * after each change, and when a rule's action runs, the API publishes `AUTOMOD_RULE_*` and
 * `AUTOMOD_ACTION_EXECUTION` on the `user:{botId}` channel of each bot installed in the server
 * with `MANAGE_GUILD` (`automodBotAudience`), never on the server's channel.
 */
import { GatewayEvent, type AutomodExecutionPayload } from '@klang/protocol';
import { Permission, type AutomodRule, type ValidatedAutomodRule } from '@klang/shared';

import { auditSummary, createRule, deleteRule, listRules, updateRule } from '../automod/rules.js';
import { botsWithGuildPermission } from '../bot-audience.js';
import { assertServerGuild } from '../emojis.js';
import { publishToUser } from '../gateway.js';
import { requireGuildPermission } from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { audit } from '../servers.js';

import type { Actor, ServiceContext } from './actor.js';
import { withReason, type AuditReason } from './audit-reason.js';

/** Configuring the AutoMod: `MANAGE_GUILD` and that it's a server (a group has none). */
async function requireManage(actor: Actor, guildId: bigint): Promise<void> {
  await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_GUILD);
  await assertServerGuild(guildId);
}

// --- Who hears it ---------------------------------------------------------------------------

/**
 * The bots installed in the server that can manage it (`MANAGE_GUILD`, or `ADMINISTRATOR`, in
 * the server's permissions): who gets AutoMod's events, as in Discord (bot-audience.ts).
 */
export function automodBotAudience(guildId: bigint): Promise<bigint[]> {
  return botsWithGuildPermission(guildId, Permission.MANAGE_GUILD);
}

/** A rule's change to the bots that can manage the server. A failure is logged, not thrown. */
async function announceRule(
  ctx: ServiceContext,
  event:
    | typeof GatewayEvent.AUTOMOD_RULE_CREATE
    | typeof GatewayEvent.AUTOMOD_RULE_UPDATE
    | typeof GatewayEvent.AUTOMOD_RULE_DELETE,
  guildId: bigint,
  rule: AutomodRule,
): Promise<void> {
  try {
    for (const botId of await automodBotAudience(guildId)) {
      await publishToUser(botId, event, rule);
    }
  } catch (error) {
    // It's in Postgres already: a bot reads the rules with `GET`.
    ctx.log.warn({ err: error, guildId: guildId.toString() }, 'automod rule event not published');
  }
}

/** A rule's action that ran, to the bots that can manage the server (automod/check.ts). */
export async function announceAutomodExecution(execution: AutomodExecutionPayload): Promise<void> {
  for (const botId of await automodBotAudience(BigInt(execution.guildId))) {
    await publishToUser(botId, GatewayEvent.AUTOMOD_ACTION_EXECUTION, execution);
  }
}

// --- The rules --------------------------------------------------------------------------------

/** The server's rules (10 at most). */
export async function listRulesAs(actor: Actor, guildId: bigint): Promise<AutomodRule[]> {
  await requireManage(actor, guildId);
  return listRules(guildId);
}

export async function createRuleAs(
  actor: Actor,
  guildId: bigint,
  input: ValidatedAutomodRule,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<AutomodRule> {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.automod, guildId.toString());
  const created = await createRule(guildId, actor.userId, input);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'automod_rule_create',
    targetId: BigInt(created.id),
    ...withReason({ rule: { before: null, after: auditSummary(created) } }, options.reason),
  });
  await announceRule(ctx, GatewayEvent.AUTOMOD_RULE_CREATE, guildId, created);
  return created;
}

/** Saving it whole (the type doesn't change) or only turning it on and off. */
export async function updateRuleAs(
  actor: Actor,
  guildId: bigint,
  ruleId: bigint,
  change: ValidatedAutomodRule | { readonly enabled: boolean },
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<AutomodRule> {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.automod, guildId.toString());
  const { before, rule } = await updateRule(guildId, ruleId, change);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'automod_rule_update',
    targetId: ruleId,
    ...withReason(
      { rule: { before: auditSummary(before), after: auditSummary(rule) } },
      options.reason,
    ),
  });
  await announceRule(ctx, GatewayEvent.AUTOMOD_RULE_UPDATE, guildId, rule);
  return rule;
}

export async function deleteRuleAs(
  actor: Actor,
  guildId: bigint,
  ruleId: bigint,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<AutomodRule> {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.automod, guildId.toString());
  const deleted = await deleteRule(guildId, ruleId);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'automod_rule_delete',
    targetId: ruleId,
    ...withReason({ rule: { before: auditSummary(deleted), after: null } }, options.reason),
  });
  await announceRule(ctx, GatewayEvent.AUTOMOD_RULE_DELETE, guildId, deleted);
  return deleted;
}
