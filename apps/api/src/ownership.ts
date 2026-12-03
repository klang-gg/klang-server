/**
 * Transferring a server's ownership (docs/02, ownership transfer; Klang 0.0.20), as in
 * Discord: the owner hands it to another member, confirming with their password (and the 2FA
 * code). Before this existed, whoever owned a server with people couldn't delete their
 * account (delete-account.ts).
 *
 * What changes is `guilds.owner_id` and nothing else:
 * - **The old owner's roles stay** as they were: they stop being above everything, and keep
 *   what their roles give them.
 * - **The tier stays with the server.** What pays for it (a server subscription, a Pro's
 *   included Tier 1, an Overture Pass's lifetime Tier 1) belongs to whoever pays, not to the
 *   owner (`guild_subscriptions.subscriber_user_id`, `overture_passes.boosted_guild_id`): it
 *   keeps applying, and whoever pays still manages it from their own subscription.
 * - **Discovery** stays as it was: the listing is the server's, managed with `MANAGE_GUILD`.
 */
import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  ownershipTransferRefusal,
  type ServerMeta,
  type TransferOwnership,
} from '@klang/shared';

import { confirmIdentity } from './credentials.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { invalidatePermissions, publishToGuild } from './gateway.js';
import { audit, serverMetaOf } from './servers.js';
import { isSanctioned } from './validity.js';

/** Whoever would receive it: inside, with a registered account that can look after it. */
async function assertCanReceive(guildId: bigint, ownerId: bigint, userId: bigint): Promise<void> {
  const [[member], [user]] = await Promise.all([
    db
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
      .limit(1),
    db
      .select({
        isAnonymous: schema.users.isAnonymous,
        bot: schema.users.bot,
        deletedAt: schema.users.deletedAt,
        deletionScheduledFor: schema.users.deletionScheduledFor,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1),
  ]);
  const isMember = member !== undefined && user !== undefined;
  const reason = ownershipTransferRefusal(ownerId.toString(), {
    userId: userId.toString(),
    isMember,
    isAnonymous: user?.isAnonymous ?? false,
    // A bot (0.0.25) is a member, but it never owns a server: as owner it would get every
    // permission past what its installation approved, and nobody could run the server from the
    // app (docs/09, the 0.0.25 review).
    isBot: user?.bot === true,
    unavailable:
      isMember &&
      (user.deletedAt !== null ||
        user.deletionScheduledFor !== null ||
        (await isSanctioned(userId))),
  });
  if (reason !== null) {
    throw new ApiError(ErrorCode.OWNERSHIP_TRANSFER_NOT_ALLOWED, 400, {
      reason,
      userId: userId.toString(),
    });
  }
}

/**
 * Hands the server to `input.userId`. The caller has checked it's a server and that whoever
 * asks is its owner; here it's checked again inside the transaction, with the server's row
 * locked: two transfers at once can't both go through, and the second one finds it's no
 * longer theirs.
 */
export async function transferOwnership(
  guildId: bigint,
  ownerId: bigint,
  input: TransferOwnership,
  headers: Headers,
): Promise<ServerMeta> {
  const newOwnerId = BigInt(input.userId);
  await assertCanReceive(guildId, ownerId, newOwnerId);

  // It's them: the password and, with 2FA, the code (the same as deleting the account).
  const [owner] = await db.select().from(schema.users).where(eq(schema.users.id, ownerId)).limit(1);
  if (owner?.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  if (owner.isAnonymous) throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403);
  await confirmIdentity(owner, input, headers);

  await db.transaction(async (tx) => {
    const [guild] = await tx
      .select({ ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .for('update')
      .limit(1);
    if (guild?.ownerId !== ownerId) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
        owner: 'Only the owner can transfer the server.',
      });
    }
    // Still inside: they could have left between the check and here.
    const [stillInside] = await tx
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(
        and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, newOwnerId)),
      )
      .limit(1);
    if (!stillInside) {
      throw new ApiError(ErrorCode.OWNERSHIP_TRANSFER_NOT_ALLOWED, 400, {
        reason: 'not_member',
        userId: input.userId,
      });
    }
    await tx
      .update(schema.guilds)
      .set({ ownerId: newOwnerId })
      .where(eq(schema.guilds.id, guildId));
  });

  await audit({
    guildId,
    actorId: ownerId,
    action: 'guild_owner_transfer',
    targetId: newOwnerId,
    changes: { ownerId: { before: ownerId.toString(), after: input.userId } },
  });

  // Who's above everything changed: the gateways rebuild everyone's view (the old owner
  // loses what only their ownership gave them, the new one gets it all) and the APIs drop
  // their access cache. Then what's the same for everyone, with the new `ownerId`.
  await invalidatePermissions(guildId);
  const meta = await serverMetaOf(guildId);
  await publishToGuild(guildId, GatewayEvent.GUILD_UPDATE, meta);
  return meta;
}
