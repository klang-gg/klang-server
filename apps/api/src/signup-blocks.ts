/**
 * Coming back with another account (docs/02, signup_blocks; docs/09, ban evasion): when banning or
 * suspending someone, for a while (30 days at most) their IPs and devices become signup blocks.
 * Only creating: signing into an account that already exists keeps working.
 *
 * Since Klang 0.0.26 (CGNAT: a mobile carrier puts hundreds of people behind one IPv4):
 * - a **device** block refuses the sign-up, as before, and the refused attempt is kept 30 days
 *   (`signup_attempts`) so the staff can answer whoever writes to the contact address;
 * - an **IP** block alone doesn't refuse: the account is created and flagged for review
 *   (`signup_flags`);
 * - an IP used by at least 3 other devices in the last 30 days counts as **shared** when it's
 *   recorded (`isSharedIp`): it stays in the list for the staff, and flags nothing. Both numbers
 *   are Cloud's defaults of `SIGNUP_SHARED_IP_MIN_DEVICES` and `SIGNUP_SHARED_IP_WINDOW_DAYS`.
 *
 * Everything lives in Postgres: signup does an indexed query (`signup_blocks_active_idx`)
 * with `LIMIT 1`, and creating accounts is rare next to everything else. No Valkey cache.
 */
import {
  and,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  schema,
  sql,
} from '@klang/db';
import {
  DEVICE_HEADER,
  SIGNUP_ATTEMPT_DAYS,
  SIGNUP_BLOCKED_ERROR,
  SIGNUP_FLAG_CLEARED_DAYS,
  SIGNUP_FLAG_PENDING_DAYS,
  ERROR_MESSAGES,
  ErrorCode,
  signupBlockExpiry,
  isDeviceId,
  isSharedIp,
  generate,
  ipBlockValue,
  ipBucketKey,
  sessionIpOfBlockValue,
  type SignupBlockKind,
} from '@klang/shared';
import { APIError } from 'better-auth/api';

import { db } from './db.js';
import { env } from './env.js';
import { REAL_IP_HEADER } from './http.js';
import { logger } from './logger.js';
import { isSanctioned, activeSanction } from './validity.js';
import { valkey } from './valkey.js';

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
export type SignupBlockRow = typeof schema.signupBlocks.$inferSelect;
type SanctionRow = typeof schema.platformSanctions.$inferSelect;

/** How many sessions are looked at when sanctioning: more than enough for any real one. */
const SESSIONS_ON_SANCTION = 200;
const DAY_MS = 86_400_000;

/** The device mark from some headers, if it comes and has the exact shape. */
export function deviceOf(headers: Headers | null | undefined): string | null {
  const value = headers?.get(DEVICE_HEADER) ?? null;
  return isDeviceId(value) ? value : null;
}

interface BlockValue {
  readonly kind: SignupBlockKind;
  readonly value: string;
  /** An IP's other devices in the last 30 days (`otherDevicesByIp`); null for a device. */
  readonly otherDevices?: number | null;
}

/** What's blocked (or looked up) from an IP and a device: whatever is blockable. */
function valuesOf(ip: string | null | undefined, device: string | null | undefined): BlockValue[] {
  const values: BlockValue[] = [];
  const ofIp = ipBlockValue(ip);
  if (ofIp !== null) values.push({ kind: 'ip', value: ofIp });
  if (isDeviceId(device)) values.push({ kind: 'device', value: device });
  return values;
}

function activeFor(values: readonly BlockValue[], now: Date) {
  return and(
    isNull(schema.signupBlocks.liftedAt),
    gt(schema.signupBlocks.expiresAt, now),
    or(
      ...values.map((v) =>
        and(eq(schema.signupBlocks.kind, v.kind), eq(schema.signupBlocks.value, v.value)),
      ),
    ),
  );
}

// --- Sign-up ---

/** An IP block that matched a sign-up: the account is created and flagged with it. */
export interface IpMatch {
  readonly blockId: bigint;
  readonly sanctionId: bigint;
  readonly sanctionedUserId: bigint;
  readonly value: string;
}

