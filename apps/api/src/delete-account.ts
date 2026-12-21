/**
 * Deleting the account (GDPR, phase 9). The full flow and its reasons are in docs/02,
 * GDPR; here, in short:
 *
 * - **Requesting it** (`requestDeletion`): it's confirmed with the password (and the 2FA
 *   code) or, in an anonymous account, by typing the username. It can't be done while
 *   owning servers with more people: they're transferred (ownership.ts) or deleted first. All sessions and connections are closed.
 * - **Registered: 30 days of grace.** Signing in again allows cancelling it
 *   (`cancelDeletion`). **Anonymous: right away**, because without a password it couldn't
 *   come back.
 * - **The purge** (`purgeAccount`) unlinks and deletes everything of theirs and anonymizes
 *   the row. Each step can be repeated harmlessly: if it's cut halfway, the next pass
 *   finishes it.
 */
import { randomBytes } from 'node:crypto';

import { and, asc, eq, gt, inArray, isNull, lte, or, schema, sql, ne } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  DELETION_GRACE_DAYS,
  generate,
  type DeletionRequested,
  type DeletionStatus,
  type RequestDeletion,
  type DeletionBlockingServer,
} from '@klang/shared';

import { deleteApplicationsOf } from './applications.js';
import { avatarPrefix, bannerPrefix, themeBackgroundPrefix } from './avatars.js';
import { revokeSubscriptionsOf } from './billing.js';
import { resumeBotsOfOwner, stopBotsOfOwner } from './bot-revocation.js';
import { announceGroup } from './conversation-events.js';
import { memberIdsOf, transferGroup, type Conversation } from './conversations.js';
import { confirmIdentity } from './credentials.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import {
  invalidatePermissions,
  publishToGuild,
  publishToUser,
  revokeGatewayTickets,
} from './gateway.js';
import { logger } from './logger.js';
import { revokePassOf } from './overture.js';
import { deleteGuild, kickMember } from './servers.js';
import { PENDING_PREFIX, deleteObjects, listKeys } from './storage.js';
import { deleteThemesOf } from './themes.js';
import { valkey } from './valkey.js';
import { removeFromVoice } from './voice.js';

const DAY_MS = 86_400_000;
/** Rows per round when unlinking messages and deleting files. */
const BATCH = 500;

type UserRow = typeof schema.users.$inferSelect;

async function userRow(userId: bigint): Promise<UserRow> {
  const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (row?.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  return row;
}

export async function deletionStatus(userId: bigint): Promise<DeletionStatus> {
  const row = await userRow(userId);
  return { scheduledFor: row.deletionScheduledFor?.toISOString() ?? null };
}

/**
 * Their servers with more people: while they have any they can't be deleted. They transfer
 * each one first (`PUT /guilds/:id/owner`, ownership.ts; the app links to it from the
 * message) or delete it. It goes through `guild_members`
 * (index by user) and not through `guilds.owner_id`, which has no index.
 */
export async function blockingServers(userId: bigint): Promise<DeletionBlockingServer[]> {
  const rows = await db
    .select({
      id: schema.guilds.id,
      name: schema.guilds.name,
      memberCount: schema.guilds.memberCount,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.userId, userId),
        eq(schema.guilds.type, 'server'),
        eq(schema.guilds.ownerId, userId),
      ),
    )
    .limit(200);
  return rows
    .filter((row) => row.memberCount > 1)
    .map((row) => ({
      id: row.id.toString(),
      name: row.name ?? '',
      memberCount: row.memberCount,
    }));
}

/** Checks the confirmation: password (and 2FA) or the username if it's anonymous. */
async function confirm(row: UserRow, input: RequestDeletion, headers: Headers) {
  if (row.isAnonymous) {
    if (input.username?.toLowerCase() !== row.username.toLowerCase()) {
      throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 403, {
        username: 'Type your username exactly as it appears.',
      });
    }
    return;
  }

  await confirmIdentity(row, input, headers);
}

