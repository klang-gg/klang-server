/**
 * Verifying bots (Klang 0.0.28, D.10; docs/02, `applications` `verification_*`; docs/12, 14.4;
 * docs/09, bots and the public API). The cap itself (100 servers unverified) is checked where a
 * bot goes into a server (`installBot`, applications.ts, with `botGuildCapRefusal`).
 *
 * - **Asking** (the owner, from the portal): the account with a confirmed email and 2FA, the
 *   application with a description (Q3, `verificationMissing`, 400 `4110` with
 *   `details.missing`); not while one is pending (409 `4111`) nor once verified (409 `4112`).
 *   After a rejection, they can ask again (the request says what to fix). One conditional
 *   `UPDATE`, so two at once write one.
 * - **Deciding** (admins, from the panel): the pending queue, oldest first
 *   (`applications_verification_pending_idx`); approving or rejecting, each a conditional
 *   `UPDATE` from `pending` (409 `4113` if someone decided first). Approving verifies it, raises
 *   its `guild_limit` to `VERIFIED_BOT_GUILD_LIMIT`, gives the reviewed bit to the intents the
 *   request explains and sets the bot's `VERIFIED_BOT` badge (`users.flags`), all in one
 *   transaction, then announces the bot's profile (the mark shows everywhere). Rejecting keeps
 *   the reason in the staff log (`application_verification_reject`), where the portal reads it.
 * - **The owner hears it** in the bell: a `bot_beta_request` with `data.verification` (no new
 *   notification type, so no migration; docs/02, notifications).
 * - **Past 100 servers** (Klang 0.0.30, as in Discord): the install that takes a bot past them
 *   turns off its privileged intents the staff hasn't reviewed (`installBot`, applications.ts)
 *   and tells the owner (`tellIntentsOff`, `data.intentsOff`). A verified bot then asks for
 *   the review of those intents alone: the same request, `pending` again while `verified_at`
 *   stays (the bot keeps its mark and its cap), approved as before, or rejected back to
 *   `rejected` with `verified_at` still set.
 */
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, schema, sql } from '@klang/db';
import {
  ErrorCode,
  UserFlag,
  VERIFIED_BOT_GUILD_LIMIT,
  isWholeVerificationRequest,
  mergeIntentReview,
  reviewedIntentsOfFlags,
  toCompatId,
  verificationFlagMasks,
  verificationMissing,
  type AdminVerificationRequest,
  type AdminVerificationRequestPage,
  type ApplicationVerification,
  type PrivilegedIntentName,
  type VerificationRejectionReason,
  type VerificationRequest,
  type VerificationRequestBody,
} from '@klang/shared';
import { botTokenCacheKey } from '@klang/shared/server-only';

import { tokenHashesOf } from './bot-revocation.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { notify } from './notifications.js';
import { announceProfile } from './profile.js';
import { adminUsers } from './staff.js';
import { publicUrlFor } from './storage.js';
import { valkey } from './valkey.js';

type ApplicationRow = typeof schema.applications.$inferSelect;

const QUEUE_PAGE = 50;

/** A rejection as the staff log keeps it (`details` of `application_verification_reject`). */
export interface StoredRejection {
  readonly reason: VerificationRejectionReason;
  readonly note: string | null;
  readonly at: Date;
  readonly staffId: bigint;
}

/**
 * The latest rejection of each application, from the staff log (by `staff_audit_logs_target_idx`:
 * `target_type`, `target_id`, `id`). Only asked for the rejected ones.
 */
