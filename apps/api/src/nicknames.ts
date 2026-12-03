/**
 * Per-server nicknames (docs/02, nicknames): yours with `CHANGE_NICKNAME` and other
 * people's with `MANAGE_NICKNAMES` above them in the hierarchy (docs/04;
 * `canChangeNickname`).
 *
 * The path, in order: who can; the AutoMod word rules; Postgres; the audit
 * log (`member_update` with `changes.nick`); and the `GUILD_MEMBER_UPDATE` to the whole
 * server, with the member record already read, so the gateway hands it out without asking
 * Postgres. The same value again doesn't write, nor notify, nor go to the audit log.
 */
import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, canChangeNickname, type GuildMember } from '@klang/shared';
import type { FastifyBaseLogger } from 'fastify';

import { checkNicknameWithAutomod } from './automod/check.js';
import { db } from './db.js';
import { ApiError, UnknownMemberError } from './errors.js';
import { publishToGuild } from './gateway.js';
import { requireGuildMembership, missingPermissionError } from './permissions.js';
import { audit, memberOf } from './servers.js';

export async function changeNickname(options: {
  readonly guildId: bigint;
  readonly actorId: bigint;
  readonly targetId: bigint;
  /** Already validated (`updateNicknameSchema`): one line of 1 to 32, or `null` to remove it. */
  readonly nick: string | null;
  readonly log: FastifyBaseLogger;
}): Promise<GuildMember> {
  const { guildId, actorId, targetId, nick } = options;

  // Only in servers: a DM or a group is a guild too (docs/02), and there are no nicknames
  // there. For whoever isn't inside, the server doesn't exist (404, like the rest).
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (guild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  const actor = await requireGuildMembership(guildId, actorId);
  const target =
    targetId === actorId
      ? actor
      : await requireGuildMembership(guildId, targetId).catch(() => {
          throw new UnknownMemberError(ErrorCode.UNKNOWN_USER);
        });
  const context = {
    type: 'server' as const,
    ownerId: actor.ownerId,
    everyoneRole: actor.everyoneRole,
  };
  if (!canChangeNickname(actor.member, target.member, context))
    throw missingPermissionError(actor.member);

  // The previous one, by the `guild_members` key.
  const [row] = await db
    .select({ nickname: schema.guildMembers.nickname })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, targetId)))
    .limit(1);
  if (!row) throw new UnknownMemberError(ErrorCode.UNKNOWN_USER);
  const before = row.nickname;

  if (before !== nick) {
    // Removing it has nothing to check; setting it, the server's word rules.
    if (nick !== null) {
      await checkNicknameWithAutomod({
        guildId,
        permissions: actor.permissions,
        actorId,
        roleIds: actor.member.roles.map((role) => role.id),
        targetId,
        nickname: nick,
        log: options.log,
      });
    }

    await db
      .update(schema.guildMembers)
      .set({ nickname: nick })
      .where(
        and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, targetId)),
      );
    await audit({
      guildId,
      actorId,
      action: 'member_update',
      targetId,
      changes: { nick: { before: before, after: nick } },
    });
  }

  const member = await memberOf(guildId, targetId);
  if (!member) throw new UnknownMemberError(ErrorCode.UNKNOWN_USER);
  // A nickname doesn't change who sees what: the event goes without dropping the server's
  // access cache, which is every message's path (docs/01, critical path).
  if (before !== nick) {
    await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_UPDATE, member, {
      changesAccess: false,
    });
  }
  return member;
}
