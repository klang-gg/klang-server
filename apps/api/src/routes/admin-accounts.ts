/**
 * What the 0.0.22 panel does with an account, a server and a report besides deciding (docs/09,
 * the panel in 0.0.22; docs/02): internal notes, a report's legal hold, an account's
 * relationships, the accounts that share a session's IP or device, closing an account's
 * sessions, pausing a server's joins, and the audit log with its filters and its per-target
 * tabs.
 *
 * Privacy (docs/18, idea 4 and 11): the counts are for the whole staff; who the people are
 * (the named relationships, the shared accounts) only with a basis, and each read in the log.
 */
import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  schema,
} from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  JOIN_PAUSE_DURATIONS,
  LEGAL_HOLD_MAX_YEARS,
  RELATIONSHIPS_REMOVE_MAX,
  STAFF_NOTE_DAYS,
  createStaffNoteSchema,
  fromTimestamp,
  generate,
  ipBlockValue,
  legalHoldSchema,
  liftLegalHoldSchema,
  relationshipsQuerySchema,
  removeRelationshipsSchema,
  sharedAccountsSchema,
  staffNotesQuerySchema,
  staffReasonSchema,
  type AdminLogRow,
  type AdminPage,
  type AdminPerson,
  type AdminRelationship,
  type AdminRelationshipCounts,
  type AdminSharedCounts,
  type AdminStaffNote,
  type RelationshipListType,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { PAGE_SIZE } from '../admin-views.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser, revokeGatewayTickets } from '../gateway.js';
import { readStaffDetails } from '../legacy-stored.js';
import { pauseJoins, resumeJoins } from '../raid-protection.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { anyIdSchema, internalId } from '../staff-ids.js';
import {
  adminUsers,
  assertNotStaff,
  recordStaffAction,
  requireStaff,
  toAdminUser,
  type StaffAction,
} from '../staff.js';

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });

// --- Internal notes ---

async function notesOf(targetType: 'report' | 'decision', targetId: bigint) {
  const rows = await db
    .select()
    .from(schema.staffNotes)
    .where(
      and(eq(schema.staffNotes.targetType, targetType), eq(schema.staffNotes.targetId, targetId)),
    )
    .orderBy(schema.staffNotes.id)
    .limit(100);
  const who = await adminUsers(rows.map((n) => n.staffId));
  return rows.map((n): AdminStaffNote => ({
    id: n.id.toString(),
    staff: who.get(n.staffId.toString()) ?? null,
    body: n.body,
    createdAt: n.createdAt.toISOString(),
    expiresAt: n.expiresAt.toISOString(),
  }));
}

async function assertNoteTarget(targetType: 'report' | 'decision', targetId: bigint) {
  const table = targetType === 'report' ? schema.reports : schema.platformSanctions;
  const [row] = await db
    .select({ id: table.id })
    .from(table)
    .where(eq(table.id, targetId))
    .limit(1);
  if (!row) {
    throw new ApiError(
      targetType === 'report' ? ErrorCode.UNKNOWN_REPORT : ErrorCode.UNKNOWN_SANCTION,
      404,
    );
  }
}

/** The expired notes, deleted (the triggers only allow these): once an hour, one API. */
export async function cleanExpiredStaffNotes(now = new Date()): Promise<number> {
  let deleted = 0;
  for (;;) {
    const candidates = db
      .select({ id: schema.staffNotes.id })
      .from(schema.staffNotes)
      .where(lt(schema.staffNotes.expiresAt, now))
      .limit(1000);
    const rows = await db
      .delete(schema.staffNotes)
      .where(inArray(schema.staffNotes.id, candidates))
      .returning({ id: schema.staffNotes.id });
    deleted += rows.length;
    if (rows.length < 1000) return deleted;
  }
}

// --- Relationships ---

/** How many of each, capped at 10 000 each (docs/02): "more than 10 000". */
const COUNT_CAP = 10_000;

async function capped(where: ReturnType<typeof and>): Promise<number> {
  const sub = db
    .select({ one: schema.relationships.targetId })
    .from(schema.relationships)
    .where(where)
    .limit(COUNT_CAP + 1)
    .as('capped');
  const [row] = await db.select({ n: count() }).from(sub);
  return row?.n ?? 0;
}

