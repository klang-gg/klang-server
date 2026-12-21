/**
 * The platform team's panel (phase 6, docs/07): /api/admin/v1.
 *
 * Everything goes through requireStaff (team + 2FA). The metadata (who, when, how much) is
 * visible as is; a conversation's **content** only with an investigation opened with a
 * reason (or from a report, which carries its copy). Every content access and every action
 * goes in staff_audit_logs.
 *
 * The response fields are the Admin* types of @klang/shared, the query values (`filter`: `all`,
 * `online`…, read in Spanish too until 0.0.23) are wire, and the details keys are stored
 * (staff_audit_logs.details): see the notes.
 */
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  planOf,
  schema,
  ne,
} from '@klang/db';
import {
  ErrorCode,
  ADMIN_DISCOVERY_FILTERS,
  INVESTIGATION_HOURS,
  createInvestigationSchema,
  fromTimestamp,
  generate,
  outcomeFromStatus,
  preventsAccess,
  resolveReportSchema,
  statusFromOutcome,
  activeJoinsPause,
  effectiveTier,
  timestampOf,
  updateStaffSchema,
  type AdminChannel,
  type AdminConversation,
  type AdminInvestigation,
  type AdminMessage,
  type AdminStaffMember,
  type AdminPage,
  type AdminReport,
  type AdminReportRow,
  type AdminMetrics,
  type AdminSummary,
  type AdminServerDetail,
  type AdminServerRow,
  type AdminUserDetail,
  type AdminUserRow,
  type ReportOutcome,
  type ReportSnapshot,
  type AdminDiscoveryFilter,
  type StaffMe,
  ADMIN_USER_FILTERS,
  type AdminReportWebhook,
  type AdminGuildProfile,
  type AdminPublicProfile,
  storedProfileLinks,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  PAGE_SIZE,
  adminGuildProfilesOf,
  adminReports,
  adminSanctions,
  decisionInForce,
  page,
} from '../admin-views.js';
import { botStandingOf } from '../applications.js';
import { db } from '../db.js';
import { unlistedReason } from '../discovery.js';
import { instance } from '../edition.js';
import { ApiError } from '../errors.js';
import { clientIp } from '../ip.js';
import { listMessages } from '../messages.js';
import { computeMetrics } from '../metrics.js';
import { notifyReporter } from '../platform.js';
import { toOwnUser } from '../serializers.js';
import { NO_ID, anyIdSchema, internalId, searchedId } from '../staff-ids.js';
import { toAdminUser, adminUsers, recordStaffAction, requireStaff } from '../staff.js';
import { isGuildSuspended } from '../validity.js';
import { valkey } from '../valkey.js';
import { deleteWebhook, webhookAvatarUrl } from '../webhooks.js';

import { openReportAbout, relationshipCounts, sharedCounts } from './admin-accounts.js';
import { modifiedClientOf } from './admin-modified-clients.js';
import { signupBlocksOf, signupFlagOf } from './admin-signup-blocks.js';

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });

/** Removing an incoming webhook from the panel (0.0.23): why, and the report it comes from. */
const removeWebhookSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
  reportId: anyIdSchema.optional(),
});

/**
 * The incoming webhook a reported message came from (0.0.23, docs/02): by the message's
 * `webhook_id` and the name it was published with; the webhook's row (if it still exists) says
 * its channel and who created it. Three primary-key reads, only for those reports.
 */
async function reportWebhook(
  messageId: bigint | null,
  guildId: bigint | null,
): Promise<AdminReportWebhook | null> {
  if (messageId === null || guildId === null) return null;
  const [message] = await db
    .select({ webhookId: schema.messages.webhookId, author: schema.messages.webhookAuthor })
    .from(schema.messages)
    .where(eq(schema.messages.id, messageId))
    .limit(1);
  if (message?.webhookId == null) return null;
  const [[webhook], [guild]] = await Promise.all([
    db
      .select({
        id: schema.webhooks.id,
        name: schema.webhooks.name,
        avatarKey: schema.webhooks.avatarKey,
        creatorId: schema.webhooks.creatorId,
        channelId: schema.webhooks.channelId,
        channelName: schema.channels.name,
      })
      .from(schema.webhooks)
      .innerJoin(schema.channels, eq(schema.channels.id, schema.webhooks.channelId))
      .where(eq(schema.webhooks.id, message.webhookId))
      .limit(1),
    db
      .select({ name: schema.guilds.name, ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
  ]);
  const people = await adminUsers([webhook?.creatorId ?? null, guild?.ownerId ?? null]);
  return {
    id: message.webhookId.toString(),
    name: webhook?.name ?? message.author?.name ?? '',
    avatarUrl: webhook ? webhookAvatarUrl(webhook) : (message.author?.avatarUrl ?? null),
    exists: webhook !== undefined,
    guild: { id: guildId.toString(), name: guild?.name ?? '' },
    channel: webhook ? { id: webhook.channelId.toString(), name: webhook.channelName } : null,
    creator: webhook?.creatorId == null ? null : (people.get(webhook.creatorId.toString()) ?? null),
    owner: guild?.ownerId == null ? null : (people.get(guild.ownerId.toString()) ?? null),
  };
}
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  before: anyIdSchema.optional(),
});
/** How many open reports the queue brings at once. */
const QUEUE_SIZE = 200;

/** The server list, and with `descubrir`, only the Discovery ones (docs/02). */
const guildsQuery = listQuery.extend({
  discovery: z.enum(ADMIN_DISCOVERY_FILTERS).optional(),
});

/**
 * Each filter goes by its partial index: the listed ones (that the team hasn't removed), the
 * featured ones and the removed ones.
 */
function discoveryFilter(filter: AdminDiscoveryFilter) {
  if (filter === 'listed') {
    return and(eq(schema.guilds.discoverable, true), isNull(schema.guilds.discoveryHiddenAt));
  }
  if (filter === 'featured') return isNotNull(schema.guilds.discoveryFeaturedAt);
  return isNotNull(schema.guilds.discoveryHiddenAt);
}

