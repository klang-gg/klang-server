/**
 * Asking to join the bots beta (Klang 0.0.25, U15; docs/02, `bot_beta_requests`;
 * docs/09, bots and the public API). Someone outside the list asks from `/developers`; an admin
 * approves it (`addBotDeveloper` in applications.ts, which closes the pending request) or rejects
 * it. Both tell the person in their bell (`bot_beta_request`).
 *
 * - **Who can ask**: a registered account (not a guest) with a confirmed email, not in the beta,
 *   without another request waiting and, after a rejection, `BOT_BETA_RETRY_DAYS` after it. One
 *   pending per account is also a partial unique index: two requests at once can't both get in.
 * - **The staff's queue**: the pending ones, newest first, 50 a page by cursor.
 *
 * Indexes: `bot_beta_requests_user_id_idx (user_id, id)` for someone's latest and their export;
 * `bot_beta_requests_pending_idx (id) WHERE pending` for the queue; the primary key for one.
 */
import { and, asc, desc, eq, lt, schema } from '@klang/db';
import {
  BOT_BETA_RETRY_DAYS,
  ErrorCode,
  generate,
  type AdminBotBetaRequest,
  type AdminBotBetaRequestPage,
  type BotBetaRequest,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { notify } from './notifications.js';
import { adminUsers } from './staff.js';
import { findUniqueViolation } from './users.js';

type RequestRow = typeof schema.botBetaRequests.$inferSelect;

const DAY_MS = 86_400_000;
const QUEUE_PAGE = 50;

/** From when a rejected request lets the account ask again; `null` if it isn't rejected. */
export function retryAtOf(row: Pick<RequestRow, 'status' | 'decidedAt'>): Date | null {
  if (row.status !== 'rejected' || row.decidedAt === null) return null;
  return new Date(row.decidedAt.getTime() + BOT_BETA_RETRY_DAYS * DAY_MS);
}

function toOwnRequest(row: RequestRow): BotBetaRequest {
  return {
    id: row.id.toString(),
    status: row.status,
    text: row.text,
    link: row.link,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    reason: row.reason,
    retryAt: retryAtOf(row)?.toISOString() ?? null,
  };
}

async function latestRowOf(userId: bigint): Promise<RequestRow | null> {
  const [row] = await db
    .select()
    .from(schema.botBetaRequests)
    .where(eq(schema.botBetaRequests.userId, userId))
    .orderBy(desc(schema.botBetaRequests.id))
    .limit(1);
  return row ?? null;
}

/** The account's latest request, as `/developers` shows it (`DeveloperStatus.request`). */
export async function latestBetaRequestOf(userId: bigint): Promise<BotBetaRequest | null> {
  const row = await latestRowOf(userId);
  return row === null ? null : toOwnRequest(row);
}

/**
 * Who can ask, before the rate limit: a registered account (403 `4008`) with a confirmed email
 * (403 `3003`). The rest (in the beta, one waiting, the 30 days) is `createBetaRequest`.
 */
export async function assertCanAskForBeta(session: {
  readonly userId: bigint;
  readonly isAnonymous: boolean;
}): Promise<void> {
  if (session.isAnonymous) throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403);
  const [user] = await db
    .select({ emailVerified: schema.users.emailVerified, bot: schema.users.bot })
    .from(schema.users)
    .where(eq(schema.users.id, session.userId))
    .limit(1);
  if (!user || user.bot) throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403);
  if (!user.emailVerified) throw new ApiError(ErrorCode.EMAIL_NOT_VERIFIED, 403);
}

/**
 * Writes the request. Already in the beta, 409 `4095`; one waiting, 409 `4093`; rejected less
 * than 30 days ago, 409 `4094` with `details.retryAt`.
 */
export async function createBetaRequest(
  userId: bigint,
  input: { readonly text: string; readonly link: string | null },
): Promise<BotBetaRequest> {
  const [developer] = await db
    .select({ userId: schema.botDevelopers.userId })
    .from(schema.botDevelopers)
    .where(eq(schema.botDevelopers.userId, userId))
    .limit(1);
  if (developer) throw new ApiError(ErrorCode.ALREADY_BOT_DEVELOPER, 409);

  const latest = await latestRowOf(userId);
  if (latest?.status === 'pending') throw new ApiError(ErrorCode.BOT_BETA_REQUEST_PENDING, 409);
  const retryAt = latest === null ? null : retryAtOf(latest);
  if (retryAt !== null && retryAt.getTime() > Date.now()) {
    throw new ApiError(ErrorCode.BOT_BETA_REQUEST_TOO_SOON, 409, {
      retryAt: retryAt.toISOString(),
    });
  }

  try {
    const [row] = await db
      .insert(schema.botBetaRequests)
      .values({ id: generate(), userId, text: input.text, link: input.link })
      .returning();
    if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    return toOwnRequest(row);
  } catch (error) {
    // Two at once: the partial unique index lets only one in.
    if (findUniqueViolation(error)) throw new ApiError(ErrorCode.BOT_BETA_REQUEST_PENDING, 409);
    throw error;
  }
}