/**
 * Better Auth calls it before creating any user (signup or anonymous). If the request's device
 * has an active block, there's no account: the attempt is kept (`signup_attempts`) and it
 * answers 403 with a message that doesn't say why nor since when (the web shows it by its
 * `code`). If only its IP (or its /64) has one that isn't shared, it returns that block: the
 * account is created and flagged (`flagNewAccount`). `email` is null for an anonymous one.
 */
export async function assertCanCreateAccount(
  headers: Headers | null | undefined,
  email: string | null = null,
): Promise<IpMatch | null> {
  const rawIp = headers?.get(REAL_IP_HEADER) ?? null;
  const device = deviceOf(headers);
  const values = valuesOf(rawIp, device);
  if (values.length === 0) return null;
  const [block] = await db
    .select({
      id: schema.signupBlocks.id,
      kind: schema.signupBlocks.kind,
      value: schema.signupBlocks.value,
      userId: schema.signupBlocks.userId,
      sanctionId: schema.signupBlocks.sanctionId,
    })
    .from(schema.signupBlocks)
    .where(
      and(
        activeFor(values, new Date()),
        // A shared IP flags nothing (0.0.26); a device always counts.
        or(eq(schema.signupBlocks.kind, 'device'), eq(schema.signupBlocks.shared, false)),
      ),
    )
    // `device` comes after `ip` in the enum: a device block, if there's one, comes first.
    .orderBy(desc(schema.signupBlocks.kind))
    .limit(1);
  if (block === undefined) return null;
  if (block.kind === 'ip') {
    return {
      blockId: block.id,
      sanctionId: block.sanctionId,
      sanctionedUserId: block.userId,
      value: block.value,
    };
  }
  await recordAttempt({
    blockId: block.id,
    kind: block.kind,
    sanctionId: block.sanctionId,
    email,
    ip: rawIp,
    device,
  });
  throw new APIError('FORBIDDEN', signupBlockedBody());
}

/**
 * The refusal's body: neutral (it doesn't say why) and with a way out, the instance's contact
 * address (`CONTACT_EMAIL`, 0.0.30) if it has one, in the message and as `contact` for the web to
 * say it in the person's language. Never an address written in the code: each instance has its own.
 */
export function signupBlockedBody(contact = env.CONTACT_EMAIL): {
  code: string;
  message: string;
  contact?: string;
} {
  const message = ERROR_MESSAGES[ErrorCode.SIGNUP_BLOCKED];
  return contact === undefined
    ? { code: SIGNUP_BLOCKED_ERROR, message }
    : {
        code: SIGNUP_BLOCKED_ERROR,
        message: `${message} If you think it’s a mistake, write to ${contact}.`,
        contact,
      };
}

/**
 * Keeps a refused sign-up (docs/02, `signup_attempts`): the minimum to answer whoever writes to
 * the contact address, for 30 days. If it fails, it's logged and the sign-up is refused all the same.
 */
async function recordAttempt(input: {
  readonly blockId: bigint;
  readonly kind: SignupBlockKind;
  readonly sanctionId: bigint;
  readonly email: string | null;
  readonly ip: string | null;
  readonly device: string | null;
}): Promise<void> {
  const ip = input.ip === null || input.ip.trim() === '' ? null : ipBucketKey(input.ip.trim());
  try {
    await db.insert(schema.signupAttempts).values({
      id: generate(),
      blockId: input.blockId,
      kind: input.kind,
      sanctionId: input.sanctionId,
      email: input.email === null ? null : input.email.trim().toLowerCase().slice(0, 320),
      ip: ip === null ? null : ip.slice(0, 64),
      deviceId: input.device,
    });
  } catch (error) {
    logger.warn({ err: error }, 'could not record a refused sign-up');
  }
}

/**
 * Flags a new account created from the IP of someone sanctioned (docs/02, `signup_flags`), once:
 * the account already exists (Better Auth's `user.create.after`). If it fails, it's logged: the
 * account stays, it just isn't flagged.
 */