export async function latestRejections(
  applicationIds: readonly bigint[],
): Promise<Map<bigint, StoredRejection>> {
  if (applicationIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([schema.staffAuditLogs.targetId], {
      targetId: schema.staffAuditLogs.targetId,
      staffId: schema.staffAuditLogs.staffId,
      details: schema.staffAuditLogs.details,
      createdAt: schema.staffAuditLogs.createdAt,
    })
    .from(schema.staffAuditLogs)
    .where(
      and(
        eq(schema.staffAuditLogs.targetType, 'application'),
        inArray(schema.staffAuditLogs.targetId, [...applicationIds]),
        eq(schema.staffAuditLogs.action, 'application_verification_reject'),
      ),
    )
    .orderBy(schema.staffAuditLogs.targetId, desc(schema.staffAuditLogs.id))
    .limit(applicationIds.length);
  const out = new Map<bigint, StoredRejection>();
  for (const row of rows) {
    if (row.targetId === null) continue;
    // Stored keys (`staff_audit_logs.details`): `reason` and `note`, as written below.
    const details = row.details ?? {};
    out.set(row.targetId, {
      reason: details['reason'] as VerificationRejectionReason,
      note: typeof details['note'] === 'string' ? details['note'] : null,
      at: row.createdAt,
      staffId: row.staffId,
    });
  }
  return out;
}

async function guildCountOf(applicationId: bigint): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(schema.applicationInstallations)
    .where(eq(schema.applicationInstallations.applicationId, applicationId));
  return row?.total ?? 0;
}

/** Where the request stands and what's missing, as the portal shows it. */
export async function verificationOf(row: ApplicationRow): Promise<ApplicationVerification> {
  const [[owner], guildCount, rejections] = await Promise.all([
    db
      .select({
        emailVerified: schema.users.emailVerified,
        twoFactorEnabled: schema.users.twoFactorEnabled,
      })
      .from(schema.users)
      .where(eq(schema.users.id, row.ownerId))
      .limit(1),
    guildCountOf(row.id),
    row.verificationStatus === 'rejected' ? latestRejections([row.id]) : Promise.resolve(null),
  ]);
  const rejection = rejections?.get(row.id) ?? null;
  return {
    status: row.verificationStatus,
    requestedAt: row.verificationRequestedAt?.toISOString() ?? null,
    request: row.verificationRequest,
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    rejection:
      rejection === null
        ? null
        : { reason: rejection.reason, note: rejection.note, at: rejection.at.toISOString() },
    missing: verificationMissing({
      ownerEmailVerified: owner?.emailVerified ?? false,
      ownerTwoFactor: owner?.twoFactorEnabled ?? false,
      description: row.description,
    }),
    guildCount,
  };
}

/**
 * The owner asks (the caller checked it's theirs). Refused while suspended (403 `4091`), pending
 * (409 `4111`) or not eligible (400 `4110`, `details.missing`).
 *
 * Unverified, the whole request (the two pages; only the intents is 400 `INVALID_BODY`).
 * Verified (Klang 0.0.30), the review of privileged intents it doesn't have reviewed yet: the
 * intents alone (or the whole request, to change the pages too), merged into the one kept; one
 * that brings nothing new to review is 409 `4112`, as before.
 */
export async function requestVerification(
  row: ApplicationRow,
  body: VerificationRequestBody,
): Promise<ApplicationRow> {
  if (row.suspendedAt !== null) throw new ApiError(ErrorCode.APPLICATION_SUSPENDED, 403);
  if (row.verificationStatus === 'pending') {
    throw new ApiError(ErrorCode.APPLICATION_VERIFICATION_PENDING, 409);
  }
  const verified = row.verifiedAt !== null;
  const request = verified ? intentReviewOf(row, body) : firstRequestOf(body);
  const { missing } = await verificationOf(row);
  if (missing.length > 0) {
    throw new ApiError(ErrorCode.APPLICATION_VERIFICATION_NOT_ELIGIBLE, 400, { missing });
  }
  const [updated] = await db
    .update(schema.applications)
    .set({
      verificationStatus: 'pending',
      verificationRequestedAt: new Date(),
      verificationRequest: request,
    })
    .where(
      and(
        eq(schema.applications.id, row.id),
        verified
          ? and(
              inArray(schema.applications.verificationStatus, ['verified', 'rejected']),
              isNotNull(schema.applications.verifiedAt),
            )
          : and(
              inArray(schema.applications.verificationStatus, ['none', 'rejected']),
              isNull(schema.applications.verifiedAt),
            ),
        isNull(schema.applications.deletedAt),
      ),
    )
    .returning();
  // Someone else's request (another tab) got there first.
  if (!updated) throw new ApiError(ErrorCode.APPLICATION_VERIFICATION_PENDING, 409);
  return updated;
}

