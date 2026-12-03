/**
 * The AutoMod rules in the database: reading them for Settings, creating, changing and
 * deleting them (docs/02, AutoMod). The route checks the permission and the rate limit;
 * here, that what's stored makes sense in this server (the roles, the channels and the
 * alerts channel, its own) and the cap of 10.
 */
import { and, asc, count, eq, inArray, schema, sql, ne } from '@klang/db';
import {
  ErrorCode,
  AUTOMOD_MAX_RULES,
  generate,
  parseAutomodActions,
  parseAutomodConfig,
  type AutomodRule,
  type ValidatedAutomodRule,
} from '@klang/shared';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { invalidateAccess } from '../gateway.js';

type Row = typeof schema.automodRules.$inferSelect;

export function toRule(row: Row): AutomodRule {
  return {
    id: row.id.toString(),
    guildId: row.guildId.toString(),
    name: row.name,
    type: row.type,
    enabled: row.enabled,
    // Validated again when reading: if something doesn't fit, it comes out empty rather than broken.
    config: parseAutomodConfig(row.type, row.config) ?? {},
    actions: parseAutomodActions(row.actions) ?? [],
    exemptRoleIds: row.exemptRoleIds.map(String),
    exemptChannelIds: row.exemptChannelIds.map(String),
    createdBy: row.createdBy?.toString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A server's rules, from oldest to newest. Index `(guild_id, id)`. */
export async function listRules(guildId: bigint): Promise<AutomodRule[]> {
  const r = schema.automodRules;
  const rows = await db
    .select()
    .from(r)
    .where(eq(r.guildId, guildId))
    .orderBy(asc(r.id))
    .limit(AUTOMOD_MAX_RULES * 2);
  return rows.map(toRule);
}

/**
 * That the roles and channels the rule names belong to this server, and the alerts channel
 * is one with a conversation (text or voice, not a category). Otherwise, 400 with the
 * field: storing ids from another server wouldn't do anything, but there's no reason to
 * let it in either.
 */
async function checkReferences(guildId: bigint, rule: ValidatedAutomodRule): Promise<void> {
  const roles = [...new Set(rule.exemptRoleIds)];
  const alerts = rule.actions.flatMap((a) => (a.type === 'alert' ? [a.channelId] : []));
  const channels = [...new Set([...rule.exemptChannelIds, ...alerts])];

  const [guildRoles, guildChannels] = await Promise.all([
    roles.length === 0
      ? []
      : db
          .select({ id: schema.roles.id })
          .from(schema.roles)
          .where(
            and(eq(schema.roles.guildId, guildId), inArray(schema.roles.id, roles.map(BigInt))),
          )
          .limit(roles.length),
    channels.length === 0
      ? []
      : db
          .select({ id: schema.channels.id, type: schema.channels.type })
          .from(schema.channels)
          .where(
            and(
              eq(schema.channels.guildId, guildId),
              // A thread isn't exempted nor an alerts channel: it goes by its channel's.
              ne(schema.channels.type, 'thread'),
              inArray(schema.channels.id, channels.map(BigInt)),
            ),
          )
          .limit(channels.length),
  ]);

  if (guildRoles.length !== roles.length) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { exemptRoleIds: 'Unknown role.' });
  }
  const types = new Map(guildChannels.map((c) => [c.id.toString(), c.type]));
  if (rule.exemptChannelIds.some((id) => !types.has(id))) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { exemptChannelIds: 'Unknown channel.' });
  }
  if (alerts.some((id) => types.get(id) === undefined || types.get(id) === 'category')) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { alertChannelId: 'Unknown channel.' });
  }
}

/** A validated rule's columns (the same when creating and when saving it whole). */
function columnsOf(rule: ValidatedAutomodRule) {
  return {
    name: rule.name,
    type: rule.type,
    enabled: rule.enabled,
    config: rule.config as Record<string, unknown>,
    actions: rule.actions,
    exemptRoleIds: [...new Set(rule.exemptRoleIds)].map(BigInt),
    exemptChannelIds: [...new Set(rule.exemptChannelIds)].map(BigInt),
  };
}

/**
 * Creates a rule. The cap is counted with the server's row locked (`FOR UPDATE`), like the
 * emojis: two at once don't go over it.
 */
export async function createRule(
  guildId: bigint,
  actorId: bigint,
  rule: ValidatedAutomodRule,
): Promise<AutomodRule> {
  await checkReferences(guildId, rule);
  const row = await db.transaction(async (tx) => {
    await tx
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1)
      .for('update');
    const [existing] = await tx
      .select({ n: count() })
      .from(schema.automodRules)
      .where(eq(schema.automodRules.guildId, guildId));
    if ((existing?.n ?? 0) >= AUTOMOD_MAX_RULES) {
      throw new ApiError(ErrorCode.AUTOMOD_RULE_LIMIT_REACHED, 400, {
        max: AUTOMOD_MAX_RULES,
      });
    }
    const [created] = await tx
      .insert(schema.automodRules)
      .values({ id: generate(), guildId, createdBy: actorId, ...columnsOf(rule) })
      .returning();
    return created;
  });
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  await forgetRules(guildId);
  return toRule(row);
}

/** This server's rule, or 404 (`5020`): one from another server doesn't exist here. */
async function guildRule(guildId: bigint, ruleId: bigint): Promise<Row> {
  const r = schema.automodRules;
  const [row] = await db
    .select()
    .from(r)
    .where(and(eq(r.id, ruleId), eq(r.guildId, guildId)))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_AUTOMOD_RULE, 404);
  return row;
}

/**
 * Changes a rule: whole (the type doesn't change: that's another rule) or only on or off.
 * Returns how it was and how it ends up, for the audit log.
 */
export async function updateRule(
  guildId: bigint,
  ruleId: bigint,
  change: ValidatedAutomodRule | { readonly enabled: boolean },
): Promise<{ readonly before: AutomodRule; readonly rule: AutomodRule }> {
  const current = await guildRule(guildId, ruleId);
  if ('type' in change) {
    if (change.type !== current.type) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        automodType: 'The type of a rule can’t change.',
      });
    }
    await checkReferences(guildId, change);
  }
  const r = schema.automodRules;
  const [row] = await db
    .update(r)
    .set({
      ...('type' in change ? columnsOf(change) : { enabled: change.enabled }),
      updatedAt: sql`now()`,
    })
    .where(and(eq(r.id, ruleId), eq(r.guildId, guildId)))
    .returning();
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_AUTOMOD_RULE, 404);
  await forgetRules(guildId);
  return { before: toRule(current), rule: toRule(row) };
}

export async function deleteRule(guildId: bigint, ruleId: bigint): Promise<AutomodRule> {
  const r = schema.automodRules;
  const [row] = await db
    .delete(r)
    .where(and(eq(r.id, ruleId), eq(r.guildId, guildId)))
    .returning();
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_AUTOMOD_RULE, 404);
  await forgetRules(guildId);
  return toRule(row);
}

/**
 * Drops this server's compiled rules in every API, with the same notice as the access
 * cache (access-cache.ts): in this one right away and in the others through Valkey. It
 * also drops that server's access, which is resolved again once per user: changing rules
 * is rare, and one more notice channel isn't worth it.
 */
async function forgetRules(guildId: bigint): Promise<void> {
  await invalidateAccess({ guildId: guildId.toString() });
}

/** Just enough of a rule for the audit log. */
export function auditSummary(rule: AutomodRule) {
  return { id: rule.id, name: rule.name, type: rule.type, enabled: rule.enabled };
}