/** Takes them out of everything open: sessions, gateway connections and voice. */
async function closeEverything(userId: bigint): Promise<void> {
  await db.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
  await revokeGatewayTickets(userId);
  // The gateway closes all their connections with 4011 (docs/03).
  await publishToUser(userId, GatewayEvent.ACCOUNT_DELETED, {});
  const guildId = await valkey.get(`voice:user:${userId.toString()}`);
  if (guildId !== null) await removeFromVoice(guildId, userId.toString());
}

/**
 * Requests the deletion. In a registered account it schedules it for 30 days; in an
 * anonymous one, it does it now.
 */
export async function requestDeletion(
  userId: bigint,
  input: RequestDeletion,
  headers: Headers,
): Promise<DeletionRequested> {
  const row = await userRow(userId);
  if (row.deletionScheduledFor !== null) {
    return { scheduledFor: row.deletionScheduledFor.toISOString() };
  }

  await confirm(row, input, headers);

  const servers = await blockingServers(userId);
  if (servers.length > 0) {
    throw new ApiError(ErrorCode.ACCOUNT_OWNS_SERVERS, 409, { servers });
  }

  const when = row.isAnonymous ? new Date() : new Date(Date.now() + DELETION_GRACE_DAYS * DAY_MS);
  await db
    .update(schema.users)
    .set({ deletionScheduledFor: when, updatedAt: new Date() })
    .where(eq(schema.users.id, userId));

  await closeEverything(userId);
  // Their bots stop too while the deletion is pending (U20): cancelling it starts them again,
  // and the purge deletes them.
  await stopBotsOfOwner(userId);

  if (row.isAnonymous) {
    await purgeAccount(userId);
    return { scheduledFor: null };
  }
  return { scheduledFor: when.toISOString() };
}

/** Signing in again within the grace period and keeping the account (and their bots, U20). */
export async function cancelDeletion(userId: bigint): Promise<void> {
  await db
    .update(schema.users)
    .set({ deletionScheduledFor: null, updatedAt: new Date() })
    .where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)));
  await resumeBotsOfOwner(userId);
}

/**
 * Their Stripe subscriptions are cancelled right away before deleting anything (docs/06): see
 * `revokeSubscriptionsOf`. If Stripe fails, it throws and the purge retries it.
 */
export async function cancelSubscriptionsOnDeletion(userId: bigint): Promise<void> {
  await revokeSubscriptionsOf(userId);
  // Their Overture Pass, without a refund: the number stays retired (docs/02).
  await revokePassOf(userId);
}

