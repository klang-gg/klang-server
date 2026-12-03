/**
 * A server's raid protection, on the API side (docs/02, raid protection;
 * docs/07, row 18). The decisions are pure and live in `@klang/shared`
 * (`proteccion-contra-raids.ts`); here they're fed and applied:
 *
 * - **Joining** (`assertCanJoin`): the pause and the minimum account age, on every
 *   path by which a member joins (invite, custom invite, Discovery and the Overture
 *   server).
 * - **Pausing and resuming** joins by hand (`pauseJoins`, `resumeJoins`).
 * - **The automatic alert** (`watchJoins`): after each join, a sliding window in
 *   Valkey; if it trips, the pause is written to Postgres and the managers are notified.
 *
 * The verification level (writing) isn't here: it goes with channel access
 * (permissions.ts), without extra queries on the message path (docs/04).
 */
import { and, eq, isNull, lte, or, schema, sql } from '@klang/db';
import { GatewayEvent, type GuildRaidAlertPayload } from '@klang/protocol';
import {
  RAID_ALERT,
  ErrorCode,
  JOIN_WINDOW_SCRIPT,
  recentJoinsKey,
  joinPauseUntil,
  serverJoinDenial,
  activeJoinsPause,
  triggersRaidAlert,
  type JoinPauseDuration,
  type JoinsPause,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { publishToGuild } from './gateway.js';
import { logger } from './logger.js';
import { audit, serverMetaOf } from './servers.js';
import { valkey } from './valkey.js';

/**
 * Whether someone can join a server now: no pause and an account of the age it asks for.
 * If not, 403 with the reason and until when (`4062`, `4061`). Every join path calls it
 * **after** checking the ban and seeing they're not already inside (using an invite again
 * while inside isn't joining).
 *
 * One round trip: the server's row and the account's, at once and by their keys.
 */
export async function assertCanJoin(guildId: bigint, userId: bigint): Promise<void> {
  const [[guild], [account]] = await Promise.all([
    db
      .select({
        minAccountAgeSeconds: schema.guilds.minAccountAgeSeconds,
        joinsPausedUntil: schema.guilds.joinsPausedUntil,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
    db
      .select({ createdAt: schema.users.createdAt })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1),
  ]);
  if (!guild || !account) return;

  const reason = serverJoinDenial({
    pausedUntil: guild.joinsPausedUntil,
    minSeconds: guild.minAccountAgeSeconds,
    accountCreatedAt: account.createdAt.getTime(),
  });
  if (reason === null) return;
  if (reason.reason === 'paused') {
    throw new ApiError(ErrorCode.JOINS_PAUSED, 403, {
      until: reason.until === null ? null : new Date(reason.until).toISOString(),
    });
  }
  throw new ApiError(ErrorCode.ACCOUNT_TOO_NEW, 403, {
    minAccountAgeSeconds: reason.minSeconds,
    until: new Date(reason.until).toISOString(),
  });
}

/** What the audit log says about a pause: until when (ISO), or `null` if endless or no pause. */
function untilForAudit(pause: JoinsPause | null): string | null {
  return pause?.until ?? null;
}

/** The pause standing now, and whether the platform staff set it. */
async function currentPause(guildId: bigint) {
  const [before] = await db
    .select({
      joinsPausedUntil: schema.guilds.joinsPausedUntil,
      joinsPausedByAlert: schema.guilds.joinsPausedByAlert,
      joinsPausedByStaff: schema.guilds.joinsPausedByStaff,
    })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (!before) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  const standing = activeJoinsPause(before.joinsPausedUntil, before.joinsPausedByAlert);
  return { before, standing, byStaff: standing !== null && before.joinsPausedByStaff };
}

/**
 * Pauses joins (1 h, 6 h, 24 h or until they're resumed), by hand, by someone with
 * `MANAGE_GUILD` (the route checks it) or, with `byStaff`, by the platform staff (docs/02,
 * pausing joins from the panel). Overwrites any existing one, also one from the alert: the
 * managers decide; but while the staff's lasts, only the staff touches it (`4063`). To the
 * server's audit log (the staff's, without an actor, like the alert) and `GUILD_UPDATE`.
 */
export async function pauseJoins(
  guildId: bigint,
  actorId: bigint | null,
  durationSeconds: JoinPauseDuration | null,
  byStaff = false,
): Promise<void> {
  const { before, byStaff: staffPause } = await currentPause(guildId);
  if (staffPause && !byStaff) throw new ApiError(ErrorCode.JOINS_PAUSED_BY_STAFF, 403);

  const until = joinPauseUntil(durationSeconds);
  await db
    .update(schema.guilds)
    .set({ joinsPausedUntil: until, joinsPausedByAlert: false, joinsPausedByStaff: byStaff })
    .where(eq(schema.guilds.id, guildId));

  await audit({
    guildId,
    actorId: byStaff ? null : actorId,
    action: 'guild_joins_pause',
    changes: {
      until: {
        before: untilForAudit(activeJoinsPause(before.joinsPausedUntil, before.joinsPausedByAlert)),
        after: untilForAudit(activeJoinsPause(until, false)),
      },
    },
  });
  await publishToGuild(guildId, GatewayEvent.GUILD_UPDATE, await serverMetaOf(guildId));
}

/**
 * Resumes joins, whether a user, the alert or the staff paused them; the staff's, only the
 * staff (`byStaff`; `4063` otherwise). Without a standing pause it does nothing (no audit
 * log, no event): returns `false`.
 */
export async function resumeJoins(
  guildId: bigint,
  actorId: bigint | null,
  byStaff = false,
): Promise<boolean> {
  const { byStaff: staffPause } = await currentPause(guildId);
  if (staffPause && !byStaff) throw new ApiError(ErrorCode.JOINS_PAUSED_BY_STAFF, 403);
  const [removed] = await db
    .update(schema.guilds)
    .set({ joinsPausedUntil: null, joinsPausedByAlert: false, joinsPausedByStaff: false })
    .where(and(eq(schema.guilds.id, guildId), sql`${schema.guilds.joinsPausedUntil} > now()`))
    .returning({ id: schema.guilds.id });
  if (!removed) return false;

  // Another batch of joins is needed for the alert to trip again.
  await valkey.del(recentJoinsKey(guildId.toString())).catch(() => undefined);
  await audit({ guildId, actorId: byStaff ? null : actorId, action: 'guild_joins_resume' });
  await publishToGuild(guildId, GatewayEvent.GUILD_UPDATE, await serverMetaOf(guildId));
  return true;
}

/**
 * After a new join in a server: it counts it in the alert's window and, if it trips,
 * pauses. It never makes the joiner fail or wait: it's called without awaiting and each
 * failure stays in the log (`void watchJoins(…)`).
 */
export async function watchJoins(guildId: bigint, userId: bigint): Promise<void> {
  try {
    const [guild] = await db
      .select({
        type: schema.guilds.type,
        raidAlerts: schema.guilds.raidAlerts,
        memberCount: schema.guilds.memberCount,
        createdAt: schema.guilds.createdAt,
        joinsPausedUntil: schema.guilds.joinsPausedUntil,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1);
    if (guild?.type !== 'server' || !guild.raidAlerts) return;

    const now = Date.now();
    const joins = Number(
      await valkey.eval(
        JOIN_WINDOW_SCRIPT,
        1,
        recentJoinsKey(guildId.toString()),
        String(now),
        String(RAID_ALERT.windowSeconds * 1000),
        userId.toString(),
      ),
    );
    const trips = triggersRaidAlert(
      {
        enabled: guild.raidAlerts,
        joins,
        members: guild.memberCount,
        serverCreatedAt: guild.createdAt.getTime(),
        paused: activeJoinsPause(guild.joinsPausedUntil, false, now) !== null,
      },
      now,
    );
    if (trips) await triggerAlert(guildId, joins, now);
  } catch (error) {
    logger.error({ err: error, guildId: guildId.toString() }, 'raids: could not watch the join');
  }
}

/**
 * The alert has tripped: joins are paused for an hour, **in Postgres** (Valkey only
 * counts). The `UPDATE` only writes if there was no standing pause and the alert is still
 * on, so out of several joins at once (or several APIs) only one sets it, logs it and
 * notifies.
 */
async function triggerAlert(guildId: bigint, joins: number, now: number): Promise<void> {
  const until = new Date(now + RAID_ALERT.pauseSeconds * 1000);
  const [set] = await db
    .update(schema.guilds)
    .set({ joinsPausedUntil: until, joinsPausedByAlert: true, joinsPausedByStaff: false })
    .where(
      and(
        eq(schema.guilds.id, guildId),
        eq(schema.guilds.raidAlerts, true),
        or(isNull(schema.guilds.joinsPausedUntil), lte(schema.guilds.joinsPausedUntil, sql`now()`)),
      ),
    )
    .returning({ id: schema.guilds.id });
  if (!set) return;

  await valkey.del(recentJoinsKey(guildId.toString())).catch(() => undefined);
  await audit({
    guildId,
    actorId: null,
    action: 'guild_raid_alert',
    changes: {
      joins: { before: null, after: joins },
      window: { before: null, after: RAID_ALERT.windowSeconds },
      until: { before: null, after: until.toISOString() },
    },
  });
  await publishToGuild(guildId, GatewayEvent.GUILD_UPDATE, await serverMetaOf(guildId));
  // Only to the server's managers: the gateway filters it by `MANAGE_GUILD` (docs/03).
  const alert: GuildRaidAlertPayload = {
    guildId: guildId.toString(),
    joins,
    windowSeconds: RAID_ALERT.windowSeconds,
    until: until.toISOString(),
  };
  await publishToGuild(guildId, GatewayEvent.GUILD_RAID_ALERT, alert);
  logger.warn({ guildId: guildId.toString(), joins }, "raids: the alert paused a server's joins");
}