/** The counts of an account's relationships, for the whole staff (in its page). */
export async function relationshipCounts(userId: bigint): Promise<AdminRelationshipCounts> {
  const of = (type: RelationshipListType) =>
    capped(and(eq(schema.relationships.userId, userId), eq(schema.relationships.type, type)));
  const [friends, incoming, outgoing, blocked, blockedBy] = await Promise.all([
    of('friend'),
    of('pending_incoming'),
    of('pending_outgoing'),
    of('blocked'),
    // By `relationships_blocked_target_idx`: the only one-way row.
    capped(
      and(eq(schema.relationships.targetId, userId), eq(schema.relationships.type, 'blocked')),
    ),
  ]);
  const all = [friends, incoming, outgoing, blocked, blockedBy];
  const cap = (n: number) => Math.min(n, COUNT_CAP);
  return {
    friends: cap(friends),
    incoming: cap(incoming),
    outgoing: cap(outgoing),
    blocked: cap(blocked),
    blockedBy: cap(blockedBy),
    ...(all.some((n) => n > COUNT_CAP) ? { capped: true } : {}),
  };
}

/**
 * An open report about the account (`reports_open_target_user_idx`), or null. An appeal isn't
 * one: it points at the appellant, and appealing would otherwise open their own social graph
 * to the staff (docs/09, the 0.0.22 review).
 */
