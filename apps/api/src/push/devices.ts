/**
 * The phones (docs/02, `push_devices`): registering one for a session, forgetting it, finding a
 * message's recipients' ones and the number on their app's icon.
 */
import { and, eq, gt, inArray, isNull, lte, ne, or, schema, sql } from '@klang/db';
import { generate, type PushDeviceRequest, type PushPlatform } from '@klang/shared';

import { db } from '../db.js';

export interface Device {
  readonly id: bigint;
  readonly userId: bigint;
  readonly sessionId: bigint;
  readonly platform: PushPlatform;
  readonly token: string;
  readonly locale: string;
}

/**
 * This session's phone: created, or updated if the system gave it a new token (each start of the
 * app registers it again, which also says it's alive: `last_used_at`). The same token in another
 * session (another account signed in on that phone, or this one before signing out) goes away in
 * the same transaction: the phone gets the notifications of whoever is signed in there now.
 */
export async function registerDevice(
  userId: bigint,
  sessionId: bigint,
  device: PushDeviceRequest,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(schema.pushDevices)
      .where(
        and(
          eq(schema.pushDevices.platform, device.platform),
          eq(schema.pushDevices.token, device.token),
          ne(schema.pushDevices.sessionId, sessionId),
        ),
      );
    await tx
      .insert(schema.pushDevices)
      .values({
        id: generate(),
        userId,
        sessionId,
        platform: device.platform,
        token: device.token,
        locale: device.locale,
      })
      .onConflictDoUpdate({
        target: schema.pushDevices.sessionId,
        set: {
          platform: device.platform,
          token: device.token,
          locale: device.locale,
          lastUsedAt: new Date(),
        },
      });
  });
}

/** This session's phone stops receiving notifications (signing out, the toggle off). */
export async function forgetDevice(sessionId: bigint): Promise<void> {
  await db.delete(schema.pushDevices).where(eq(schema.pushDevices.sessionId, sessionId));
}

/** The ones Apple or Google refused for good, or whose session expired. */
export async function deleteDevices(ids: readonly bigint[]): Promise<void> {
  if (ids.length === 0) return;
  await db.delete(schema.pushDevices).where(inArray(schema.pushDevices.id, [...ids]));
}

/** At most this many phones per person (one per session; sessions are capped too). */
const DEVICES_PER_USER = 20;

/**
 * These people's phones, with whether their session is still valid: an expired one gets nothing
 * (and is deleted by the caller).
 */
export async function devicesOf(
  userIds: readonly bigint[],
): Promise<{ readonly live: Device[]; readonly expired: bigint[] }> {
  if (userIds.length === 0) return { live: [], expired: [] };
  const rows = await db
    .select({
      id: schema.pushDevices.id,
      userId: schema.pushDevices.userId,
      sessionId: schema.pushDevices.sessionId,
      platform: schema.pushDevices.platform,
      token: schema.pushDevices.token,
      locale: schema.pushDevices.locale,
      expiresAt: schema.sessions.expiresAt,
    })
    .from(schema.pushDevices)
    .innerJoin(schema.sessions, eq(schema.sessions.id, schema.pushDevices.sessionId))
    .where(inArray(schema.pushDevices.userId, [...userIds]))
    .limit(userIds.length * DEVICES_PER_USER);
  const now = Date.now();
  return {
    live: rows.filter((row) => row.expiresAt.getTime() > now),
    expired: rows.filter((row) => row.expiresAt.getTime() <= now).map((row) => row.id),
  };
}

/**
 * The number on each one's app icon: their mentions and unread DMs, the web's
 * `pendingAttention` (packages/client): the `mention_count` of their read states in their servers'
 * channels, and in their DMs and groups that aren't closed, muted or in their message requests.
 * One query for all of them, by `read_states`' primary key (`user_id` first).
 */
export async function badgesOf(userIds: readonly bigint[]): Promise<Map<bigint, number>> {
  if (userIds.length === 0) return new Map();
  const now = new Date();
  const rows = await db
    .select({
      userId: schema.readStates.userId,
      total: sql<number>`coalesce(sum(${schema.readStates.mentionCount}), 0)::int`,
    })
    .from(schema.readStates)
    .innerJoin(schema.channels, eq(schema.channels.id, schema.readStates.channelId))
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
    .innerJoin(
      schema.guildMembers,
      and(
        eq(schema.guildMembers.guildId, schema.channels.guildId),
        eq(schema.guildMembers.userId, schema.readStates.userId),
      ),
    )
    .where(
      and(
        inArray(schema.readStates.userId, [...userIds]),
        gt(schema.readStates.mentionCount, 0),
        or(
          eq(schema.guilds.type, 'server'),
          and(
            isNull(schema.guildMembers.requestSince),
            isNull(schema.guildMembers.closedAt),
            or(isNull(schema.guildMembers.mutedUntil), lte(schema.guildMembers.mutedUntil, now)),
          ),
        ),
      ),
    )
    .groupBy(schema.readStates.userId)
    .limit(userIds.length);
  return new Map(rows.map((row) => [row.userId, row.total]));
}

/** Phones whose session expired, a batch at a time (the hourly sweep, consumer.ts). */
export async function deleteExpiredDevices(batch = 500): Promise<number> {
  let deleted = 0;
  for (;;) {
    const rows = await db
      .select({ id: schema.pushDevices.id })
      .from(schema.pushDevices)
      .innerJoin(schema.sessions, eq(schema.sessions.id, schema.pushDevices.sessionId))
      .where(lte(schema.sessions.expiresAt, new Date()))
      .limit(batch);
    if (rows.length === 0) return deleted;
    await deleteDevices(rows.map((row) => row.id));
    deleted += rows.length;
    if (rows.length < batch) return deleted;
  }
}