export async function flagNewAccount(userId: bigint, match: IpMatch): Promise<void> {
  try {
    await db
      .insert(schema.signupFlags)
      .values({
        id: generate(),
        userId,
        blockId: match.blockId,
        value: match.value,
        sanctionId: match.sanctionId,
        sanctionedUserId: match.sanctionedUserId,
      })
      .onConflictDoNothing({ target: schema.signupFlags.userId });
  } catch (error) {
    logger.warn({ err: error }, 'could not flag a new account');
  }
}

// --- Recording them ---

/**
 * How many **other** devices signed in from each of these IPs (as `sessions.ip_address` keeps
 * them) in the last `SIGNUP_SHARED_IP_WINDOW_DAYS` (30 by default), not counting `userId`'s sessions nor `ownDevices` (the sanctioned
 * person's other accounts usually share their device). One grouped query, by
 * `sessions_ip_address_idx`.
 */
export async function otherDevicesByIp(
  executor: Executor,
  ips: readonly string[],
  userId: bigint | null,
  ownDevices: readonly string[],
  now = new Date(),
): Promise<Map<string, number>> {
  if (ips.length === 0) return new Map();
  const since = new Date(now.getTime() - env.SIGNUP_SHARED_IP_WINDOW_DAYS * DAY_MS);
  const rows = await executor
    .select({ ip: schema.sessions.ipAddress, n: countDistinct(schema.sessions.deviceId) })
    .from(schema.sessions)
    .where(
      and(
        inArray(schema.sessions.ipAddress, [...ips]),
        isNotNull(schema.sessions.deviceId),
        gte(schema.sessions.updatedAt, since),
        userId === null ? undefined : ne(schema.sessions.userId, userId),
        ownDevices.length === 0 ? undefined : notInArray(schema.sessions.deviceId, [...ownDevices]),
      ),
    )
    .groupBy(schema.sessions.ipAddress)
    .limit(ips.length);
  return new Map(rows.flatMap((r) => (r.ip === null ? [] : [[r.ip, r.n] as const])));
}

/**
 * The values to block from some sessions (as they're kept: Better Auth's IP, the device), with
 * each IP's other devices. Without repeats: the same /64 from two sessions, its highest count.
 */
async function valuesFromSessions(
  executor: Executor,
  userId: bigint,
  sessions: readonly { readonly ip: string | null; readonly device: string | null }[],
  ownDevices: readonly string[],
): Promise<BlockValue[]> {
  const ips = [
    ...new Set(
      sessions.flatMap((s) => (s.ip !== null && ipBlockValue(s.ip) !== null ? [s.ip] : [])),
    ),
  ];
  const counts = await otherDevicesByIp(executor, ips, userId, ownDevices);
  const seen = new Map<string, BlockValue>();
  for (const s of sessions) {
    for (const v of valuesOf(s.ip, s.device)) {
      const key = `${v.kind}:${v.value}`;
      const others = v.kind === 'ip' ? (counts.get(s.ip ?? '') ?? 0) : null;
      const before = seen.get(key);
      if (before === undefined || (others !== null && others > (before.otherDevices ?? 0))) {
        seen.set(key, { ...v, otherDevices: others });
      }
    }
  }
  return [...seen.values()];
}

/**
 * Records a sanction's blocks. If the same one was already there (same sanction, kind and
 * value), it's extended to the new expiry if that's later, with the IP's new count; if the staff
 * had lifted it, that's respected and it isn't set again. Returns how many were created or
 * extended.
 */
async function record(
  executor: Executor,
  sanction: Pick<SanctionRow, 'id' | 'userId'>,
  values: readonly BlockValue[],
  expiresAt: Date,
): Promise<number> {
  if (values.length === 0 || sanction.userId === null) return 0;
  const userId = sanction.userId;
  const rows = await executor
    .insert(schema.signupBlocks)
    .values(
      values.map((v) => ({
        id: generate(),
        kind: v.kind,
        value: v.value,
        userId,
        sanctionId: sanction.id,
        expiresAt,
        shared:
          v.kind === 'ip' && isSharedIp(v.otherDevices ?? 0, env.SIGNUP_SHARED_IP_MIN_DEVICES),
        otherDevices: v.kind === 'ip' ? (v.otherDevices ?? 0) : null,
      })),
    )
    .onConflictDoUpdate({
      target: [schema.signupBlocks.sanctionId, schema.signupBlocks.kind, schema.signupBlocks.value],
      set: {
        expiresAt: sql`greatest(${schema.signupBlocks.expiresAt}, excluded.expires_at)`,
        shared: sql`excluded.shared`,
        otherDevices: sql`excluded.other_devices`,
      },
      setWhere: isNull(schema.signupBlocks.liftedAt),
    })
    .returning({ id: schema.signupBlocks.id });
  return rows.length;
}