/** An unverified bot's request: the whole one, with the two pages. */
function firstRequestOf(body: VerificationRequestBody): VerificationRequest {
  if (isWholeVerificationRequest(body)) return body;
  throw new ApiError(ErrorCode.INVALID_BODY, 400, {
    privacyPolicyUrl: 'The first request needs the privacy policy and the terms.',
  });
}

/**
 * A verified bot's review of its privileged intents (Klang 0.0.30): at least one it doesn't have
 * reviewed (409 `4112` otherwise: nothing to review), merged into the request kept.
 */
function intentReviewOf(row: ApplicationRow, body: VerificationRequestBody): VerificationRequest {
  const reviewed = reviewedIntentsOfFlags(row.flags);
  const asked = (Object.keys(body.intents) as PrivilegedIntentName[]).filter(
    (name) => body.intents[name] !== undefined && !reviewed[name],
  );
  if (asked.length === 0) throw new ApiError(ErrorCode.APPLICATION_ALREADY_VERIFIED, 409);
  const previous = row.verificationRequest;
  // Verified by hand, with nothing kept: the pages are asked this once.
  if (previous === null) return firstRequestOf(body);
  // Of the old reasons, only those of the intents still reviewed: one the owner switched off
  // since (both bits go) isn't asked again, so approving doesn't turn it back on.
  const kept = Object.fromEntries(
    Object.entries(previous.intents).filter(([name]) => reviewed[name as PrivilegedIntentName]),
  );
  return mergeIntentReview({ ...previous, intents: kept }, body);
}

// --- The staff panel ---

function iconUrlOf(row: ApplicationRow): string | null {
  return row.iconKey === null ? null : publicUrlFor(row.iconKey);
}

/** The pending queue, oldest first, 50 a page (`after`: the `requestedAt` of the last one). */
export async function listPendingVerifications(
  after: Date | undefined,
): Promise<AdminVerificationRequestPage> {
  const rows = await db
    .select()
    .from(schema.applications)
    .where(
      and(
        eq(schema.applications.verificationStatus, 'pending'),
        // An application deleted while waiting isn't reviewed.
        isNull(schema.applications.deletedAt),
        after === undefined ? undefined : gt(schema.applications.verificationRequestedAt, after),
      ),
    )
    .orderBy(asc(schema.applications.verificationRequestedAt))
    .limit(QUEUE_PAGE);
  const ids = rows.map((row) => row.id);
  const [people, counts] = await Promise.all([
    adminUsers(rows.map((row) => row.ownerId)),
    ids.length === 0
      ? Promise.resolve([])
      : db
          .select({
            applicationId: schema.applicationInstallations.applicationId,
            total: sql<number>`count(*)::int`,
          })
          .from(schema.applicationInstallations)
          .where(inArray(schema.applicationInstallations.applicationId, ids))
          .groupBy(schema.applicationInstallations.applicationId)
          .limit(ids.length),
  ]);
  const countOf = new Map(counts.map((c) => [c.applicationId, c.total]));
  const items = rows.flatMap((row): AdminVerificationRequest[] => {
    if (row.verificationRequest === null || row.verificationRequestedAt === null) return [];
    return [
      {
        application: {
          id: row.id.toString(),
          compatId: toCompatId(row.id).toString(),
          name: row.name,
          description: row.description,
          iconUrl: iconUrlOf(row),
        },
        owner: people.get(row.ownerId.toString()) ?? null,
        guildCount: countOf.get(row.id) ?? 0,
        requestedAt: row.verificationRequestedAt.toISOString(),
        request: row.verificationRequest,
        verified: row.verifiedAt !== null,
        flags: row.flags,
      },
    ];
  });
  const last = rows.at(-1)?.verificationRequestedAt ?? null;
  return { items, next: rows.length === QUEUE_PAGE && last !== null ? last.toISOString() : null };
}

/** The owner's bell (always gets in, like the beta's answer). */
async function tellOwner(
  row: ApplicationRow,
  outcome: 'approved' | 'rejected',
  intentsOnly: boolean,
  rejection?: { readonly reason: VerificationRejectionReason; readonly note: string | null },
): Promise<void> {
  await notify([
    {
      userId: row.ownerId,
      type: 'bot_beta_request',
      data: {
        verification: {
          applicationId: row.id.toString(),
          application: row.name,
          outcome,
          ...(rejection === undefined ? {} : { rejection: rejection.reason }),
          ...(intentsOnly ? { intentsOnly: true } : {}),
        },
        ...(rejection?.note == null ? {} : { reason: rejection.note }),
      },
    },
  ]);
}

