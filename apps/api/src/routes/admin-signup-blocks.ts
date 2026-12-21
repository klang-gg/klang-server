/**
 * Signup blocks in the team panel (docs/02, signup_blocks; docs/09, ban evasion): the list goes in
 * the profile of whoever was sanctioned, and here is lifting one by hand (a university's shared IP,
 * for instance), with a reason and in the team's audit log.
 *
 * Since 0.0.26 (docs/18, the signup blocks of 0.0.26): the new accounts flagged because they came from
 * the IP of someone sanctioned (`signup_flags`: the list, the flag on the account's page and
 * clearing it), and the search of the refused sign-ups (`signup_attempts`) by email or IP, to
 * answer whoever writes to the contact address. The whole staff, like the profile; clearing and searching
 * go to the audit log.
 */
import { and, desc, eq, inArray, isNotNull, isNull, lt, schema } from '@klang/db';
import {
  ErrorCode,
  abbreviateDeviceId,
  clearSignupFlagSchema,
  liftSignupBlockSchema,
  signupAttemptSearch,
  signupAttemptsQuerySchema,
  signupFlagsQuerySchema,
  type AdminPage,
  type AdminSignupAttempt,
  type AdminSignupBlock,
  type AdminSignupFlag,
  type AdminSignupFlagRow,
  type AdminSignupSanction,
  type ReasonCode,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { liftSignupBlock } from '../signup-blocks.js';
import { anyIdSchema, internalId } from '../staff-ids.js';
import { adminUsers, recordStaffAction, requireStaff } from '../staff.js';

import { toAdminUserRows } from './admin.js';

/** What's shown in the profile. A user has a few: their IPs and their devices. */
const IN_PROFILE = 100;
const PAGE_SIZE = 50;
/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });

/** A user's ones, for their profile: from newest to oldest. By `user_id`. */
export async function signupBlocksOf(userId: bigint): Promise<AdminSignupBlock[]> {
  const rows = await db
    .select()
    .from(schema.signupBlocks)
    .where(eq(schema.signupBlocks.userId, userId))
    .orderBy(desc(schema.signupBlocks.id))
    .limit(IN_PROFILE);
  const who = await adminUsers(rows.map((r) => r.liftedBy));
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id.toString(),
    kind: r.kind,
    // The full IP, which is for the team; the device isn't needed whole for anything.
    value: r.kind === 'device' ? abbreviateDeviceId(r.value) : r.value,
    sanctionId: r.sanctionId.toString(),
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    liftedAt: r.liftedAt?.toISOString() ?? null,
    liftedBy: r.liftedBy === null ? null : (who.get(r.liftedBy.toString()) ?? null),
    active: r.liftedAt === null && r.expiresAt.getTime() > now,
    shared: r.shared,
    otherDevices: r.otherDevices,
  }));
}

/** The sanctions behind some flags or attempts, with whoever was sanctioned, in two trips. */
async function sanctionsById(ids: readonly bigint[]): Promise<Map<string, AdminSignupSanction>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.platformSanctions.id,
      type: schema.platformSanctions.type,
      reasonCode: schema.platformSanctions.reasonCode,
      userId: schema.platformSanctions.userId,
    })
    .from(schema.platformSanctions)
    .where(inArray(schema.platformSanctions.id, unique))
    .limit(unique.length);
  const who = await adminUsers(rows.map((r) => r.userId));
  return new Map(
    rows.map((r) => [
      r.id.toString(),
      {
        id: r.id.toString(),
        type: r.type,
        // Only those of the catalog get in (the decisions route validates it).
        reasonCode: r.reasonCode as ReasonCode | null,
        user: r.userId === null ? null : (who.get(r.userId.toString()) ?? null),
      },
    ]),
  );
}

type FlagRow = typeof schema.signupFlags.$inferSelect;

async function toAdminFlags(rows: readonly FlagRow[]): Promise<AdminSignupFlag[]> {
  const [sanctions, who] = await Promise.all([
    sanctionsById(rows.map((r) => r.sanctionId)),
    adminUsers(rows.map((r) => r.clearedBy)),
  ]);
  return rows.map((r) => ({
    id: r.id.toString(),
    blockId: r.blockId.toString(),
    value: r.value,
    sanction: sanctions.get(r.sanctionId.toString()) ?? null,
    createdAt: r.createdAt.toISOString(),
    clearedAt: r.clearedAt?.toISOString() ?? null,
    clearedBy: r.clearedBy === null ? null : (who.get(r.clearedBy.toString()) ?? null),
  }));
}

/** An account's flag, for its page (by `signup_flags_user_id_key`), or null. */
export async function signupFlagOf(userId: bigint): Promise<AdminSignupFlag | null> {
  const [row] = await db
    .select()
    .from(schema.signupFlags)
    .where(eq(schema.signupFlags.userId, userId))
    .limit(1);
  if (row === undefined) return null;
  const [flag] = await toAdminFlags([row]);
  return flag ?? null;
}