/** The devices of someone's sessions (the newest 200), well formed. */
async function devicesOf(executor: Executor, userId: bigint): Promise<string[]> {
  const rows = await executor
    .select({ device: schema.sessions.deviceId })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.userId, userId), isNotNull(schema.sessions.deviceId)))
    .orderBy(desc(schema.sessions.createdAt))
    .limit(SESSIONS_ON_SANCTION);
  return [...new Set(rows.flatMap((r) => (isDeviceId(r.device) ? [r.device] : [])))];
}

/**
 * When sanctioning (inside the sanction's transaction): the IPs and devices of their
 * sessions become signup blocks, with the sanction's expiry (30 days at most). Each IP goes
 * with how many other devices used it; a shared one is marked so (`isSharedIp`). A warning or
 * a server suspension block nothing. Returns how many.
 */
export async function blockOnSanction(tx: Executor, sanction: SanctionRow): Promise<number> {
  if (sanction.userId === null) return 0;
  const expiresAt = signupBlockExpiry(sanction);
  if (expiresAt === null) return 0;
  const sessions = await tx
    .select({ ip: schema.sessions.ipAddress, device: schema.sessions.deviceId })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, sanction.userId))
    .orderBy(desc(schema.sessions.createdAt))
    .limit(SESSIONS_ON_SANCTION);
  const own = [...new Set(sessions.flatMap((s) => (isDeviceId(s.device) ? [s.device] : [])))];
  const values = await valuesFromSessions(tx, sanction.userId, sessions, own);
  return record(tx, sanction, values, expiresAt);
}

/**
 * When someone with a sanction in force signs in again (Better Auth, when creating the
 * session): their IP and device are added to that sanction's blocks, counting from now (the IP
 * with its shared check). It's the clearest sign they're trying to come back. The usual case
 * (nobody sanctioned) is a Valkey read (`isSanctioned`, the same cache as every request).
 *
 * It's the extra bit: if it fails, it's logged and the sign-in goes on, so nobody is left
 * unable to sign into their account because of this.
 */
export async function blockOnReturn(session: {
  readonly userId: string;
  readonly ipAddress?: string | null | undefined;
  readonly deviceId?: string | null | undefined;
}): Promise<void> {
  try {
    const userId = BigInt(session.userId);
    if (!(await isSanctioned(userId))) return;
    const sanction = await activeSanction(userId);
    if (sanction === null) return;
    const expiresAt = signupBlockExpiry(sanction);
    if (expiresAt === null) return;
    const own = await devicesOf(db, userId);
    const values = await valuesFromSessions(
      db,
      userId,
      [{ ip: session.ipAddress ?? null, device: session.deviceId ?? null }],
      own,
    );
    await record(db, sanction, values, expiresAt);
  } catch (error) {
    logger.warn({ err: error }, 'could not record the signup blocks on sign-in');
  }
}

/** When revoking the sanction: all of its blocks still standing are lifted. Returns how many. */
export async function liftSanctionBlocks(
  executor: Executor,
  sanctionId: bigint,
  staffId: bigint,
): Promise<number> {
  const rows = await executor
    .update(schema.signupBlocks)
    .set({ liftedAt: new Date(), liftedBy: staffId })
    .where(
      and(eq(schema.signupBlocks.sanctionId, sanctionId), isNull(schema.signupBlocks.liftedAt)),
    )
    .returning({ id: schema.signupBlocks.id });
  return rows.length;
}