/** Leaves their servers and groups. They stay in DMs: the conversation is also the other user's. */
async function leaveEverything(userId: bigint): Promise<void> {
  let after = 0n;
  for (;;) {
    const rows = await db
      .select({
        guildId: schema.guilds.id,
        type: schema.guilds.type,
        ownerId: schema.guilds.ownerId,
        memberCount: schema.guilds.memberCount,
        name: schema.guilds.name,
        iconUrl: schema.guilds.iconUrl,
      })
      .from(schema.guildMembers)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
      .where(and(eq(schema.guildMembers.userId, userId), gt(schema.guildMembers.guildId, after)))
      .orderBy(asc(schema.guildMembers.guildId))
      .limit(BATCH);

    for (const guild of rows) {
      if (guild.type === 'dm') continue;
      const isOwner = guild.ownerId === userId;

      if (guild.type === 'server' && isOwner && guild.memberCount <= 1) {
        // A server only they were in goes with the account.
        await deleteGuild(guild.guildId);
        await invalidatePermissions(guild.guildId);
        await publishToGuild(guild.guildId, GatewayEvent.GUILD_DELETE, {
          id: guild.guildId.toString(),
        });
        continue;
      }

      const newOwner = await db.transaction(async (tx) => {
        await tx
          .delete(schema.memberRoles)
          .where(
            and(
              eq(schema.memberRoles.guildId, guild.guildId),
              eq(schema.memberRoles.userId, userId),
            ),
          );
        if (!isOwner) return guild.ownerId;
        // A group of theirs passes to whoever has been inside the longest, like when the
        // owner leaves (docs/02, group owner). A server of theirs with
        // people (someone joined during the grace period) is left without an owner: who gets
        // it is the owner's decision (ownership.ts), and they were asked to make it before
        // requesting the deletion; the purge doesn't make it for them.
        if (guild.type === 'group') return transferGroup(tx, guild.guildId, userId);
        await tx
          .update(schema.guilds)
          .set({ ownerId: null })
          .where(eq(schema.guilds.id, guild.guildId));
        return null;
      });
      await kickMember(guild.guildId, userId);

      if (guild.type === 'server') {
        if (isOwner)
          logger.warn(
            { guildId: guild.guildId.toString() },
            'server without an owner after deleting an account',
          );
        await invalidatePermissions(guild.guildId, userId);
        await publishToGuild(guild.guildId, GatewayEvent.GUILD_MEMBER_REMOVE, {
          guildId: guild.guildId.toString(),
          userId: userId.toString(),
        });
      } else {
        const [channel] = await db
          .select({ id: schema.channels.id })
          .from(schema.channels)
          // A group has no threads: the condition is the partial index's (docs/02).
          .where(
            and(eq(schema.channels.guildId, guild.guildId), ne(schema.channels.type, 'thread')),
          )
          .limit(1);
        if (channel) {
          const group: Conversation = {
            guildId: guild.guildId,
            channelId: channel.id,
            type: 'group',
            name: guild.name,
            iconUrl: guild.iconUrl,
            ownerId: newOwner,
            memberIds: await memberIdsOf(guild.guildId),
          };
          await announceGroup(group);
        }
      }
    }

    if (rows.length < BATCH) return;
    after = rows.at(-1)?.guildId ?? after;
  }
}

/** Their messages become authorless, in batches: they stay in the others' conversations. */
async function unlinkMessages(userId: bigint): Promise<void> {
  for (;;) {
    const batch = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(eq(schema.messages.authorId, userId))
      .orderBy(asc(schema.messages.authorId), asc(schema.messages.id))
      .limit(BATCH);
    if (batch.length === 0) return;
    await db
      .update(schema.messages)
      .set({ authorId: null })
      .where(
        and(
          eq(schema.messages.authorId, userId),
          inArray(
            schema.messages.id,
            batch.map((m) => m.id),
          ),
        ),
      );
  }
}

/** Their attachments, avatars and banners, out of storage; and their attachments' rows. */
async function deleteFiles(userId: bigint): Promise<void> {
  for (;;) {
    const batch = await db
      .select({ id: schema.attachments.id, r2Key: schema.attachments.r2Key })
      .from(schema.attachments)
      .where(eq(schema.attachments.uploaderId, userId))
      .orderBy(asc(schema.attachments.uploaderId), asc(schema.attachments.id))
      .limit(BATCH);
    if (batch.length === 0) break;
    await deleteObjects(batch.map((a) => a.r2Key));
    await db.delete(schema.attachments).where(
      inArray(
        schema.attachments.id,
        batch.map((a) => a.id),
      ),
    );
  }
  // Old avatars and banners aren't deleted when changed: their whole folders go here.
  await deleteObjects(await listKeys(avatarPrefix(userId)));
  await deleteObjects(await listKeys(bannerPrefix(userId)));
  // Their themes' backgrounds: their themes go with the account (`deleteThemesOf`).
  await deleteObjects(await listKeys(themeBackgroundPrefix(userId)));
  // And what they uploaded without confirming: the bucket's rule would delete it
  // tomorrow, but whoever asks to delete their stuff has no reason to wait.
  await deleteObjects(await listKeys(`${PENDING_PREFIX}${avatarPrefix(userId)}`));
  await deleteObjects(await listKeys(`${PENDING_PREFIX}${bannerPrefix(userId)}`));
  await deleteObjects(await listKeys(`${PENDING_PREFIX}${themeBackgroundPrefix(userId)}`));
}