// --- The staff panel ---

/** The pending queue, newest first, 50 a page (`before`: the last id of the page). */
export async function listPendingBetaRequests(
  before: bigint | undefined,
): Promise<AdminBotBetaRequestPage> {
  const rows = await db
    .select()
    .from(schema.botBetaRequests)
    .where(
      and(
        eq(schema.botBetaRequests.status, 'pending'),
        before === undefined ? undefined : lt(schema.botBetaRequests.id, before),
      ),
    )
    .orderBy(desc(schema.botBetaRequests.id))
    .limit(QUEUE_PAGE);
  const people = await adminUsers(rows.map((row) => row.userId));
  const items = rows.flatMap((row): AdminBotBetaRequest[] => {
    const user = people.get(row.userId.toString());
    if (!user) return [];
    return [
      {
        id: row.id.toString(),
        user,
        text: row.text,
        link: row.link,
        createdAt: row.createdAt.toISOString(),
      },
    ];
  });
  return {
    items,
    next: rows.length === QUEUE_PAGE ? (rows.at(-1)?.id.toString() ?? null) : null,
  };
}

/** A pending request, for deciding it: 404 `5081` if there's none, 409 `4096` if it's decided. */
export async function pendingBetaRequest(id: bigint): Promise<RequestRow> {
  const [row] = await db
    .select()
    .from(schema.botBetaRequests)
    .where(eq(schema.botBetaRequests.id, id))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_BOT_BETA_REQUEST, 404);
  if (row.status !== 'pending') throw new ApiError(ErrorCode.BOT_BETA_REQUEST_DECIDED, 409);
  return row;
}

/**
 * Approving, the request first: it goes from `pending` to `approved` in one conditional update,
 * the same race rejecting runs, so only one of the two wins. 409 if someone decided it first.
 * Only then does the caller put the person on the list (`addBotDeveloper`): before, approving
 * added them first and only then looked at the request, so an approval and a rejection at once
 * left the request rejected (and its bell sent) with the person in the beta (docs/09, the 0.0.25
 * review).
 */
export async function claimBetaRequestForApproval(row: RequestRow, staffId: bigint): Promise<void> {
  const [approved] = await db
    .update(schema.botBetaRequests)
    .set({ status: 'approved', decidedBy: staffId, decidedAt: new Date() })
    .where(and(eq(schema.botBetaRequests.id, row.id), eq(schema.botBetaRequests.status, 'pending')))
    .returning({ id: schema.botBetaRequests.id });
  if (!approved) throw new ApiError(ErrorCode.BOT_BETA_REQUEST_DECIDED, 409);
}

/** Back to pending, if putting the person on the list failed after claiming it. */
export async function reopenBetaRequest(row: RequestRow): Promise<void> {
  await db
    .update(schema.botBetaRequests)
    .set({ status: 'pending', decidedBy: null, decidedAt: null })
    .where(
      and(eq(schema.botBetaRequests.id, row.id), eq(schema.botBetaRequests.status, 'approved')),
    );
}

/** Rejects it, with the reason the person reads (or none). 409 if someone decided it first. */
export async function rejectBetaRequest(
  row: RequestRow,
  staffId: bigint,
  reason: string | null,
): Promise<void> {
  const [rejected] = await db
    .update(schema.botBetaRequests)
    .set({ status: 'rejected', decidedBy: staffId, decidedAt: new Date(), reason })
    .where(and(eq(schema.botBetaRequests.id, row.id), eq(schema.botBetaRequests.status, 'pending')))
    .returning({ id: schema.botBetaRequests.id });
  if (!rejected) throw new ApiError(ErrorCode.BOT_BETA_REQUEST_DECIDED, 409);
  await tellRequester(row.userId, 'rejected', reason);
}

/** The person's bell: their request was approved or rejected (always gets in). */
export async function tellRequester(
  userId: bigint,
  outcome: 'approved' | 'rejected',
  reason: string | null = null,
): Promise<void> {
  await notify([
    {
      userId,
      type: 'bot_beta_request',
      data: { betaRequest: outcome, ...(reason === null ? {} : { reason }) },
    },
  ]);
}

// --- GDPR ---

/**
 * What the export carries of someone's requests: the text, the link, how it ended, the dates and
 * the reason. Never who from the staff decided.
 */
export async function betaRequestsForExport(userId: bigint) {
  const rows = await db
    .select()
    .from(schema.botBetaRequests)
    .where(eq(schema.botBetaRequests.userId, userId))
    .orderBy(asc(schema.botBetaRequests.id))
    .limit(500);
  return rows.map((row) => ({
    id: row.id.toString(),
    text: row.text,
    link: row.link,
    status: row.status,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
    reason: row.reason,
  }));
}