/** Lifts one by hand (the admin panel). Null if it doesn't exist or was already lifted. */
export async function liftSignupBlock(id: bigint, staffId: bigint): Promise<SignupBlockRow | null> {
  const [row] = await db
    .update(schema.signupBlocks)
    .set({ liftedAt: new Date(), liftedBy: staffId })
    .where(and(eq(schema.signupBlocks.id, id), isNull(schema.signupBlocks.liftedAt)))
    .returning();
  return row ?? null;
}

/**
 * Sets the device mark on an open session that doesn't have it yet (those from before it
 * existed): the gateway ticket calls it. One write per session, not per request: with the
 * mark already set, the `WHERE` touches nothing.
 */
export async function backfillDevice(sessionId: string, device: string): Promise<void> {
  await db
    .update(schema.sessions)
    .set({ deviceId: device })
    .where(and(eq(schema.sessions.id, BigInt(sessionId)), isNull(schema.sessions.deviceId)));
}

// --- Reviewing the blocks recorded before 0.0.26 ---

/** An IP block in force that looks shared by the rule of 0.0.26 (`isSharedIp`). */
export interface SharedIpBlock {
  readonly id: bigint;
  readonly value: string;
  readonly userId: bigint;
  readonly sanctionId: bigint;
  readonly expiresAt: Date;
  readonly otherDevices: number;
}

/** How many IP blocks in force the review looks at, at most. */
const REVIEW_LIMIT = 2000;

/**
 * The IP blocks in force not marked as shared whose IP looks shared now: by `isSharedIp` with the
 * env's threshold and window (3 other devices in 30 days by default), not counting the sanctioned person's (their sessions' and the sanction's
 * device blocks). Read only. For those recorded before 0.0.26, which didn't look (docs/18, the
 * CLI `signup-blocks shared`).
 */
export async function findSharedIpBlocks(now = new Date()): Promise<SharedIpBlock[]> {
  const blocks = await db
    .select()
    .from(schema.signupBlocks)
    .where(
      and(
        eq(schema.signupBlocks.kind, 'ip'),
        isNull(schema.signupBlocks.liftedAt),
        gt(schema.signupBlocks.expiresAt, now),
        eq(schema.signupBlocks.shared, false),
      ),
    )
    .orderBy(desc(schema.signupBlocks.id))
    .limit(REVIEW_LIMIT);
  const found: SharedIpBlock[] = [];
  const ownBySanction = new Map<string, string[]>();
  for (const block of blocks) {
    const ip = sessionIpOfBlockValue(block.value);
    if (ip === null) continue;
    const key = block.sanctionId.toString();
    let own = ownBySanction.get(key);
    if (own === undefined) {
      const deviceBlocks = await db
        .select({ value: schema.signupBlocks.value })
        .from(schema.signupBlocks)
        .where(
          and(
            eq(schema.signupBlocks.sanctionId, block.sanctionId),
            eq(schema.signupBlocks.kind, 'device'),
          ),
        )
        .limit(SESSIONS_ON_SANCTION);
      own = [
        ...new Set([...deviceBlocks.map((d) => d.value), ...(await devicesOf(db, block.userId))]),
      ];
      ownBySanction.set(key, own);
    }
    const others = (await otherDevicesByIp(db, [ip], block.userId, own, now)).get(ip) ?? 0;
    if (isSharedIp(others, env.SIGNUP_SHARED_IP_MIN_DEVICES)) {
      found.push({
        id: block.id,
        value: block.value,
        userId: block.userId,
        sanctionId: block.sanctionId,
        expiresAt: block.expiresAt,
        otherDevices: others,
      });
    }
  }
  return found;
}

/**
 * Lifts those blocks and marks them shared, as 0.0.26 would have recorded them: one at a time,
 * each with its `signup_block_lift` in the staff log under `staffId`. Returns how many.
 */