const usersQuery = listQuery.extend({
  filter: z.enum(ADMIN_USER_FILTERS).default('all'),
});
const reportsQuery = z.object({
  status: z.enum(['open', 'resolved', 'dismissed']).default('open'),
  before: anyIdSchema.optional(),
});

type UserRow = typeof schema.users.$inferSelect;
type ReportRow = typeof schema.reports.$inferSelect;

/** The outcomes only an appeal has (docs/02, reports: the outcome). */
const APPEAL_OUTCOMES: ReadonlySet<ReportOutcome> = new Set([
  'decision_upheld',
  'decision_reversed',
]);
/** How far a chain of duplicates is followed to its original. */
const DUPLICATE_HOPS = 10;
/** The decisions counted "in force" in the summary: neither warnings nor removals. */
const COUNTED_TYPES: ReadonlySet<string> = new Set([
  'suspension',
  'ban',
  'guild_suspension',
  'feature_limit',
  'application_suspension',
]);

/**
 * How many different ids there are under a key prefix in Valkey (for the summary; walks with
 * SCAN, which may return a key twice: hence the set).
 */
async function countIds(pattern: string): Promise<number> {
  const ids = new Set<string>();
  const prefix = pattern.replace('*', '');
  let cursor = '0';
  do {
    const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
    cursor = next;
    for (const key of keys) ids.add(key.slice(prefix.length));
  } while (cursor !== '0');
  return ids.size;
}

/**
 * The ids of the keys with a prefix (`presence:sessions:{id}`, `voice:user:{id}`), up to a
 * cap. It walks with SCAN: fine for a panel of a few people and an MVP-sized platform; with
 * many thousands online, this would become a set.
 */
async function keyIds(pattern: string, cap: number): Promise<bigint[]> {
  const prefix = pattern.replace('*', '');
  const ids: bigint[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
    cursor = next;
    for (const key of keys) {
      const id = key.slice(prefix.length);
      if (/^\d+$/.test(id)) ids.push(BigInt(id));
    }
  } while (cursor !== '0' && ids.length < cap);
  return ids.slice(0, cap);
}

