/**
 * A server's statistics panels (docs/02, stats): shared (`owner_id` null, managed
 * by whoever has `VIEW_GUILD_INSIGHTS` and `MANAGE_GUILD`) or a user's own (only they see
 * and touch them). Who can do what, in `@klang/shared` (`canViewDashboard`,
 * `canEditDashboard`), with its tests.
 *
 * Each server is born with a shared panel, "Overview", the first time someone opens its
 * statistics, and only that time (`stats_guilds`): if it's deleted, it doesn't come back.
 */
import { and, asc, eq, isNull, lt, max, schema, sql } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  MAX_SHARED_DASHBOARDS,
  MAX_PERSONAL_DASHBOARDS,
  DEFAULT_DASHBOARD_NAME,
  DEFAULT_DASHBOARD_TEMPLATE,
  DEFAULT_RANGE,
  generate,
  canEditDashboard,
  canManageSharedDashboards,
  canViewDashboard,
  statsRangeSchema,
  widgetSchema,
  templateWidgets,
  type CreateDashboard,
  type UpdateDashboard,
  type Language,
  type Dashboard,
  type ServerDashboards,
} from '@klang/shared';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToGuild, publishToUser } from '../gateway.js';
import { logger } from '../logger.js';

import { backfillIfNeeded } from './auto-backfill.js';

const p = schema.statsDashboards;
type DashboardRow = typeof p.$inferSelect;

/** How often, at most, it's recorded that a server's statistics were viewed. */
const RECORD_VIEW_EVERY_MS = 60 * 60_000;

/**
 * A panel as it goes out. The widgets are validated again when reading: one that no longer
 * complies (a metric removed from the catalog) is left out instead of breaking the whole
 * panel.
 */
export function toDashboard(row: DashboardRow): Dashboard {
  const widgets = (Array.isArray(row.widgets) ? row.widgets : []).flatMap((widget: unknown) => {
    const parsed = widgetSchema.safeParse(widget);
    return parsed.success ? [parsed.data] : [];
  });
  const range = statsRangeSchema.safeParse(row.range);
  return {
    id: row.id.toString(),
    guildId: row.guildId.toString(),
    ownerId: row.ownerId?.toString() ?? null,
    name: row.name,
    position: row.position,
    widgets,
    range: range.success ? range.data : DEFAULT_RANGE,
    compare: row.compare,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The first time someone opens a server's statistics: its `stats_guilds` row and the
 * "Overview" panel, in the opener's language. The other times, it records that they were
 * viewed (at most once an hour): measuring online and games depends on that.
 *
 * If the past hasn't been counted yet (`backfilled_at` null: a server new to this, or one
 * that already had them when the automatic backfill was deployed), it launches it in the
 * background, without waiting for it (auto-backfill.ts). Returns whether it's on it.
 */
export async function openStats(guildId: bigint, locale: Language): Promise<boolean> {
  const now = new Date();
  const inserted = await db
    .insert(schema.statsGuilds)
    .values({ guildId, createdAt: now, lastViewedAt: now })
    .onConflictDoNothing()
    .returning({ guildId: schema.statsGuilds.guildId });

  if (inserted.length > 0) {
    await db.insert(p).values({
      id: generate(),
      guildId,
      ownerId: null,
      name: DEFAULT_DASHBOARD_NAME[locale],
      position: 0,
      widgets: templateWidgets(DEFAULT_DASHBOARD_TEMPLATE),
      range: DEFAULT_RANGE,
      compare: true,
    });
    void backfillIfNeeded(guildId);
    return true;
  }

  await db
    .update(schema.statsGuilds)
    .set({ lastViewedAt: now })
    .where(
      and(
        eq(schema.statsGuilds.guildId, guildId),
        lt(schema.statsGuilds.lastViewedAt, new Date(now.getTime() - RECORD_VIEW_EVERY_MS)),
      ),
    );
  const [row] = await db
    .select({ backfilledAt: schema.statsGuilds.backfilledAt })
    .from(schema.statsGuilds)
    .where(eq(schema.statsGuilds.guildId, guildId))
    .limit(1);
  if (row?.backfilledAt !== null) return false;
  void backfillIfNeeded(guildId);
  return true;
}

/** The shared ones and yours, each in its order. */
export async function listDashboards(
  guildId: bigint,
  userId: bigint,
  permissions: bigint,
  backfilling = false,
): Promise<ServerDashboards> {
  const [shared, mine] = await Promise.all([
    db
      .select()
      .from(p)
      .where(and(eq(p.guildId, guildId), isNull(p.ownerId)))
      .orderBy(asc(p.position), asc(p.id))
      .limit(MAX_SHARED_DASHBOARDS + 5),
    db
      .select()
      .from(p)
      .where(and(eq(p.guildId, guildId), eq(p.ownerId, userId)))
      .orderBy(asc(p.position), asc(p.id))
      .limit(MAX_PERSONAL_DASHBOARDS + 5),
  ]);
  return {
    shared: shared.map(toDashboard),
    mine: mine.map(toDashboard),
    canManageShared: canManageSharedDashboards(permissions),
    backfilling,
  };
}

/** A panel the asker can see, or 404 (without saying whether it exists: someone else's doesn't exist for you). */
async function visiblePanel(
  guildId: bigint,
  dashboardId: bigint,
  userId: bigint,
  permissions: bigint,
): Promise<DashboardRow> {
  const [row] = await db
    .select()
    .from(p)
    .where(and(eq(p.id, dashboardId), eq(p.guildId, guildId)))
    .limit(1);
  const ownerId = row?.ownerId?.toString() ?? null;
  if (!row || !canViewDashboard(permissions, { ownerId }, userId.toString())) {
    throw new ApiError(ErrorCode.UNKNOWN_DASHBOARD, 404);
  }
  return row;
}

/** One they can edit: if they see it but can't touch it (a shared one without `MANAGE_GUILD`), 403. */
async function editablePanel(
  guildId: bigint,
  dashboardId: bigint,
  userId: bigint,
  permissions: bigint,
): Promise<DashboardRow> {
  const row = await visiblePanel(guildId, dashboardId, userId, permissions);
  const ownerId = row.ownerId?.toString() ?? null;
  if (!canEditDashboard(permissions, { ownerId }, userId.toString())) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
  return row;
}

/**
 * Announces that the panels changed: the shared ones, to whoever sees the server's
 * statistics (the gateway filters by `VIEW_GUILD_INSIGHTS`, docs/03); yours, only to your
 * other sessions. The notice doesn't carry the panel: each one asks for it again if it has
 * it open.
 */
async function announce(guildId: bigint, ownerId: bigint | null): Promise<void> {
  const data = { guildId: guildId.toString(), shared: ownerId === null };
  try {
    if (ownerId === null) await publishToGuild(guildId, GatewayEvent.STATS_DASHBOARDS_UPDATE, data);
    else await publishToUser(ownerId, GatewayEvent.STATS_DASHBOARDS_UPDATE, data);
  } catch (error) {
    // It's already in Postgres: if the notice doesn't go out, it's seen when reopening the panel.
    logger.warn({ err: error }, 'could not announce the panels change');
  }
}

export async function createDashboard(
  guildId: bigint,
  userId: bigint,
  permissions: bigint,
  data: CreateDashboard,
): Promise<Dashboard> {
  if (data.shared && !canManageSharedDashboards(permissions)) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
  const ownerId = data.shared ? null : userId;
  const cap = data.shared ? MAX_SHARED_DASHBOARDS : MAX_PERSONAL_DASHBOARDS;
  const id = generate();

  await db.transaction(async (tx) => {
    // With the server's row locked: two creations at once don't go over the cap.
    await tx
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1)
      .for('update');
    const ofSection = and(
      eq(p.guildId, guildId),
      ownerId === null ? isNull(p.ownerId) : eq(p.ownerId, ownerId),
    );
    const [count] = await tx
      .select({ n: sql<number>`count(*)::int`, last: max(p.position) })
      .from(p)
      .where(ofSection)
      .limit(1);
    if ((count?.n ?? 0) >= cap) {
      throw new ApiError(ErrorCode.DASHBOARD_LIMIT_REACHED, 400, { max: cap });
    }
    await tx.insert(p).values({
      id,
      guildId,
      ownerId,
      name: data.name,
      position: (count?.last ?? -1) + 1,
      widgets: data.widgets,
      range: data.range,
      compare: data.compare,
    });
  });

  const [row] = await db.select().from(p).where(eq(p.id, id)).limit(1);
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  await announce(guildId, ownerId);
  return toDashboard(row);
}