export function registerAdminSignupBlockRoutes(app: FastifyInstance): void {
  app.post('/api/admin/v1/signup-blocks/:id/lift', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const { reason } = liftSignupBlockSchema.parse(request.body);
    const row = await liftSignupBlock(id, me.userId);
    if (row === null) throw new ApiError(ErrorCode.UNKNOWN_ERROR, 404);
    await recordStaffAction({
      staffId: me.userId,
      action: 'signup_block_lift',
      targetType: 'user',
      targetId: row.userId,
      reason,
      // Stored keys (`staff_audit_log.details`): see the notes.
      details: {
        block: row.id.toString(),
        sanction: row.sanctionId.toString(),
        type: row.kind,
        // The same as shown in the profile: the device, abbreviated.
        value: row.kind === 'device' ? abbreviateDeviceId(row.value) : row.value,
      },
    });
    return reply.status(204).send();
  });

  // The new accounts flagged for review (0.0.26): to review (`pending`) or reviewed, newest
  // first, by cursor (`signup_flags_pending_idx` and `signup_flags_cleared_idx`).
  app.get('/api/admin/v1/signup-flags', async (request): Promise<AdminPage<AdminSignupFlagRow>> => {
    await requireStaff(request);
    const { status, before } = signupFlagsQuerySchema.parse(request.query);
    const rows = await db
      .select()
      .from(schema.signupFlags)
      .where(
        and(
          status === 'pending'
            ? isNull(schema.signupFlags.clearedAt)
            : isNotNull(schema.signupFlags.clearedAt),
          before === undefined ? undefined : lt(schema.signupFlags.id, internalId(before)),
        ),
      )
      .orderBy(desc(schema.signupFlags.id))
      .limit(PAGE_SIZE);
    const users =
      rows.length === 0
        ? []
        : await db
            .select()
            .from(schema.users)
            .where(
              inArray(
                schema.users.id,
                rows.map((r) => r.userId),
              ),
            )
            .limit(rows.length);
    const [people, flags] = await Promise.all([toAdminUserRows(users), toAdminFlags(rows)]);
    const items = rows.flatMap((r, i) => {
      const person = people.find((p) => p.id === r.userId.toString());
      const flag = flags[i];
      return person === undefined || flag === undefined ? [] : [{ ...person, flag }];
    });
    return {
      items,
      next: rows.length === PAGE_SIZE ? (rows.at(-1)?.id.toString() ?? null) : null,
    };
  });

  // Clearing a flag: the staff looked and it's fine (or decided apart). With a reason, to the log.
  app.post('/api/admin/v1/signup-flags/:id/clear', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const { reason } = clearSignupFlagSchema.parse(request.body);
    const [row] = await db
      .update(schema.signupFlags)
      .set({ clearedAt: new Date(), clearedBy: me.userId })
      .where(and(eq(schema.signupFlags.id, id), isNull(schema.signupFlags.clearedAt)))
      .returning();
    if (row === undefined) throw new ApiError(ErrorCode.UNKNOWN_ERROR, 404);
    await recordStaffAction({
      staffId: me.userId,
      action: 'signup_flag_clear',
      targetType: 'user',
      targetId: row.userId,
      reason,
      // Stored keys (`staff_audit_log.details`): see the notes.
      details: {
        flag: row.id.toString(),
        block: row.blockId.toString(),
        sanction: row.sanctionId.toString(),
        value: row.value,
      },
    });
    return reply.status(204).send();
  });

  // The refused sign-ups (0.0.26), by email or by IP: only searching, never the whole list. The
  // search goes to the log, without what was searched (it's someone's email, kept 30 days here).
  app.get(
    '/api/admin/v1/signup-attempts',
    async (request, reply): Promise<AdminPage<AdminSignupAttempt>> => {
      const me = await requireStaff(request);
      const { q, before } = signupAttemptsQuerySchema.parse(request.query);
      const search = signupAttemptSearch(q);
      if (search === null) throw new ApiError(ErrorCode.INVALID_PARAMS, 400);
      await enforce(BUCKETS.signupAttemptsSearch, me.userId.toString(), reply);
      const rows = await db
        .select()
        .from(schema.signupAttempts)
        .where(
          and(
            search.by === 'email'
              ? eq(schema.signupAttempts.email, search.value)
              : eq(schema.signupAttempts.ip, search.value),
            before === undefined ? undefined : lt(schema.signupAttempts.id, internalId(before)),
          ),
        )
        .orderBy(desc(schema.signupAttempts.id))
        .limit(PAGE_SIZE);
      if (before === undefined) {
        await recordStaffAction({
          staffId: me.userId,
          action: 'signup_attempts_search',
          details: { by: search.by, results: rows.length },
        });
      }
      const sanctions = await sanctionsById(rows.map((r) => r.sanctionId));
      return {
        items: rows.map((r) => ({
          id: r.id.toString(),
          createdAt: r.createdAt.toISOString(),
          email: r.email,
          ip: r.ip,
          device: r.deviceId === null ? null : abbreviateDeviceId(r.deviceId),
          kind: r.kind,
          blockId: r.blockId.toString(),
          sanction: sanctions.get(r.sanctionId.toString()) ?? null,
        })),
        next: rows.length === PAGE_SIZE ? (rows.at(-1)?.id.toString() ?? null) : null,
      };
    },
  );
}