async function presences(ids: readonly bigint[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const pipeline = valkey.pipeline();
  for (const id of ids) pipeline.hget(`presence:${id.toString()}`, 'status');
  const results = (await pipeline.exec()) ?? [];
  return new Map(
    ids.map((id, i) => {
      const value = results[i]?.[1];
      return [id.toString(), typeof value === 'string' ? value : 'offline'];
    }),
  );
}

export async function toAdminUserRows(rows: readonly UserRow[]): Promise<AdminUserRow[]> {
  const ids = rows.map((f) => f.id);
  const voiceUserIds = async (): Promise<Set<string>> => {
    if (ids.length === 0) return new Set();
    const pipeline = valkey.pipeline();
    for (const id of ids) pipeline.exists(`voice:user:${id.toString()}`);
    const results = (await pipeline.exec()) ?? [];
    return new Set(ids.filter((_, i) => results[i]?.[1] === 1).map((id) => id.toString()));
  };
  const [statuses, staffRows, sanctioned, inVoice] = await Promise.all([
    presences(ids),
    ids.length === 0
      ? []
      : db
          .select()
          .from(schema.staffMembers)
          .where(inArray(schema.staffMembers.userId, ids))
          .limit(ids.length),
    ids.length === 0
      ? []
      : db
          .select()
          .from(schema.platformSanctions)
          .where(
            and(
              inArray(schema.platformSanctions.userId, ids),
              isNull(schema.platformSanctions.revokedAt),
              // Only what can keep someone out: removals and warnings pile up (0.0.22).
              inArray(schema.platformSanctions.type, ['ban', 'suspension']),
            ),
          )
          .limit(ids.length * 10),
    voiceUserIds(),
  ]);
  return rows.map((f) => ({
    ...toAdminUser(f),
    email: f.isAnonymous ? null : f.email,
    isAnonymous: f.isAnonymous,
    createdAt: f.createdAt.toISOString(),
    status: statuses.get(f.id.toString()) ?? 'offline',
    staffRole: staffRows.find((e) => e.userId === f.id)?.role ?? null,
    sanctioned: sanctioned.some((s) => s.userId === f.id && preventsAccess(s)),
    inVoiceNow: inVoice.has(f.id.toString()),
  }));
}

/** Whether this team member has an open investigation on that conversation. */
async function openInvestigation(staffId: bigint, channelId: bigint) {
  const [row] = await db
    .select()
    .from(schema.investigations)
    .where(
      and(
        eq(schema.investigations.staffId, staffId),
        eq(schema.investigations.channelId, channelId),
        gte(schema.investigations.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(schema.investigations.id))
    .limit(1);
  return row ?? null;
}

export function registerAdminRoutes(app: FastifyInstance): void {
  // --- Who am I (without 2FA yet: it's what the panel checks to ask for setting it up) ---

  app.get('/api/admin/v1/me', async (request): Promise<StaffMe> => {
    const me = await requireStaff(request, { allowWithout2fa: true });
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, me.userId))
      .limit(1);
    if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    // It's the first thing the panel asks for when entering: one entry per session in the
    // audit log (with 2FA already set, which is when one really enters), without repeating it
    // on reload.
    if (me.twoFactorEnabled) {
      const isNew = await valkey.set(`staff:login:${me.sessionId}`, '1', 'EX', 7 * 24 * 3600, 'NX');
      if (isNew !== null) {
        await recordStaffAction({
          staffId: me.userId,
          action: 'login',
          details: { ip: clientIp(request), userAgent: request.headers['user-agent'] ?? null },
        });
      }
    }
    return {
      user: toOwnUser(user),
      role: me.role,
      twoFactorEnabled: me.twoFactorEnabled,
      // The edition, for the panel to leave out what this instance doesn't have (docs/14).
      instance,
    };
  });

  // --- Summary ---

  app.get('/api/admin/v1/stats', async (request): Promise<AdminSummary> => {
    await requireStaff(request);
    const since24h = fromTimestamp(Date.now() - 24 * 3_600_000);
    const [
      userCount,
      registered,
      newUsers,
      messages,
      serverCount,
      openReports,
      sanctionRows,
      conectados,
      inVoice,
    ] = await Promise.all([
      db.select({ n: count() }).from(schema.users),
      db.select({ n: count() }).from(schema.users).where(eq(schema.users.isAnonymous, false)),
      db.select({ n: count() }).from(schema.users).where(gte(schema.users.id, since24h)),
      db.select({ n: count() }).from(schema.messages).where(gte(schema.messages.id, since24h)),
      db.select({ n: count() }).from(schema.guilds).where(eq(schema.guilds.type, 'server')),
      db.select({ n: count() }).from(schema.reports).where(eq(schema.reports.status, 'open')),
      db
        .select()
        .from(schema.platformSanctions)
        .where(isNull(schema.platformSanctions.revokedAt))
        .limit(10_000),
      countIds('presence:sessions:*'),
      countIds('voice:user:*'),
    ]);
    return {
      users: {
        total: userCount[0]?.n ?? 0,
        registered: registered[0]?.n ?? 0,
        new24h: newUsers[0]?.n ?? 0,
      },
      online: conectados,
      inVoice: inVoice,
      messages24h: messages[0]?.n ?? 0,
      servers: serverCount[0]?.n ?? 0,
      openReports: openReports[0]?.n ?? 0,
      activeSanctions: sanctionRows.filter((s) => COUNTED_TYPES.has(s.type) && decisionInForce(s))
        .length,
    };
  });

  // --- Business (docs/06): admins only ---

  app.get('/api/admin/v1/metrics', async (request): Promise<AdminMetrics> => {
    await requireStaff(request, { admin: true });
    return computeMetrics();
  });

  // --- Reports ---

  app.get('/api/admin/v1/reports', async (request): Promise<AdminPage<AdminReportRow>> => {
    await requireStaff(request);
    const { status, before } = reportsQuery.parse(request.query);
    const rows = await db
      .select()
      .from(schema.reports)
      .where(
        and(
          eq(schema.reports.status, status),
          // A duplicate of an open report waits for it out of the queue (docs/02, duplicates).
          status === 'open' ? isNull(schema.reports.duplicateOf) : undefined,
          before === undefined ? undefined : lt(schema.reports.id, before),
        ),
      )
      // Open: the most serious first, and within, the oldest. Closed: the latest.
      .orderBy(
        ...(status === 'open'
          ? [schema.reports.priority, schema.reports.id]
          : [desc(schema.reports.id)]),
      )
      .limit(status === 'open' ? QUEUE_SIZE : PAGE_SIZE);
    // The open queue goes by priority, and a cursor by id doesn't work for that: it comes out
    // whole (up to QUEUE_SIZE). The closed ones, by date, are paginated.
    const items = await adminReports(rows);
    if (status !== 'open') return page(items);
    // Capped at QUEUE_SIZE, its length isn't how many are open: the count goes apart, the
    // same one the summary makes (index-only over `reports_queue_idx`), so the tab, the queue
    // and the sidebar badge say the same number. Below the cap, the length already is.
    const total =
      rows.length < QUEUE_SIZE
        ? rows.length
        : ((
            await db
              .select({ n: count() })
              .from(schema.reports)
              .where(and(eq(schema.reports.status, 'open'), isNull(schema.reports.duplicateOf)))
          )[0]?.n ?? rows.length);
    return { items, next: null, total };
  });

  app.get('/api/admin/v1/reports/:id', async (request): Promise<AdminReport> => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const [row] = await db.select().from(schema.reports).where(eq(schema.reports.id, id)).limit(1);
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_REPORT, 404);

    // Opening a report is seeing content: it's recorded.
    await recordStaffAction({
      staffId: me.userId,
      action: 'report_view',
      targetType: 'report',
      targetId: row.id,
    });

    const [base] = await adminReports([row]);
    const [sanctionRow] = row.sanctionId
      ? await db
          .select()
          .from(schema.platformSanctions)
          .where(eq(schema.platformSanctions.id, row.sanctionId))
          .limit(1)
      : [];
    const others =
      row.targetUserId === null
        ? [{ n: 0 }]
        : await db
            .select({ n: count() })
            .from(schema.reports)
            .where(eq(schema.reports.targetUserId, row.targetUserId));
    // The sanctions issued from this report: the panel says their type in its language next
    // to the resolution, which is the staff's free text. Narrowed by the target (indexed on
    // `user_id` / `guild_id`) and then by the report.
    const targets = [
      ...(row.targetUserId === null ? [] : [eq(schema.platformSanctions.userId, row.targetUserId)]),
      ...(row.guildId === null ? [] : [eq(schema.platformSanctions.guildId, row.guildId)]),
    ];
    const issued =
      targets.length === 0
        ? []
        : await db
            .select()
            .from(schema.platformSanctions)
            .where(and(or(...targets), eq(schema.platformSanctions.reportId, row.id)))
            .orderBy(asc(schema.platformSanctions.id))
            .limit(10);
    // The sanctions they've had (warnings included) and, apart, the content removals: a removal
    // isn't a sanction (docs/02, reading the table).
    const previous =
      row.targetUserId === null
        ? []
        : await db
            .select({ type: schema.platformSanctions.type, n: count() })
            .from(schema.platformSanctions)
            .where(eq(schema.platformSanctions.userId, row.targetUserId))
            .groupBy(schema.platformSanctions.type)
            .limit(10);
    const previousOf = (removal: boolean) =>
      previous
        .filter((p) => (p.type === 'content_removal') === removal)
        .reduce((total, p) => total + p.n, 0);
    const holder =
      row.legalHoldBy === null
        ? null
        : ((await adminUsers([row.legalHoldBy])).get(row.legalHoldBy.toString()) ?? null);
    if (!base) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    // What can be removed from the report, as it is now: a person's profile or a bot's
    // (Klang 0.0.28: an application's report is its bot's), with the pronouns, the links and
    // the per-server profiles (P2, P3, P5).
    const profileOf = row.targetType === 'user' || row.targetType === 'application';
    const [[profileRow], guildProfiles] =
      profileOf && row.targetUserId !== null
        ? await Promise.all([
            db
              .select({
                displayName: schema.users.displayName,
                username: schema.users.username,
                avatarUrl: schema.users.avatarUrl,
                bannerUrl: schema.users.bannerUrl,
                bio: schema.users.bio,
                pronouns: schema.users.pronouns,
                profileLinks: schema.users.profileLinks,
              })
              .from(schema.users)
              .where(eq(schema.users.id, row.targetUserId))
              .limit(1),
            adminGuildProfilesOf(row.targetUserId),
          ])
        : [[], []];
    const profileNow: AdminPublicProfile | undefined = profileRow && {
      ...profileRow,
      profileLinks: storedProfileLinks(profileRow.profileLinks),
      guildProfiles,
    };
    const [serverNow] =
      row.targetType === 'guild' && row.guildId !== null
        ? await db
            .select({
              id: schema.guilds.id,
              name: schema.guilds.name,
              iconUrl: schema.guilds.iconUrl,
              bannerUrl: schema.guilds.bannerUrl,
            })
            .from(schema.guilds)
            .where(eq(schema.guilds.id, row.guildId))
            .limit(1)
        : [];
    const webhook =
      row.targetType === 'message' ? await reportWebhook(row.messageId, row.guildId) : null;
    return {
      webhook,
      profileNow: profileNow ?? null,
      serverNow: serverNow
        ? { ...serverNow, id: serverNow.id.toString(), name: serverNow.name ?? '' }
        : null,
      ...base,
      snapshot: (row.snapshot as ReportSnapshot | null) ?? null,
      resolution: row.resolution,
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      sanction: sanctionRow ? ((await adminSanctions([sanctionRow]))[0] ?? null) : null,
      sanctionsIssued: await adminSanctions(issued),
      othersFromSame: Math.max(0, (others[0]?.n ?? 1) - 1),
      previousSanctions: previousOf(false),
      previousRemovals: previousOf(true),
      outcome: row.outcome,
      duplicateOf: row.duplicateOf?.toString() ?? null,
      publicComment: row.publicComment,
      legalHold:
        row.legalHoldUntil === null || row.legalHoldReason === null
          ? null
          : { until: row.legalHoldUntil.toISOString(), reason: row.legalHoldReason, by: holder },
    };
  });

  /**
   * Removing an incoming webhook (0.0.23, docs/02): its URL stops working right away; what it
   * published stays (each message is removed on its own, with its decision). In the staff's
   * log (`webhook_remove`), with its name, server and channel; the token is never written.
   */
  app.post('/api/admin/v1/webhooks/:id/remove', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const body = removeWebhookSchema.parse(request.body);
    const [row] = await db
      .select()
      .from(schema.webhooks)
      .where(eq(schema.webhooks.id, id))
      .limit(1);
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
    await deleteWebhook(row, null);
    await recordStaffAction({
      staffId: me.userId,
      action: 'webhook_remove',
      targetType: 'webhook',
      targetId: row.id,
      reason: body.reason,
      details: {
        name: row.name,
        guild: row.guildId.toString(),
        channel: row.channelId.toString(),
        creator: row.creatorId?.toString() ?? null,
        report: body.reportId?.toString() ?? null,
      },
    });
    return reply.status(204).send();
  });

  app.post('/api/admin/v1/reports/:id/assign', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    await db.update(schema.reports).set({ assignedTo: me.userId }).where(eq(schema.reports.id, id));
    return reply.status(204).send();
  });

  /**
   * Closing a report with its outcome (docs/02, reports: the outcome): `status` comes from it,
   * `resolution` is the internal note, `publicComment` what the reporter reads. A duplicate
   * takes its original's status (following the chain to it) and its reporter is told the
   * original's outcome; closing an original closes its open duplicates with it.
   */
  app.post('/api/admin/v1/reports/:id/resolve', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const body = resolveReportSchema.parse(request.body);
    const reportId = id;
    const [current] = await db
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.id, reportId))
      .limit(1);
    if (!current) throw new ApiError(ErrorCode.UNKNOWN_REPORT, 404);
    const appeal = current.targetType === 'appeal';
    const outcome: ReportOutcome =
      body.outcome ?? outcomeFromStatus(body.status ?? 'resolved', appeal);
    if (outcome !== 'duplicate' && APPEAL_OUTCOMES.has(outcome) !== appeal) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        outcome: appeal
          ? 'An appeal ends upheld or reversed (or as a duplicate).'
          : 'Upheld and reversed are only for appeals.',
      });
    }

    // A duplicate points always at the original: the chain is followed.
    let original: ReportRow | null = null;
    if (outcome === 'duplicate') {
      let next = body.duplicateOf === undefined ? NO_ID : internalId(body.duplicateOf);
      for (let hop = 0; hop < DUPLICATE_HOPS; hop++) {
        if (next === reportId) break;
        const [found] = await db
          .select()
          .from(schema.reports)
          .where(eq(schema.reports.id, next))
          .limit(1);
        if (!found) break;
        if (found.duplicateOf === null) {
          original = found;
          break;
        }
        next = found.duplicateOf;
      }
      if (original === null || original.id === reportId) {
        throw new ApiError(ErrorCode.INVALID_BODY, 400, {
          duplicateOf: 'Another report, which exists (not this one).',
        });
      }
      // Of the same kind: a message's report with a message's, an appeal with an appeal. The
      // duplicate takes its original's status and outcome, and an appeal "dismissed" by a
      // message report's outcome (or the other way round) would mean nothing (docs/09, the
      // 0.0.22 review).
      if (original.targetType !== current.targetType) {
        throw new ApiError(ErrorCode.INVALID_BODY, 400, {
          duplicateOf:
            'A duplicate of something of the same kind (a report of the same target, or an appeal).',
        });
      }
    }

    const now = new Date();
    const status =
      original === null
        ? statusFromOutcome(outcome as Exclude<ReportOutcome, 'duplicate'>)
        : original.status;
    const { row, duplicates } = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(schema.reports)
        .set({
          status,
          outcome,
          duplicateOf: original?.id ?? null,
          publicComment: body.publicComment ?? null,
          resolution: body.resolution,
          resolvedAt: status === 'open' ? null : now,
          assignedTo: me.userId,
        })
        .where(eq(schema.reports.id, reportId))
        .returning();
      if (!updated) throw new ApiError(ErrorCode.UNKNOWN_REPORT, 404);
      // Its open duplicates close with it (500 at most in one go).
      const waiting =
        original !== null || status === 'open'
          ? []
          : await tx
              .select({ id: schema.reports.id })
              .from(schema.reports)
              .where(
                and(eq(schema.reports.duplicateOf, reportId), eq(schema.reports.status, 'open')),
              )
              .limit(500);
      const closed =
        waiting.length === 0
          ? []
          : await tx
              .update(schema.reports)
              .set({ status, resolvedAt: now })
              .where(
                inArray(
                  schema.reports.id,
                  waiting.map((w) => w.id),
                ),
              )
              .returning();
      return { row: updated, duplicates: closed };
    });
    await recordStaffAction({
      staffId: me.userId,
      action: status === 'dismissed' ? 'report_dismiss' : 'report_resolve',
      targetType: 'report',
      targetId: row.id,
      reason: body.resolution,
      details: {
        outcome,
        duplicateOf: original?.id.toString() ?? null,
        duplicatesClosed: duplicates.length,
      },
    });
    // Whoever reported is told the outcome of what they reported: a duplicate's, its
    // original's, with the original's comment.
    const told = original ?? row;
    await notifyReporter(
      [row, ...duplicates].map((report) => ({
        report,
        outcome: told.outcome === 'duplicate' ? null : told.outcome,
        comment: original === null && report.id === row.id ? row.publicComment : told.publicComment,
      })),
    );
    return reply.status(204).send();
  });

  // --- Users ---

  app.get('/api/admin/v1/users', async (request): Promise<AdminPage<AdminUserRow>> => {
    await requireStaff(request);
    const { q, before, filter } = usersQuery.parse(request.query);
    const pattern = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : null;
    // A number finds by either id: the internal one or the compatible one the app copies.
    const wantedId = searchedId(q);
    // Online, in voice or sanctioned: first who, and then the search and the page over those ids.
    let onlyIds: bigint[] | null = null;
    if (filter === 'online') {
      onlyIds = await keyIds('presence:sessions:*', 2000);
    }
    if (filter === 'voice') onlyIds = await keyIds('voice:user:*', 2000);
    if (filter === 'sanctioned') {
      const live = await db
        .select()
        .from(schema.platformSanctions)
        .where(
          and(
            isNull(schema.platformSanctions.revokedAt),
            inArray(schema.platformSanctions.type, ['ban', 'suspension']),
          ),
        )
        .limit(10_000);
      onlyIds = [
        ...new Set(
          live.filter((s) => preventsAccess(s)).flatMap((s) => (s.userId ? [s.userId] : [])),
        ),
      ];
    }
    if (onlyIds?.length === 0) return { items: [], next: null };
    const rows = await db
      .select()
      .from(schema.users)
      .where(
        and(
          pattern === null
            ? undefined
            : or(
                ilike(schema.users.username, pattern),
                ilike(schema.users.displayName, pattern),
                ilike(schema.users.email, pattern),
                wantedId === null ? undefined : eq(schema.users.id, wantedId),
              ),
          before === undefined ? undefined : lt(schema.users.id, before),
          onlyIds === null ? undefined : inArray(schema.users.id, onlyIds),
        ),
      )
      .orderBy(desc(schema.users.id))
      .limit(PAGE_SIZE);
    return page(await toAdminUserRows(rows));
  });

  app.get('/api/admin/v1/users/:id', async (request): Promise<AdminUserDetail> => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const userId = id;
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
    if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    await recordStaffAction({
      staffId: me.userId,
      action: 'user_view',
      targetType: 'user',
      targetId: userId,
    });

    const [
      [row],
      liveSessions,
      memberships,
      sanctionRows,
      received,
      made,
      voiceGuild,
      plan,
      modifiedClient,
      bloqueosDeAlta,
      signupFlag,
      counts,
      openReport,
      bots,
    ] = await Promise.all([
      toAdminUserRows([user]),
      db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.userId, userId))
        .orderBy(desc(schema.sessions.createdAt))
        .limit(20),
      db
        .select({
          guild: schema.guilds,
          closedAt: schema.guildMembers.closedAt,
          // Their profile in each server (Klang 0.0.28, P3), in the same read.
          avatarUrl: schema.guildMembers.avatarUrl,
          bannerUrl: schema.guildMembers.bannerUrl,
          bio: schema.guildMembers.bio,
        })
        .from(schema.guildMembers)
        .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
        .where(eq(schema.guildMembers.userId, userId))
        .limit(400),
      db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.userId, userId))
        .orderBy(desc(schema.platformSanctions.id))
        .limit(50),
      db
        .select()
        .from(schema.reports)
        .where(eq(schema.reports.targetUserId, userId))
        .orderBy(desc(schema.reports.id))
        .limit(20),
      db.select({ n: count() }).from(schema.reports).where(eq(schema.reports.reporterId, userId)),
      valkey.get(`voice:user:${userId.toString()}`),
      planOf(db, userId),
      modifiedClientOf(userId),
      signupBlocksOf(userId),
      signupFlagOf(userId),
      relationshipCounts(userId),
      openReportAbout(userId),
      botStandingOf(userId),
    ]);
    if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

    // The conversations: only metadata (with whom and when), never the content.
    const privateGuilds = memberships.map((m) => m.guild).filter((g) => g.type !== 'server');
    // Whether they have it closed in their list (docs/02, closing a DM): it's still read the same.
    const closedAtByGuild = new Map(memberships.map((m) => [m.guild.id, m.closedAt]));
    const privateIds = privateGuilds.map((g) => g.id);
    const [channelRows, privateMembers] =
      privateIds.length === 0
        ? [[], []]
        : await Promise.all([
            db
              .select()
              .from(schema.channels)
              .where(
                and(
                  inArray(schema.channels.guildId, privateIds),
                  ne(schema.channels.type, 'thread'),
                ),
              )
              .limit(privateIds.length),
            db
              .select({ guildId: schema.guildMembers.guildId, userId: schema.guildMembers.userId })
              .from(schema.guildMembers)
              .where(inArray(schema.guildMembers.guildId, privateIds))
              .limit(privateIds.length * 10),
          ]);
    const who = await adminUsers(privateMembers.map((m) => m.userId));
    const conversations: AdminConversation[] = privateGuilds.flatMap((g) => {
      const channel = channelRows.find((c) => c.guildId === g.id);
      if (!channel) return [];
      const members = privateMembers
        .filter((m) => m.guildId === g.id && m.userId !== userId)
        .flatMap((m) => who.get(m.userId.toString()) ?? []);
      return [
        {
          channelId: channel.id.toString(),
          guildId: g.id.toString(),
          type: g.type === 'dm' ? 'dm' : 'group',
          name: g.name ?? members.map((m) => m.displayName).join(', '),
          members,
          lastMessageAt:
            channel.lastMessageId === null
              ? null
              : new Date(timestampOf(channel.lastMessageId)).toISOString(),
          closedAt: closedAtByGuild.get(g.id)?.toISOString() ?? null,
        },
      ];
    });

    // Next to each live session, how many other accounts share its IP or device now.
    const live = liveSessions.filter((s) => s.expiresAt > new Date());
    const shared = await sharedCounts(userId, live);
    const sharedBySession = new Map(live.map((s, i) => [s.id, shared[i]]));

    let inVoice: AdminUserDetail['inVoice'] = null;
    if (voiceGuild !== null) {
      const raw = await valkey.hget(`voice:guild:${voiceGuild}`, userId.toString());
      if (raw !== null)
        inVoice = {
          guildId: voiceGuild,
          channelId: (JSON.parse(raw) as { channelId: string }).channelId,
        };
    }

    return {
      ...row,
      bio: user.bio,
      bannerUrl: user.bannerUrl,
      pronouns: user.pronouns,
      profileLinks: storedProfileLinks(user.profileLinks),
      guildProfiles: memberships.flatMap((m): AdminGuildProfile[] =>
        m.guild.type === 'server' &&
        (m.avatarUrl !== null || m.bannerUrl !== null || m.bio !== null)
          ? [
              {
                guildId: m.guild.id.toString(),
                guildName: m.guild.name ?? '',
                avatarUrl: m.avatarUrl,
                bannerUrl: m.bannerUrl,
                bio: m.bio,
              },
            ]
          : [],
      ),
      twoFactorEnabled: user.twoFactorEnabled,
      plan,
      sessions: liveSessions.map((s) => {
        const counted = sharedBySession.get(s.id);
        return {
          id: s.id.toString(),
          ipAddress: s.ipAddress,
          userAgent: s.userAgent,
          createdAt: s.createdAt.toISOString(),
          expiresAt: s.expiresAt.toISOString(),
          ...(counted === undefined ? {} : { sharedCounts: counted }),
        };
      }),
      servers: memberships
        .map((m) => m.guild)
        .filter((g) => g.type === 'server')
        .map((g) => ({ id: g.id.toString(), name: g.name ?? '', isOwner: g.ownerId === userId })),
      conversations: conversations,
      inVoice: inVoice,
      sanctions: await adminSanctions(sanctionRows),
      reportsReceived: await adminReports(received),
      reportsMade: made[0]?.n ?? 0,
      modifiedClient: modifiedClient,
      signupBlocks: bloqueosDeAlta,
      signupFlag,
      relationshipCounts: counts,
      openReportId: openReport?.toString() ?? null,
      botDeveloper: bots.botDeveloper,
      applicationCount: bots.applicationCount,
    };
  });

  // --- Servers ---

  async function adminServers(
    rows: readonly (typeof schema.guilds.$inferSelect)[],
  ): Promise<AdminServerRow[]> {
    const owners = await adminUsers(rows.map((f) => f.ownerId));
    const [suspended, voiceCounts] = await Promise.all([
      Promise.all(rows.map((f) => isGuildSuspended(f.id))),
      Promise.all(rows.map((f) => valkey.hlen(`voice:guild:${f.id.toString()}`))),
    ]);
    return rows.map((f, i) => ({
      id: f.id.toString(),
      name: f.name ?? '',
      iconUrl: f.iconUrl,
      memberCount: f.memberCount,
      owner: f.ownerId === null ? null : (owners.get(f.ownerId.toString()) ?? null),
      createdAt: new Date(timestampOf(f.id)).toISOString(),
      suspended: suspended[i] ?? false,
      inVoice: voiceCounts[i] ?? 0,
      discovery: {
        enabled: f.discoverable,
        featured: f.discoveryFeaturedAt !== null,
        hidden: f.discoveryHiddenAt !== null,
      },
    }));
  }

  app.get('/api/admin/v1/guilds', async (request): Promise<AdminPage<AdminServerRow>> => {
    await requireStaff(request);
    const { q, before, discovery: descubrir } = guildsQuery.parse(request.query);
    const pattern = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : null;
    // By name or, with a number, by either id (0.0.32): what someone pastes to support.
    const wantedId = searchedId(q);
    const rows = await db
      .select()
      .from(schema.guilds)
      .where(
        and(
          eq(schema.guilds.type, 'server'),
          pattern === null
            ? undefined
            : or(
                ilike(schema.guilds.name, pattern),
                wantedId === null ? undefined : eq(schema.guilds.id, wantedId),
              ),
          descubrir === undefined ? undefined : discoveryFilter(descubrir),
          before === undefined ? undefined : lt(schema.guilds.id, before),
        ),
      )
      .orderBy(desc(schema.guilds.id))
      .limit(PAGE_SIZE);
    return page(await adminServers(rows));
  });

  app.get('/api/admin/v1/guilds/:id', async (request): Promise<AdminServerDetail> => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const guildId = id;
    const [guild] = await db
      .select()
      .from(schema.guilds)
      .where(and(eq(schema.guilds.id, guildId), eq(schema.guilds.type, 'server')))
      .limit(1);
    if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    await recordStaffAction({
      staffId: me.userId,
      action: 'guild_view',
      targetType: 'guild',
      targetId: guildId,
    });

    const [[row], channelRows, roles, auditRows, sanctionRows, reportRows] = await Promise.all([
      adminServers([guild]),
      db
        .select()
        .from(schema.channels)
        // Its channels, without its threads (docs/02, threads): the partial index.
        .where(and(eq(schema.channels.guildId, guildId), ne(schema.channels.type, 'thread')))
        .orderBy(schema.channels.position)
        .limit(500),
      db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.guildId, guildId))
        .orderBy(desc(schema.roles.position))
        .limit(250),
      db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.guildId, guildId))
        .orderBy(desc(schema.auditLogs.id))
        .limit(50),
      db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.guildId, guildId))
        .orderBy(desc(schema.platformSanctions.id))
        .limit(50),
      db
        .select()
        .from(schema.reports)
        .where(eq(schema.reports.guildId, guildId))
        .orderBy(desc(schema.reports.id))
        .limit(20),
    ]);
    if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    const actors = await adminUsers(auditRows.map((a) => a.actorId));
    const tier = effectiveTier(guild);
    const reason = await unlistedReason(guild);
    const pause = activeJoinsPause(
      guild.joinsPausedUntil,
      guild.joinsPausedByAlert,
      Date.now(),
      guild.joinsPausedByStaff,
    );
    return {
      ...row,
      discovery: {
        enabled: guild.discoverable,
        description: guild.discoveryDescription,
        category: guild.discoveryCategory,
        tags: guild.discoveryTags,
        hiddenAt: guild.discoveryHiddenAt?.toISOString() ?? null,
        featuredAt: guild.discoveryFeaturedAt?.toISOString() ?? null,
        visible: reason === null,
        reason,
      },
      bannerUrl: guild.bannerUrl,
      tier,
      tierExpiresAt: tier === 0 ? null : (guild.tierExpiresAt?.toISOString() ?? null),
      channels: channelRows.map((c) => ({ id: c.id.toString(), name: c.name, type: c.type })),
      roles: roles.map((r) => ({ id: r.id.toString(), name: r.name, color: r.color })),
      auditLog: auditRows.map((a) => ({
        id: a.id.toString(),
        action: a.action,
        actor: a.actorId === null ? null : (actors.get(a.actorId.toString()) ?? null),
        targetId: a.targetId?.toString() ?? null,
        createdAt: a.createdAt.toISOString(),
      })),
      sanctions: await adminSanctions(sanctionRows),
      reports: await adminReports(reportRows),
      joinsPause: pause === null ? null : { ...pause, staff: pause.staff === true },
    };
  });

  // --- Conversation content: only with an investigation ---

  /**
   * What a conversation is about: the type, who's in it (in a DM or a group) or which server
   * the channel belongs to. It's metadata, like a user profile's: it's visible without an
   * investigation, and viewing it goes in the audit log (`channel_view`, like `user_view`).
   */
  app.get('/api/admin/v1/channels/:id', async (request): Promise<AdminChannel> => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const channelId = id;
    const [row] = await db
      .select({ channel: schema.channels, guild: schema.guilds })
      .from(schema.channels)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
      .where(eq(schema.channels.id, channelId))
      .limit(1);
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    const { channel, guild } = row;
    await recordStaffAction({
      staffId: me.userId,
      action: 'channel_view',
      targetType: 'channel',
      targetId: channelId,
    });

    const isServer = guild.type === 'server';
    // In a server its members aren't listed: that's what its profile is for.
    const participants = isServer
      ? []
      : await db
          .select({ userId: schema.guildMembers.userId })
          .from(schema.guildMembers)
          .where(eq(schema.guildMembers.guildId, guild.id))
          .orderBy(schema.guildMembers.userId)
          .limit(100);
    const who = await adminUsers(participants.map((m) => m.userId));
    return {
      id: channel.id.toString(),
      guildId: guild.id.toString(),
      type: isServer ? 'server' : guild.type === 'dm' ? 'dm' : 'group',
      name: isServer ? channel.name : guild.type === 'dm' ? null : guild.name,
      iconUrl: guild.type === 'dm' ? null : guild.iconUrl,
      server: isServer ? { id: guild.id.toString(), name: guild.name ?? '' } : null,
      participants: participants.flatMap((m) => who.get(m.userId.toString()) ?? []),
      lastMessageAt:
        channel.lastMessageId === null
          ? null
          : new Date(timestampOf(channel.lastMessageId)).toISOString(),
    };
  });

  app.get('/api/admin/v1/investigations', async (request): Promise<AdminInvestigation[]> => {
    const me = await requireStaff(request);
    const rows = await db
      .select()
      .from(schema.investigations)
      .where(
        and(
          eq(schema.investigations.staffId, me.userId),
          gte(schema.investigations.expiresAt, new Date()),
        ),
      )
      .orderBy(desc(schema.investigations.id))
      .limit(50);
    return rows.map((f) => ({
      id: f.id.toString(),
      channelId: f.channelId?.toString() ?? null,
      userId: f.userId?.toString() ?? null,
      reason: f.reason,
      expiresAt: f.expiresAt.toISOString(),
    }));
  });

  app.post('/api/admin/v1/investigations', async (request, reply) => {
    const me = await requireStaff(request);
    const { channelId, userId, reason } = createInvestigationSchema.parse(request.body);
    // On a conversation (its content) or, from 0.0.22, on an account (its named
    // relationships, and nothing else: docs/02, the relationships of an account).
    const target =
      channelId !== undefined
        ? await db
            .select({ id: schema.channels.id })
            .from(schema.channels)
            .where(eq(schema.channels.id, internalId(channelId)))
            .limit(1)
        : await db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(eq(schema.users.id, internalId(userId ?? '')))
            .limit(1);
    const [found] = target;
    if (!found) {
      throw new ApiError(
        channelId !== undefined ? ErrorCode.UNKNOWN_CHANNEL : ErrorCode.UNKNOWN_USER,
        404,
      );
    }
    const [row] = await db
      .insert(schema.investigations)
      .values({
        id: generate(),
        staffId: me.userId,
        channelId: channelId === undefined ? null : found.id,
        userId: channelId === undefined ? found.id : null,
        reason,
        expiresAt: new Date(Date.now() + INVESTIGATION_HOURS * 3_600_000),
      })
      .returning();
    if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    await recordStaffAction({
      staffId: me.userId,
      action: 'investigation_open',
      targetType: channelId === undefined ? 'user' : 'channel',
      targetId: found.id,
      reason,
      ...(channelId === undefined ? { details: { user: found.id.toString() } } : {}),
    });
    return reply.status(201).send({
      id: row.id.toString(),
      channelId: row.channelId?.toString() ?? null,
      userId: row.userId?.toString() ?? null,
      reason,
      expiresAt: row.expiresAt.toISOString(),
    } satisfies AdminInvestigation);
  });

  /**
   * Closing one's own investigation on a conversation now, without waiting for it to expire:
   * from then on another one (with its reason) has to be opened to read it. Only the
   * closer's. If they had none open, 204 without recording anything.
   */
  app.post('/api/admin/v1/channels/:id/investigation/close', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const channelId = id;
    const [channel] = await db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .limit(1);
    if (!channel) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    // `investigations` isn't a log: it can be shortened. The log is the row below.
    const now = new Date();
    const closed = await db
      .update(schema.investigations)
      .set({ expiresAt: now })
      .where(
        and(
          eq(schema.investigations.staffId, me.userId),
          eq(schema.investigations.channelId, channelId),
          gte(schema.investigations.expiresAt, now),
        ),
      )
      .returning({ id: schema.investigations.id });
    if (closed.length > 0) {
      await recordStaffAction({
        staffId: me.userId,
        action: 'investigation_close',
        targetType: 'channel',
        targetId: channelId,
        details: { investigations: closed.map((c) => c.id.toString()) },
      });
    }
    return reply.status(204).send();
  });

  app.get(
    '/api/admin/v1/channels/:id/messages',
    async (request): Promise<AdminPage<AdminMessage>> => {
      const me = await requireStaff(request);
      const { id } = idParams.parse(request.params);
      const { before } = listQuery.parse(request.query);
      const investigation = await openInvestigation(me.userId, id);
      if (!investigation) throw new ApiError(ErrorCode.NEEDS_INVESTIGATION, 403);

      // Each page read is a content access: it's recorded, with its investigation.
      await recordStaffAction({
        staffId: me.userId,
        action: 'content_view',
        targetType: 'channel',
        targetId: id,
        details: { investigation: investigation.id.toString(), cursor: before?.toString() ?? null },
      });

      const messages = await listMessages({
        channelId: id,
        viewerId: me.userId,
        before,
        limit: PAGE_SIZE,
      });
      return page(
        messages.map((m) => ({
          id: m.id,
          author: m.author
            ? {
                id: m.author.id,
                username: m.author.username,
                displayName: m.author.displayName,
                avatarUrl: m.author.avatarUrl,
              }
            : null,
          content: m.deletedAt === null ? m.content : '',
          createdAt: m.createdAt,
          deletedAt: m.deletedAt,
          attachments: m.attachments.map((a) => ({
            filename: a.filename,
            url: a.url,
            contentType: a.contentType,
          })),
          // A poll's end notice says it here: its `content` is empty (docs/02, polls).
          ...(m.pollEnd === undefined ? {} : { pollEnd: m.pollEnd }),
        })),
      );
    },
  );

  // --- The team and its audit log (admins only) ---

  app.get('/api/admin/v1/staff', async (request): Promise<AdminStaffMember[]> => {
    await requireStaff(request, { admin: true });
    const rows = await db
      .select({ staff: schema.staffMembers, user: schema.users })
      .from(schema.staffMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.staffMembers.userId))
      .limit(500);
    return rows.map(({ staff, user }) => ({
      user: toAdminUser(user),
      role: staff.role,
      twoFactorEnabled: user.twoFactorEnabled,
      createdAt: staff.createdAt.toISOString(),
    }));
  });

  app.put('/api/admin/v1/staff/:id', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { role } = updateStaffSchema.parse(request.body);
    const userId = id;
    // Nobody removes (or changes) their own role: the panel could be left without admins.
    if (userId === me.userId) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    // Only an account that exists and is registered joins the team: a guest one lives in a
    // browser and can't set up 2FA, so it could never use the panel.
    if (role !== null) {
      const [target] = await db
        .select({ isAnonymous: schema.users.isAnonymous })
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .limit(1);
      if (!target) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
      if (target.isAnonymous) {
        throw new ApiError(ErrorCode.INVALID_BODY, 400, {
          account: 'An unregistered account can’t be on the team.',
        });
      }
    }
    if (role === null) {
      await db.delete(schema.staffMembers).where(eq(schema.staffMembers.userId, userId));
    } else {
      await db
        .insert(schema.staffMembers)
        .values({ userId, role, createdBy: me.userId })
        .onConflictDoUpdate({ target: schema.staffMembers.userId, set: { role } });
    }
    await recordStaffAction({
      staffId: me.userId,
      action: 'staff_update',
      targetType: 'user',
      targetId: userId,
      details: { role: role },
    });
    return reply.status(204).send();
  });
}