/**
 * Their relationships, in both directions, notifying whoever knew about them (a block of
 * theirs isn't known to the blocked user). It's walked from their rows, which go by the
 * primary key: each friendship or request has its mirror in the other's (docs/02).
 *
 * What isn't touched are the blocks others put on them without them having a row towards
 * those others: they're those users' decision, and finding them would require walking the
 * table (there's no index by `target_id`). In their block list "Deleted user" will
 * show.
 */
async function deleteRelationships(userId: bigint): Promise<void> {
  for (;;) {
    const batch = await db
      .select({ targetId: schema.relationships.targetId, type: schema.relationships.type })
      .from(schema.relationships)
      .where(eq(schema.relationships.userId, userId))
      .orderBy(asc(schema.relationships.targetId))
      .limit(BATCH);
    if (batch.length === 0) return;

    for (const row of batch) {
      await db
        .delete(schema.relationships)
        .where(
          or(
            and(
              eq(schema.relationships.userId, userId),
              eq(schema.relationships.targetId, row.targetId),
            ),
            and(
              eq(schema.relationships.userId, row.targetId),
              eq(schema.relationships.targetId, userId),
            ),
          ),
        );
      if (row.type !== 'blocked') {
        await publishToUser(row.targetId, GatewayEvent.RELATIONSHIP_REMOVE, {
          userId: userId.toString(),
        });
      }
    }
  }
}

/**
 * The purge: unlinks and deletes everything of theirs and leaves the row anonymized
 * (docs/02, GDPR). It can be repeated: if something fails halfway, the next pass goes on
 * from where it stopped.
 */