/**
 * Approving: verified, its cap raised, its explained intents reviewed and its bot's badge, in
 * one transaction from `pending` (409 `4113` otherwise). Then the bot's profile is announced
 * (the mark), the token's cached intents go (`/api/v10` reads them again) and the owner hears it.
 */
export async function approveVerification(row: ApplicationRow): Promise<ApplicationRow> {
  const request = row.verificationRequest;
  const bit = UserFlag.VERIFIED_BOT.toString();
  // Over what the row holds when it's written (an install past 100 may have just cleared a
  // `_LIMITED` bit): the explained intents get their reviewed bit, the rest stays.
  const masks = request === null ? null : verificationFlagMasks(request);
  const result = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(schema.applications)
      .set({
        verificationStatus: 'verified',
        // A review of the intents of a verified bot keeps the date it was verified.
        verifiedAt: sql`coalesce(${schema.applications.verifiedAt}, now())`,
        guildLimit: sql`greatest(${schema.applications.guildLimit}, ${VERIFIED_BOT_GUILD_LIMIT})`,
        ...(masks === null
          ? {}
          : {
              flags: sql`(${schema.applications.flags} & ${~masks.clear}::int) | ${masks.set}::int`,
            }),
      })
      .where(
        and(
          eq(schema.applications.id, row.id),
          eq(schema.applications.verificationStatus, 'pending'),
        ),
      )
      .returning();
    if (!updated) return null;
    const [bot] = await tx
      .update(schema.users)
      .set({ flags: sql`${schema.users.flags} | ${bit}::bigint`, updatedAt: new Date() })
      .where(eq(schema.users.id, row.id))
      .returning();
    return { updated, bot };
  });
  if (result === null) throw new ApiError(ErrorCode.APPLICATION_VERIFICATION_DECIDED, 409);
  const intentsOnly = row.verifiedAt !== null;
  // The mark is new only the first time.
  if (result.bot && !intentsOnly) await announceProfile(result.bot);
  if (result.updated.flags !== row.flags) await forgetCachedIntents(row.id);
  await tellOwner(result.updated, 'approved', intentsOnly);
  return result.updated;
}

/** Rejecting: from `pending` (409 `4113` otherwise). The owner hears why. */
export async function rejectVerification(
  row: ApplicationRow,
  rejection: { readonly reason: VerificationRejectionReason; readonly note: string | null },
): Promise<ApplicationRow> {
  const [updated] = await db
    .update(schema.applications)
    .set({ verificationStatus: 'rejected' })
    .where(
      and(
        eq(schema.applications.id, row.id),
        eq(schema.applications.verificationStatus, 'pending'),
      ),
    )
    .returning();
  if (!updated) throw new ApiError(ErrorCode.APPLICATION_VERIFICATION_DECIDED, 409);
  await tellOwner(updated, 'rejected', updated.verifiedAt !== null, rejection);
  return updated;
}

/**
 * The intents changed: `/api/v10` keeps them with the token in Valkey, so that copy goes (as when
 * the owner turns one on or off, `updateApplication`).
 */
export async function forgetCachedIntents(applicationId: bigint): Promise<void> {
  const hash = (await tokenHashesOf([applicationId])).get(applicationId);
  if (hash !== undefined) await valkey.del(botTokenCacheKey(hash));
}

/**
 * The install that took a bot past 100 servers turned off these privileged intents (Klang
 * 0.0.30): the owner hears it in the bell (`data.intentsOff`), which opens the Verification tab
 * where the review is asked.
 */
export async function tellIntentsOff(
  row: ApplicationRow,
  intents: readonly PrivilegedIntentName[],
): Promise<void> {
  await notify([
    {
      userId: row.ownerId,
      type: 'bot_beta_request',
      data: {
        intentsOff: {
          applicationId: row.id.toString(),
          application: row.name,
          intents: [...intents],
        },
      },
    },
  ]);
}