export async function updateDashboard(
  guildId: bigint,
  dashboardId: bigint,
  userId: bigint,
  permissions: bigint,
  changes: UpdateDashboard,
): Promise<Dashboard> {
  const row = await editablePanel(guildId, dashboardId, userId, permissions);
  const [updated] = await db
    .update(p)
    .set({
      ...(changes.name === undefined ? {} : { name: changes.name }),
      ...(changes.widgets === undefined ? {} : { widgets: changes.widgets }),
      ...(changes.range === undefined ? {} : { range: changes.range }),
      ...(changes.compare === undefined ? {} : { compare: changes.compare }),
      updatedAt: new Date(),
    })
    .where(eq(p.id, row.id))
    .returning();
  if (!updated) throw new ApiError(ErrorCode.UNKNOWN_DASHBOARD, 404);
  await announce(guildId, row.ownerId);
  return toDashboard(updated);
}

export async function deleteDashboard(
  guildId: bigint,
  dashboardId: bigint,
  userId: bigint,
  permissions: bigint,
): Promise<void> {
  const row = await editablePanel(guildId, dashboardId, userId, permissions);
  await db.delete(p).where(eq(p.id, row.id));
  await announce(guildId, row.ownerId);
}

/**
 * Orders a whole section (the shared ones or yours). The ones not in the list stay behind,
 * in the order they had; an id that isn't of that section is ignored.
 */
export async function reorderDashboards(
  guildId: bigint,
  userId: bigint,
  permissions: bigint,
  shared: boolean,
  ids: readonly string[],
): Promise<void> {
  if (shared && !canManageSharedDashboards(permissions)) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
  const ownerId = shared ? null : userId;
  const rows = await db
    .select({ id: p.id })
    .from(p)
    .where(
      and(eq(p.guildId, guildId), ownerId === null ? isNull(p.ownerId) : eq(p.ownerId, ownerId)),
    )
    .orderBy(asc(p.position), asc(p.id))
    .limit(Math.max(MAX_SHARED_DASHBOARDS, MAX_PERSONAL_DASHBOARDS) + 5);
  const existing = rows.map((r) => r.id.toString());
  const requested = ids.filter((id) => existing.includes(id));
  const order = [...requested, ...existing.filter((id) => !requested.includes(id))];

  await db.transaction(async (tx) => {
    for (const [position, id] of order.entries()) {
      await tx
        .update(p)
        .set({ position })
        .where(eq(p.id, BigInt(id)));
    }
  });
  await announce(guildId, ownerId);
}