export async function purgeAccount(userId: bigint): Promise<void> {
  const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (row?.deletedAt !== null) return;

  await cancelSubscriptionsOnDeletion(userId);
  await closeEverything(userId);
  await leaveEverything(userId);
  // Their applications (0.0.25): each bot leaves its servers, its token stops working and its
  // user becomes a "Deleted user", as when they delete one; and their place in the beta goes.
  await deleteApplicationsOf(userId);
  await unlinkMessages(userId);
  await deleteFiles(userId);
  await deleteRelationships(userId);

  const filler = randomBytes(8).toString('hex');
  await db.transaction(async (tx) => {
    await tx.delete(schema.reactions).where(eq(schema.reactions.userId, userId));
    // Their poll votes: they stop counting (docs/02, polls).
    await tx.delete(schema.pollVotes).where(eq(schema.pollVotes.userId, userId));
    await tx.delete(schema.readStates).where(eq(schema.readStates.userId, userId));
    await tx.delete(schema.notifications).where(eq(schema.notifications.userId, userId));
    await tx.delete(schema.gifFavorites).where(eq(schema.gifFavorites.userId, userId));
    // Their saved messages (docs/02, `saved_messages`): the `users` row is anonymized and
    // not deleted, so the cascade doesn't fire by itself.
    await tx.delete(schema.savedMessages).where(eq(schema.savedMessages.userId, userId));
    // The notes they wrote (by the PK's prefix). The `users` row is anonymized and not
    // deleted, so the cascade doesn't fire by itself. The ones others have about them are
    // those users' and they stay (docs/02, `user_notes`).
    await tx.delete(schema.userNotes).where(eq(schema.userNotes.ownerId, userId));
    // If their app was seen modified (docs/02, modified clients): it was to warn them
    // and for the staff while the account existed; it isn't a sanction and isn't kept.
    await tx.delete(schema.modifiedClients).where(eq(schema.modifiedClients.userId, userId));
    // If it was flagged when created (docs/02, `signup_flags`): the same, it was for the staff
    // while the account existed. The sanction and its blocks stay with whoever was sanctioned.
    await tx.delete(schema.signupFlags).where(eq(schema.signupFlags.userId, userId));
    // Their themes (for everyone: whoever had them applied goes back to Klang's) and the
    // ones they installed.
    await deleteThemesOf(tx, userId);
    await tx.delete(schema.bans).where(eq(schema.bans.userId, userId));
    await tx.delete(schema.userSettings).where(eq(schema.userSettings.userId, userId));
    await tx.delete(schema.userGames).where(eq(schema.userGames.userId, userId));
    await tx.delete(schema.userRecentGames).where(eq(schema.userRecentGames.userId, userId));
    // Their stats (docs/02, stats): theirs is added to "nobody" (user_id 0) and
    // deleted, so each server's sums don't change and nothing of theirs is left. Their
    // personal dashboards go with the account (FK). Raw SQL justified: Drizzle doesn't write
    // an INSERT … SELECT … GROUP BY with ON CONFLICT; it goes through the per-user index.
    await tx.execute(sql`
      insert into stats_daily (guild_id, day, series, target_id, user_id, value)
      select guild_id, day, series, target_id, 0, sum(value)
      from stats_daily
      where user_id = ${userId.toString()}
      group by guild_id, day, series, target_id
      on conflict (guild_id, series, day, target_id, user_id)
      do update set value = stats_daily.value + excluded.value
    `);
    await tx.delete(schema.statsDaily).where(eq(schema.statsDaily.userId, userId));
    // Their phones (docs/02, `push_devices`): their sessions' cascade takes them too.
    await tx.delete(schema.pushDevices).where(eq(schema.pushDevices.userId, userId));
    await tx.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
    await tx.delete(schema.accounts).where(eq(schema.accounts.userId, userId));
    await tx.delete(schema.twoFactors).where(eq(schema.twoFactors.userId, userId));
    await tx.delete(schema.staffMembers).where(eq(schema.staffMembers.userId, userId));
    // The row stays so the ids naming it (a DM's messages, reports, audit) keep resolving,
    // but without anything that identifies anyone.
    await tx
      .update(schema.users)
      .set({
        // Random and not derived from the id: ids are public, and someone could register
        // beforehand the name or email it would get and leave the purge stuck.
        // In English, the default language: it's seen by whoever talked with them, whatever
        // language they speak. Those deleted before keep `Usuario eliminado` (docs/02, GDPR).
        username: `deleted-${filler}`,
        displayName: 'Deleted user',
        email: `${filler}@deleted.invalid`,
        emailVerified: false,
        avatarUrl: null,
        bannerUrl: null,
        accentColor: null,
        bio: null,
        // Klang 0.0.28: the rest of the profile and the custom status.
        pronouns: null,
        profileColors: null,
        profileLinks: null,
        customStatusText: null,
        customStatusEmoji: null,
        customStatusExpiresAt: null,
        isAnonymous: false,
        twoFactorEnabled: false,
        status: 'invisible',
        flags: sql`0`,
        deletionScheduledFor: null,
        deletedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, userId));
  });

  logger.info({ userId: userId.toString() }, 'account deleted');
}

/** The accounts whose period is over, a few per pass. Returns how many were deleted. */
export async function purgeDueAccounts(cap = 50): Promise<number> {
  const due = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(and(lte(schema.users.deletionScheduledFor, new Date()), isNull(schema.users.deletedAt)))
    .limit(cap);
  let deleted = 0;
  for (const { id } of due) {
    try {
      await purgeAccount(id);
      deleted += 1;
    } catch (error) {
      // One that fails doesn't stop the others; it's retried on the next pass.
      logger.error({ err: error, userId: id.toString() }, 'could not delete an account');
    }
  }
  return deleted;
}

const LOCK = 'accounts:purge';
const EVERY_MS = 60 * 60 * 1000;

/**
 * Checks every hour whether there are accounts to delete. With several API instances only
 * one does it: the one that takes the lock in Valkey.
 */
export function schedulePurges(): () => void {
  const pass = async (): Promise<void> => {
    const token = generate().toString();
    const taken = await valkey.set(LOCK, token, 'PX', EVERY_MS - 60_000, 'NX');
    if (taken !== 'OK') return;
    const deleted = await purgeDueAccounts();
    if (deleted > 0) logger.info({ deleted }, 'account purge');
  };
  const run = (): void => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'account purge failed');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}