export async function liftSharedIpBlocks(
  blocks: readonly SharedIpBlock[],
  staffId: bigint,
  reason: string,
): Promise<number> {
  let lifted = 0;
  for (const block of blocks) {
    const [row] = await db
      .update(schema.signupBlocks)
      .set({
        liftedAt: new Date(),
        liftedBy: staffId,
        shared: true,
        otherDevices: block.otherDevices,
      })
      .where(and(eq(schema.signupBlocks.id, block.id), isNull(schema.signupBlocks.liftedAt)))
      .returning({ id: schema.signupBlocks.id });
    if (row === undefined) continue;
    await db.insert(schema.staffAuditLogs).values({
      id: generate(),
      staffId,
      action: 'signup_block_lift',
      targetType: 'user',
      targetId: block.userId,
      reason,
      details: {
        block: block.id.toString(),
        sanction: block.sanctionId.toString(),
        type: 'ip',
        value: block.value,
        otherDevices: block.otherDevices,
      },
    });
    lifted += 1;
  }
  return lifted;
}

// --- The cleanup ---

/** How long a block is kept after expiring (at most, an IP 37 days). */
export const KEEP_AFTER_EXPIRY_MS = 7 * 86_400_000;
const BATCH = 1000;
const EVERY_MS = 60 * 60 * 1000;
const LOCK = 'signup-blocks:cleanup:lock';

/** Deletes those that expired before `before`. Returns how many. */
export async function cleanExpiredSignupBlocks(before: Date): Promise<number> {
  let deleted = 0;
  for (;;) {
    const candidates = db
      .select({ id: schema.signupBlocks.id })
      .from(schema.signupBlocks)
      .where(lt(schema.signupBlocks.expiresAt, before))
      .limit(BATCH);
    const rows = await db
      .delete(schema.signupBlocks)
      .where(inArray(schema.signupBlocks.id, candidates))
      .returning({ id: schema.signupBlocks.id });
    deleted += rows.length;
    if (rows.length < BATCH) return deleted;
  }
}

/** Deletes the refused sign-ups older than 30 days (`signup_attempts_created_at_idx`). */
export async function cleanOldSignupAttempts(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - SIGNUP_ATTEMPT_DAYS * DAY_MS);
  let deleted = 0;
  for (;;) {
    const candidates = db
      .select({ id: schema.signupAttempts.id })
      .from(schema.signupAttempts)
      .where(lt(schema.signupAttempts.createdAt, before))
      .limit(BATCH);
    const rows = await db
      .delete(schema.signupAttempts)
      .where(inArray(schema.signupAttempts.id, candidates))
      .returning({ id: schema.signupAttempts.id });
    deleted += rows.length;
    if (rows.length < BATCH) return deleted;
  }
}

/**
 * Deletes the flags reviewed more than 30 days ago and those nobody reviewed in 90 days
 * (`signup_flags_cleared_at_idx`, `signup_flags_created_at_idx`).
 */
export async function cleanOldSignupFlags(now = new Date()): Promise<number> {
  const cleared = new Date(now.getTime() - SIGNUP_FLAG_CLEARED_DAYS * DAY_MS);
  const created = new Date(now.getTime() - SIGNUP_FLAG_PENDING_DAYS * DAY_MS);
  let deleted = 0;
  for (;;) {
    const candidates = db
      .select({ id: schema.signupFlags.id })
      .from(schema.signupFlags)
      .where(
        or(lt(schema.signupFlags.clearedAt, cleared), lt(schema.signupFlags.createdAt, created)),
      )
      .limit(BATCH);
    const rows = await db
      .delete(schema.signupFlags)
      .where(inArray(schema.signupFlags.id, candidates))
      .returning({ id: schema.signupFlags.id });
    deleted += rows.length;
    if (rows.length < BATCH) return deleted;
  }
}

/** Every hour, in a single API instance (the one that takes the lock). */
export function scheduleSignupBlockCleanup(): () => void {
  const pass = async (): Promise<void> => {
    const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 60_000, 'NX');
    if (taken !== 'OK') return;
    const now = new Date();
    const blocks = await cleanExpiredSignupBlocks(new Date(now.getTime() - KEEP_AFTER_EXPIRY_MS));
    const attempts = await cleanOldSignupAttempts(now);
    const flags = await cleanOldSignupFlags(now);
    if (blocks + attempts + flags > 0) {
      logger.info({ blocks, attempts, flags }, 'old signup blocks, attempts and flags deleted');
    }
  };
  const run = (): void => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to delete the old signup blocks');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}
