/**
 * Discovery in the team panel (docs/02, discovery; docs/09): removing a server from
 * Discovery or allowing it again, and featuring it.
 *
 * Removing is moderation: anyone on the team can do it, and from 0.0.22 it's a light decision
 * (`content_removal`, `facts.kind = 'discovery_listing'`) with its notice to the owner, because
 * it restricts the server's visibility (art. 17 DSA; docs/18, point 2). Letting it back lifts
 * that decision. Featuring is deciding what the platform shows on its front page
 * (the Klang.gg server, for instance): admins only. Neither touches what the owner wrote nor
 * their switch: a featured server the owner hasn't listed doesn't appear until they list
 * it, and a removed one comes back as it was when allowed again.
 */
import { and, desc, eq, isNull, schema, sql } from '@klang/db';
import {
  ErrorCode,
  contentDecisionSchema,
  featureInDiscoverySchema,
  hideFromDiscoverySchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { assertDecisionValid, decide, revokeDecision } from '../decisions.js';
import { invalidateDiscovery } from '../discovery.js';
import { ApiError } from '../errors.js';
import { anyIdSchema, optionalInternalId } from '../staff-ids.js';
import { recordStaffAction, requireStaff } from '../staff.js';

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });

type Change = 'hide' | 'unhide' | 'feature' | 'unfeature';

const ACTIONS = {
  hide: 'discovery_hide',
  unhide: 'discovery_unhide',
  feature: 'discovery_feature',
  unfeature: 'discovery_unfeature',
} as const satisfies Record<Change, string>;

async function apply(guildId: bigint, change: Change): Promise<boolean> {
  const [before] = await db
    .select({
      hiddenAt: schema.guilds.discoveryHiddenAt,
      featuredAt: schema.guilds.discoveryFeaturedAt,
    })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, guildId), eq(schema.guilds.type, 'server')))
    .limit(1);
  if (!before) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  // What's already as asked isn't written or recorded again.
  const now = new Date();
  const set =
    change === 'hide'
      ? before.hiddenAt === null && { discoveryHiddenAt: now }
      : change === 'unhide'
        ? before.hiddenAt !== null && { discoveryHiddenAt: null }
        : change === 'feature'
          ? before.featuredAt === null && { discoveryFeaturedAt: now }
          : before.featuredAt !== null && { discoveryFeaturedAt: null };
  if (set === false) return false;

  await db.update(schema.guilds).set(set).where(eq(schema.guilds.id, guildId));
  await invalidateDiscovery();
  return true;
}

/** The Discovery decision in force on a server (the last one), if any. */
async function liveDiscoveryDecision(guildId: bigint): Promise<bigint | null> {
  const [row] = await db
    .select({ id: schema.platformSanctions.id })
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.guildId, guildId),
        eq(schema.platformSanctions.type, 'content_removal'),
        isNull(schema.platformSanctions.revokedAt),
        // jsonb read (docs/02, the facts): Drizzle has no operator for it.
        sql`${schema.platformSanctions.facts}->>'kind' = 'discovery_listing'`,
      ),
    )
    .orderBy(desc(schema.platformSanctions.id))
    .limit(1);
  return row?.id ?? null;
}

export function registerAdminDiscoveryRoutes(app: FastifyInstance): void {
  app.post('/api/admin/v1/guilds/:id/discovery/hide', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const body = contentDecisionSchema.parse(request.body);
    const guildId = id;
    // The catalog first: a code that doesn't allow removing is 400 even if already hidden.
    assertDecisionValid({
      staffId: me.userId,
      type: 'content_removal',
      target: { kind: 'server', guildId },
      reasonCode: body.reasonCode,
      statement: body.statement,
      internalNote: body.internalNote,
      automatedDetection: body.automatedDetection,
      facts: null,
      evidenceConfirmed: body.evidenceConfirmed,
      authorityNotice: body.authorityNotice,
    });
    const [guild] = await db
      .select({ name: schema.guilds.name, hiddenAt: schema.guilds.discoveryHiddenAt })
      .from(schema.guilds)
      .where(and(eq(schema.guilds.id, guildId), eq(schema.guilds.type, 'server')))
      .limit(1);
    if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    // What's already as asked isn't written or recorded again.
    if (guild.hiddenAt !== null) return reply.status(204).send();
    const { row } = await decide(
      {
        staffId: me.userId,
        type: 'content_removal',
        target: { kind: 'server', guildId },
        reasonCode: body.reasonCode,
        statement: body.statement,
        internalNote: body.internalNote,
        automatedDetection: body.automatedDetection,
        reportId: optionalInternalId(body.reportId),
        facts: {
          kind: 'discovery_listing',
          server: guild.name ?? '',
          at: new Date().toISOString(),
        },
        evidenceConfirmed: body.evidenceConfirmed,
        authorityNotice: body.authorityNotice,
        authorityReference: body.authorityReference,
      },
      {
        apply: async (tx) => {
          await tx
            .update(schema.guilds)
            .set({ discoveryHiddenAt: new Date() })
            .where(eq(schema.guilds.id, guildId));
        },
      },
    );
    await invalidateDiscovery();
    await recordStaffAction({
      staffId: me.userId,
      action: ACTIONS.hide,
      targetType: 'guild',
      targetId: guildId,
      reason: body.internalNote,
      details: {
        decision: row.id.toString(),
        reasonCode: body.reasonCode,
        report: body.reportId ?? null,
      },
    });
    return reply.status(201).send({ decision: row.id.toString() });
  });

  /** Letting it back: lifts its decision (the owner is told), with a reason for the log. */
  app.post('/api/admin/v1/guilds/:id/discovery/unhide', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const { reason } = hideFromDiscoverySchema.parse(request.body);
    const guildId = id;
    if (!(await apply(guildId, 'unhide'))) return reply.status(204).send();
    const decision = await liveDiscoveryDecision(guildId);
    if (decision !== null) await revokeDecision(decision, me.userId, me.role);
    await recordStaffAction({
      staffId: me.userId,
      action: ACTIONS.unhide,
      targetType: 'guild',
      targetId: guildId,
      reason,
      details: { decision: decision?.toString() ?? null },
    });
    return reply.status(204).send();
  });

  for (const change of ['feature', 'unfeature'] as const) {
    app.post(`/api/admin/v1/guilds/:id/discovery/${change}`, async (request, reply) => {
      const me = await requireStaff(request, { admin: true });
      const { id } = idParams.parse(request.params);
      const { reason } = featureInDiscoverySchema.parse(request.body ?? {});
      if (await apply(id, change)) {
        await recordStaffAction({
          staffId: me.userId,
          action: ACTIONS[change],
          targetType: 'guild',
          targetId: id,
          reason,
        });
      }
      return reply.status(204).send();
    });
  }
}
