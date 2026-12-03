/**
 * Temporarily timing someone out in a server (Discord's *timeout*; docs/04, timeouts,
 * and docs/02, `communication_disabled_until`).
 *
 * Two pieces:
 *
 * - `assertCanTimeout`: the route's part (the requester has `MODERATE_MEMBERS`,
 *   is above, the other one is inside and isn't the owner nor an administrator).
 * - `timeoutMember`: the effect, **without** checking permissions. It's the door for
 *   whoever times out from the server side (AutoMod, `automod/check.ts`): whoever calls
 *   it has already decided it's allowed.
 *
 * Every change is written to Postgres first and notified afterwards. When
 * it expires nothing is written: it's compared with the clock (and the gateway rebuilds
 * the view at that time).
 */
import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, canTimeOut, type GuildMember } from '@klang/shared';

import { db } from './db.js';
import { ApiError, UnknownMemberError } from './errors.js';
import { invalidatePermissions, publishToGuild } from './gateway.js';
import { requireGuildMembership, missingPermissionError } from './permissions.js';
import { audit, memberOf } from './servers.js';
import { removeFromVoice } from './voice.js';

/**
 * Checks that `actorId` can time out `targetId` in that server (or remove the timeout,
 * which requires the same). 404 if the server isn't a server or the other one isn't
 * inside; `4010` if the requester is timed out; `4001` if it's not their call
 * (permission or hierarchy).
 */
export async function assertCanTimeout(
  guildId: bigint,
  actorId: bigint,
  targetId: bigint,
): Promise<void> {
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (guild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  const actor = await requireGuildMembership(guildId, actorId);
  const target = await requireGuildMembership(guildId, targetId).catch(() => {
    throw new UnknownMemberError(ErrorCode.UNKNOWN_USER);
  });

  const context = {
    type: 'server' as const,
    ownerId: actor.ownerId,
    everyoneRole: actor.everyoneRole,
  };
  if (!canTimeOut(actor.member, target.member, context)) throw missingPermissionError(actor.member);
}

/**
 * Times someone out until `hasta`, or removes the timeout with `null`. Without checking
 * permissions: that's the caller's job (`assertCanTimeout` in the route).
 *
 * 1. The column, in Postgres.
 * 2. The audit (`member_timeout`, with the before and after and, if there is one, the
 *    reason).
 * 3. That server's permission caches, and the view rebuilt for the user (their trimmed
 *    permissions and `me.communicationDisabledUntil`).
 * 4. `GUILD_MEMBER_UPDATE` to the whole server: the icon in the member list.
 * 5. If they're timed out and in voice, out of voice.
 *
 * Returns their member record as it ended up, or `null` if they're not in the server.
 */
export async function timeoutMember(options: {
  readonly guildId: bigint;
  readonly userId: bigint;
  readonly until: Date | null;
  readonly reason?: string | null | undefined;
  readonly actorId: bigint;
  /**
   * If AutoMod times them out, the rule that tripped (it goes in the audit log as
   * `changes.regla`, with the same shape as the AutoMod rows, and the web shows it as
   * "AutoMod timed out…").
   */
  readonly rule?: { readonly id: string; readonly name: string; readonly type: string };
}): Promise<GuildMember | null> {
  const { guildId, userId, until, actorId } = options;
  const where = and(
    eq(schema.guildMembers.guildId, guildId),
    eq(schema.guildMembers.userId, userId),
  );

  const [before] = await db
    .select({ until: schema.guildMembers.communicationDisabledUntil })
    .from(schema.guildMembers)
    .where(where)
    .limit(1);
  if (!before) return null;

  await db.update(schema.guildMembers).set({ communicationDisabledUntil: until }).where(where);

  const reason = options.reason?.trim() ?? '';
  await audit({
    guildId,
    actorId,
    action: 'member_timeout',
    targetId: userId,
    changes: {
      until: { before: before.until?.toISOString() ?? null, after: until?.toISOString() ?? null },
      ...(reason === '' ? {} : { reason: { before: null, after: reason } }),
      ...(options.rule === undefined ? {} : { rule: { before: null, after: options.rule } }),
    },
  });

  await invalidatePermissions(guildId, userId);
  const member = await memberOf(guildId, userId);
  if (member) await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_UPDATE, member);

  // A timed-out user can't join or talk in voice: if they were there, they're taken out
  // (docs/05). Server-muting them would leave them listening, and Discord takes them out too.
  if (until !== null && until.getTime() > Date.now()) {
    await removeFromVoice(guildId.toString(), userId.toString());
  }

  return member;
}