export async function openReportAbout(userId: bigint): Promise<bigint | null> {
  const [row] = await db
    .select({ id: schema.reports.id })
    .from(schema.reports)
    .where(
      and(
        eq(schema.reports.targetUserId, userId),
        eq(schema.reports.status, 'open'),
        ne(schema.reports.targetType, 'appeal'),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** Why the named list can be seen: an open report, or an own investigation on the account. */
async function relationshipsBasis(
  staffId: bigint,
  userId: bigint,
): Promise<{ report: string } | { investigation: string } | null> {
  const report = await openReportAbout(userId);
  if (report !== null) return { report: report.toString() };
  const [investigation] = await db
    .select({ id: schema.investigations.id })
    .from(schema.investigations)
    .where(
      and(
        eq(schema.investigations.staffId, staffId),
        eq(schema.investigations.userId, userId),
        gte(schema.investigations.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(schema.investigations.id))
    .limit(1);
  return investigation ? { investigation: investigation.id.toString() } : null;
}

/** The other side of a relationship row: the same friendship seen from the other person. */
const MIRROR = {
  friend: 'friend',
  pending_incoming: 'pending_outgoing',
  pending_outgoing: 'pending_incoming',
} as const;

// --- Shared IPs and devices ---

/** The IP as the signup block keeps it: what identifies someone (never a private one). */
function countableIp(ip: string | null): string | null {
  if (ip === null || ip === '') return null;
  return ipBlockValue(ip) === null ? null : ip;
}

/**
 * Next to each live session: how many **other** accounts have a live session with the same
 * IP (exact) or the same device now, and how many signup blocks in force carry its IP or its
 * device (docs/02, accounts that share an IP or a device). Only from what's already kept.
 */
export async function sharedCounts(
  userId: bigint,
  sessions: readonly { readonly ipAddress: string | null; readonly deviceId: string | null }[],
): Promise<AdminSharedCounts[]> {
  const now = new Date();
  return Promise.all(
    sessions.map(async (session) => {
      const ip = countableIp(session.ipAddress);
      const device = session.deviceId;
      const others = async (kind: 'ip' | 'device', value: string | null) => {
        if (value === null) return 0;
        const [row] = await db
          .select({ n: countDistinct(schema.sessions.userId) })
          .from(schema.sessions)
          .where(
            and(
              kind === 'ip'
                ? eq(schema.sessions.ipAddress, value)
                : eq(schema.sessions.deviceId, value),
              gt(schema.sessions.expiresAt, now),
              ne(schema.sessions.userId, userId),
            ),
          );
        return row?.n ?? 0;
      };
      const blockValues = [
        ...(ip === null ? [] : [{ kind: 'ip' as const, value: ipBlockValue(ip) ?? ip }]),
        ...(device === null ? [] : [{ kind: 'device' as const, value: device }]),
      ];
      const [ipCount, deviceCount, blocks] = await Promise.all([
        others('ip', ip),
        others('device', device),
        blockValues.length === 0
          ? Promise.resolve([{ n: 0 }])
          : db
              .select({ n: count() })
              .from(schema.signupBlocks)
              .where(
                and(
                  isNull(schema.signupBlocks.liftedAt),
                  gt(schema.signupBlocks.expiresAt, now),
                  // A shared IP (0.0.26) acts on nothing: it isn't counted.
                  eq(schema.signupBlocks.shared, false),
                  or(
                    ...blockValues.map((v) =>
                      and(
                        eq(schema.signupBlocks.kind, v.kind),
                        eq(schema.signupBlocks.value, v.value),
                      ),
                    ),
                  ),
                ),
              ),
      ]);
      return { ip: ipCount, device: deviceCount, signupBlocks: blocks[0]?.n ?? 0 };
    }),
  );
}

// --- The audit log ---

/** The text search only looks at the last 90 days (docs/02: an `ilike` over a bounded range). */
const TEXT_SEARCH_DAYS = 90;

const auditQuery = z.object({
  staffId: anyIdSchema.optional(),
  targetType: z.string().trim().min(1).max(40).optional(),
  targetId: anyIdSchema.optional(),
  action: z.enum(schema.staffAction.enumValues).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  before: anyIdSchema.optional(),
});

async function auditRows(where: ReturnType<typeof and>): Promise<AdminPage<AdminLogRow>> {
  const rows = await db
    .select()
    .from(schema.staffAuditLogs)
    .where(where)
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(PAGE_SIZE);
  const who = await adminUsers(rows.map((f) => f.staffId));
  const items = rows.map((f) => ({
    id: f.id.toString(),
    staff: who.get(f.staffId.toString()) ?? null,
    action: f.action,
    targetType: f.targetType,
    targetId: f.targetId?.toString() ?? null,
    reason: f.reason,
    details: readStaffDetails(f.details ?? null),
    createdAt: f.createdAt.toISOString(),
  }));
  return { items, next: items.length === PAGE_SIZE ? (items.at(-1)?.id ?? null) : null };
}

export function registerAdminAccountRoutes(app: FastifyInstance): void {
  // --- Internal notes: only appended, a year (docs/02, `staff_notes`) ---

  app.get('/api/admin/v1/notes', async (request): Promise<{ items: AdminStaffNote[] }> => {
    await requireStaff(request);
    const { targetType, targetId } = staffNotesQuerySchema.parse(request.query);
    const target = internalId(targetId);
    await assertNoteTarget(targetType, target);
    return { items: await notesOf(targetType, target) };
  });

  app.post('/api/admin/v1/notes', async (request, reply) => {
    const me = await requireStaff(request);
    const { targetType, targetId, body } = createStaffNoteSchema.parse(request.body);
    await enforce(BUCKETS.staffNotes, me.userId.toString(), reply);
    const target = internalId(targetId);
    await assertNoteTarget(targetType, target);
    const now = new Date();
    const [row] = await db
      .insert(schema.staffNotes)
      .values({
        id: generate(),
        staffId: me.userId,
        targetType,
        targetId: target,
        body,
        createdAt: now,
        expiresAt: new Date(now.getTime() + STAFF_NOTE_DAYS * 86_400_000),
      })
      .returning();
    if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    // The body isn't copied: it's already unchangeable where it is.
    await recordStaffAction({
      staffId: me.userId,
      action: 'staff_note_create',
      targetType,
      targetId: target,
      details: { note: row.id.toString() },
    });
    const who = await adminUsers([me.userId]);
    return reply.status(201).send({
      id: row.id.toString(),
      staff: who.get(me.userId.toString()) ?? null,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    } satisfies AdminStaffNote);
  });

  // --- A report's legal hold (admins) ---

  app.put('/api/admin/v1/reports/:id/legal-hold', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { until, reason } = legalHoldSchema.parse(request.body);
    const date = new Date(until);
    const max = new Date();
    max.setUTCFullYear(max.getUTCFullYear() + LEGAL_HOLD_MAX_YEARS);
    if (date.getTime() <= Date.now() || date > max) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        until: 'In the future and at most five years from now.',
      });
    }
    const [before] = await db
      .select({ until: schema.reports.legalHoldUntil })
      .from(schema.reports)
      .where(eq(schema.reports.id, id))
      .limit(1);
    if (!before) throw new ApiError(ErrorCode.UNKNOWN_REPORT, 404);
    await db
      .update(schema.reports)
      .set({ legalHoldUntil: date, legalHoldReason: reason, legalHoldBy: me.userId })
      .where(eq(schema.reports.id, id));
    await recordStaffAction({
      staffId: me.userId,
      action: 'report_legal_hold',
      targetType: 'report',
      targetId: id,
      reason,
      details: { until: date.toISOString(), before: before.until?.toISOString() ?? null },
    });
    return reply.status(204).send();
  });

  app.delete('/api/admin/v1/reports/:id/legal-hold', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { reason } = liftLegalHoldSchema.parse(request.body);
    const [lifted] = await db
      .update(schema.reports)
      .set({ legalHoldUntil: null, legalHoldReason: null, legalHoldBy: null })
      .where(and(eq(schema.reports.id, id), isNotNull(schema.reports.legalHoldUntil)))
      .returning({ id: schema.reports.id });
    if (!lifted) {
      const [exists] = await db
        .select({ id: schema.reports.id })
        .from(schema.reports)
        .where(eq(schema.reports.id, id))
        .limit(1);
      if (!exists) throw new ApiError(ErrorCode.UNKNOWN_REPORT, 404);
      return reply.status(204).send();
    }
    await recordStaffAction({
      staffId: me.userId,
      action: 'report_legal_hold_lift',
      targetType: 'report',
      targetId: id,
      reason,
    });
    return reply.status(204).send();
  });

  // --- An account's relationships ---

  app.get(
    '/api/admin/v1/users/:id/relationships',
    async (request): Promise<AdminPage<AdminRelationship>> => {
      const me = await requireStaff(request);
      const { id } = idParams.parse(request.params);
      const { type, before } = relationshipsQuerySchema.parse(request.query);
      const userId = id;
      // The staff's graph isn't looked into from the panel (as no decision is taken about them).
      await assertNotStaff(userId);
      const basis = await relationshipsBasis(me.userId, userId);
      if (basis === null) throw new ApiError(ErrorCode.NEEDS_INVESTIGATION, 403);

      const cursor = before?.split('_');
      const cursorAt = cursor ? new Date(Number(cursor[0])) : null;
      const cursorId = cursor ? BigInt(cursor[1] ?? '0') : null;
      const rows = await db
        .select({ relationship: schema.relationships, user: schema.users })
        .from(schema.relationships)
        .innerJoin(schema.users, eq(schema.users.id, schema.relationships.targetId))
        .where(
          and(
            eq(schema.relationships.userId, userId),
            eq(schema.relationships.type, type),
            cursorAt === null || cursorId === null
              ? undefined
              : or(
                  lt(schema.relationships.createdAt, cursorAt),
                  and(
                    eq(schema.relationships.createdAt, cursorAt),
                    lt(schema.relationships.targetId, cursorId),
                  ),
                ),
          ),
        )
        .orderBy(desc(schema.relationships.createdAt), desc(schema.relationships.targetId))
        .limit(PAGE_SIZE);
      // Each page read is a read of the social graph: it's recorded, with what opened it.
      await recordStaffAction({
        staffId: me.userId,
        action: 'relationships_view',
        targetType: 'user',
        targetId: userId,
        details: { basis, type, cursor: before ?? null },
      });
      const last = rows.at(-1);
      return {
        // Without anyone's private nickname or personal notes: who and since when.
        items: rows.map(({ relationship, user }) => ({
          user: toAdminUser(user),
          type: relationship.type,
          since: relationship.createdAt.toISOString(),
        })),
        next:
          rows.length === PAGE_SIZE && last
            ? `${last.relationship.createdAt.getTime().toString()}_${last.relationship.targetId.toString()}`
            : null,
      };
    },
  );

  /**
   * Removing pending requests (the staff) or friendships (admins), some or "all the N"; their
   * blocks, never (it would expose them to whom they blocked). Each one with its
   * `RELATIONSHIP_REMOVE` to both sides, like when the person does it. Without telling anyone
   * (docs/18, point 10): it goes to the log.
   */
  app.post('/api/admin/v1/users/:id/relationships/remove', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const body = removeRelationshipsSchema.parse(request.body);
    const userId = id;
    await assertNotStaff(userId);
    if (body.type === 'blocked') {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        type: 'Someone’s blocks are never removed.',
      });
    }
    if (body.type === 'friend' && me.role !== 'admin') throw new ApiError(ErrorCode.NOT_STAFF, 403);
    if (body.all === true)
      await enforce(BUCKETS.removeAllRelationships, me.userId.toString(), reply);
    const type = body.type;
    const mirror = MIRROR[type];

    let removed = 0;
    const targets = body.targetIds?.map(internalId);
    while (removed < RELATIONSHIPS_REMOVE_MAX) {
      const batch = await db
        .select({ targetId: schema.relationships.targetId })
        .from(schema.relationships)
        .where(
          and(
            eq(schema.relationships.userId, userId),
            eq(schema.relationships.type, type),
            targets === undefined ? undefined : inArray(schema.relationships.targetId, targets),
          ),
        )
        .limit(500);
      if (batch.length === 0) break;
      const ids = batch.map((row) => row.targetId);
      await db.transaction(async (tx) => {
        await tx
          .delete(schema.relationships)
          .where(
            and(
              eq(schema.relationships.userId, userId),
              eq(schema.relationships.type, type),
              inArray(schema.relationships.targetId, ids),
            ),
          );
        await tx
          .delete(schema.relationships)
          .where(
            and(
              inArray(schema.relationships.userId, ids),
              eq(schema.relationships.targetId, userId),
              eq(schema.relationships.type, mirror),
            ),
          );
      });
      for (const other of ids) {
        await publishToUser(userId, GatewayEvent.RELATIONSHIP_REMOVE, { userId: other.toString() });
        await publishToUser(other, GatewayEvent.RELATIONSHIP_REMOVE, { userId: userId.toString() });
      }
      removed += ids.length;
      if (targets !== undefined || batch.length < 500) break;
    }
    await recordStaffAction({
      staffId: me.userId,
      action: 'relationships_remove',
      targetType: 'user',
      targetId: userId,
      reason: body.reason,
      details: { type, count: removed, all: body.all === true },
    });
    return reply.status(200).send({ removed });
  });

  /** Seeing which accounts share a session's IP or device: admins, with a reason (docs/02). */
  app.post('/api/admin/v1/users/:id/shared-accounts', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { sessionId, kind, reason } = sharedAccountsSchema.parse(request.body);
    await enforce(BUCKETS.sharedAccounts, me.userId.toString(), reply);
    const userId = id;
    const [session] = await db
      .select({ ipAddress: schema.sessions.ipAddress, deviceId: schema.sessions.deviceId })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.id, internalId(sessionId)), eq(schema.sessions.userId, userId)))
      .limit(1);
    if (!session) throw new ApiError(ErrorCode.UNKNOWN_SESSION, 404);
    const value = kind === 'ip' ? countableIp(session.ipAddress) : session.deviceId;
    let items: AdminPerson[] = [];
    if (value !== null) {
      const others = await db
        .selectDistinct({ userId: schema.sessions.userId })
        .from(schema.sessions)
        .where(
          and(
            kind === 'ip'
              ? eq(schema.sessions.ipAddress, value)
              : eq(schema.sessions.deviceId, value),
            gt(schema.sessions.expiresAt, new Date()),
            ne(schema.sessions.userId, userId),
          ),
        )
        .limit(50);
      const who = await adminUsers(others.map((o) => o.userId));
      items = others.flatMap((o) => who.get(o.userId.toString()) ?? []);
    }
    await recordStaffAction({
      staffId: me.userId,
      action: 'shared_accounts_view',
      targetType: 'user',
      targetId: userId,
      reason,
      details: { session: sessionId, kind, accounts: items.length },
    });
    return reply.status(200).send({ items });
  });

  /** Closing all of an account's sessions (never someone on the staff). */
  app.post('/api/admin/v1/users/:id/sessions/revoke', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const { reason } = staffReasonSchema.parse(request.body);
    const userId = id;
    const [onStaff] = await db
      .select({ userId: schema.staffMembers.userId })
      .from(schema.staffMembers)
      .where(eq(schema.staffMembers.userId, userId))
      .limit(1);
    if (onStaff) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    const [user] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    const closed = await db
      .delete(schema.sessions)
      .where(eq(schema.sessions.userId, userId))
      .returning({ id: schema.sessions.id });
    await revokeGatewayTickets(userId);
    await publishToUser(userId, GatewayEvent.SESSIONS_REVOKED, { keepSessionId: null });
    await recordStaffAction({
      staffId: me.userId,
      action: 'sessions_revoke',
      targetType: 'user',
      targetId: userId,
      reason,
      details: { count: closed.length },
    });
    return reply.status(200).send({ closed: closed.length });
  });

  // --- Pausing a server's joins (docs/02, pausing joins from the panel) ---

  const pauseBody = z.object({
    durationSeconds: z.literal(JOIN_PAUSE_DURATIONS).nullable(),
    reason: z.string().trim().min(3).max(1000),
  });

  for (const method of ['put', 'delete'] as const) {
    app[method]('/api/admin/v1/guilds/:id/join-pause', async (request, reply) => {
      const me = await requireStaff(request);
      const { id } = idParams.parse(request.params);
      const guildId = id;
      const [guild] = await db
        .select({ id: schema.guilds.id })
        .from(schema.guilds)
        .where(and(eq(schema.guilds.id, guildId), eq(schema.guilds.type, 'server')))
        .limit(1);
      if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
      let action: StaffAction;
      let details: Record<string, unknown> = {};
      let reason: string;
      if (method === 'put') {
        const body = pauseBody.parse(request.body);
        reason = body.reason;
        await pauseJoins(guildId, null, body.durationSeconds, true);
        action = 'guild_joins_pause';
        details = { durationSeconds: body.durationSeconds };
      } else {
        reason = staffReasonSchema.parse(request.body).reason;
        if (!(await resumeJoins(guildId, null, true))) return reply.status(204).send();
        action = 'guild_joins_resume';
      }
      await recordStaffAction({
        staffId: me.userId,
        action,
        targetType: 'guild',
        targetId: guildId,
        reason,
        details,
      });
      return reply.status(204).send();
    });
  }

  // --- The audit log ---

  /** The whole log, with filters (admins): each one by its index (docs/02). */
  app.get('/api/admin/v1/audit-logs', async (request) => {
    await requireStaff(request, { admin: true });
    const {
      staffId: byStaff,
      targetType,
      targetId,
      action,
      q,
      before,
    } = auditQuery.parse(request.query);
    const pattern = q === undefined ? null : `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    return auditRows(
      and(
        byStaff === undefined ? undefined : eq(schema.staffAuditLogs.staffId, byStaff),
        targetType === undefined ? undefined : eq(schema.staffAuditLogs.targetType, targetType),
        targetId === undefined ? undefined : eq(schema.staffAuditLogs.targetId, targetId),
        action === undefined ? undefined : eq(schema.staffAuditLogs.action, action),
        pattern === null
          ? undefined
          : and(
              ilike(schema.staffAuditLogs.reason, pattern),
              gte(
                schema.staffAuditLogs.id,
                fromTimestamp(Date.now() - TEXT_SEARCH_DAYS * 86_400_000),
              ),
            ),
        before === undefined ? undefined : lt(schema.staffAuditLogs.id, before),
      ),
    );
  });

  /** One account's or one server's tab (the staff): the rows whose target they are. */
  for (const [route, targetType] of [
    ['users', 'user'],
    ['guilds', 'guild'],
  ] as const) {
    app.get(`/api/admin/v1/${route}/:id/audit-log`, async (request) => {
      await requireStaff(request);
      const { id } = idParams.parse(request.params);
      const { before } = z.object({ before: anyIdSchema.optional() }).parse(request.query);
      return auditRows(
        and(
          eq(schema.staffAuditLogs.targetType, targetType),
          eq(schema.staffAuditLogs.targetId, id),
          before === undefined ? undefined : lt(schema.staffAuditLogs.id, before),
        ),
      );
    });
  }
}
