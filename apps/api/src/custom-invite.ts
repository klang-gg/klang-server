/**
 * Tier 2's custom invite link (docs/06): `app.klang.gg/invite/dbd-es`.
 *
 * It isn't an `invites` row, but two server columns (`guilds.custom_invite_code` and
 * `custom_invite_uses`, docs/02). An invite leads to a channel and cascades with it, and
 * this link belongs to the server: if the channel it enters through were deleted it would
 * be lost without anyone removing it. That's why it's resolved when used and presented as
 * just another invite (`resolveInvite` in servers.ts): the invite page, the preview,
 * joining and sending it by DM don't tell them apart.
 *
 * **When the tier drops** it stays stored and stops working: whoever opens it sees an
 * unknown invite, just like an expired one. Nobody else can take it while it's still
 * stored, and it comes back by itself if the server gets Tier 2 back. Removing it is
 * always possible.
 */
import { and, eq, ne, schema, sql } from '@klang/db';
import {
  ErrorCode,
  getEntitlements,
  invalidCustomInviteReason,
  normalizeCustomInvite,
  canBeCustomInvite,
  type CustomInvite,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { entitlementsInGuild } from './limits.js';
import { findUniqueViolation } from './users.js';

/** A server's link, even if it doesn't work right now (without Tier 2). */
export async function customInviteOf(guildId: bigint): Promise<CustomInvite> {
  const [guild] = await db
    .select({ code: schema.guilds.customInviteCode, uses: schema.guilds.customInviteUses })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return { code: guild.code, uses: guild.uses };
}

/**
 * Setting or changing it. What arrives already has the shape validated by the schema
 * (lowercase, 3-32, single hyphens); here, what the schema doesn't know: the tier, the
 * reserved words and whether someone else has it. Returns what there was before, for the
 * audit log.
 */
export async function setCustomInvite(
  guildId: bigint,
  code: string,
): Promise<{ previous: string | null; current: CustomInvite }> {
  if (!(await entitlementsInGuild(guildId, null)).customInvite) {
    throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
      customInvite: 'Custom invite links are for servers with Tier 2.',
    });
  }

  const reason = invalidCustomInviteReason(code);
  if (reason === 'reserved' || reason === 'looksGenerated') {
    throw new ApiError(ErrorCode.CUSTOM_INVITE_RESERVED, 400, {
      // In Spanish until 0.0.22: the 0.0.20 web only tells `comoGenerado` apart (docs/17).
      reason: reason === 'reserved' ? 'reservado' : 'comoGenerado',
    });
  }
  if (reason !== null) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { code: reason });
  }

  const before = await customInviteOf(guildId);
  // The same one it already has: nothing to change, not even the uses.
  if (before.code === code) return { previous: before.code, current: before };

  // Another server has it, also one that keeps it without the tier. And just in case, a
  // regular invite with that code (an old one with another alphabet, or a hand-made one):
  // both live at the same URL and the invite would shadow the link. By the primary key:
  // generated codes are lowercase, like the link.
  const [otherGuild] = await db
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.customInviteCode, code), ne(schema.guilds.id, guildId)))
    .limit(1);
  const [invite] = otherGuild
    ? []
    : await db
        .select({ code: schema.invites.code })
        .from(schema.invites)
        .where(eq(schema.invites.code, code))
        .limit(1);
  if (otherGuild ?? invite) throw new ApiError(ErrorCode.CUSTOM_INVITE_TAKEN, 409);

  try {
    // Changing it starts counting from zero: the uses are this link's.
    await db
      .update(schema.guilds)
      .set({ customInviteCode: code, customInviteUses: 0 })
      .where(eq(schema.guilds.id, guildId));
  } catch (error) {
    // Two servers at once with the same one: the unique index decides who gets there first.
    if (findUniqueViolation(error)) throw new ApiError(ErrorCode.CUSTOM_INVITE_TAKEN, 409);
    throw error;
  }

  return { previous: before.code, current: { code, uses: 0 } };
}

/** Removing it. Always possible, also without the tier: it's what one already had. */
export async function removeCustomInvite(guildId: bigint): Promise<string | null> {
  const before = await customInviteOf(guildId);
  if (before.code !== null) {
    await db
      .update(schema.guilds)
      .set({ customInviteCode: null, customInviteUses: 0 })
      .where(eq(schema.guilds.id, guildId));
  }
  return before.code;
}

/** What's needed from a server to use its link as an invite. */
export interface CustomInviteGuild {
  readonly id: bigint;
  readonly code: string;
  readonly uses: number;
  readonly systemChannelId: bigint | null;
}

/**
 * A custom invite's server, if it is one and works right now (with Tier 2 in force).
 * Case-insensitive: `/invite/DBD-ES` is `dbd-es`. What can't be a link (the shape of a
 * generated code, a reserved word) isn't even looked up.
 */
export async function customInviteGuild(code: string): Promise<CustomInviteGuild | null> {
  if (!canBeCustomInvite(code)) return null;
  const [guild] = await db
    .select({
      id: schema.guilds.id,
      code: schema.guilds.customInviteCode,
      uses: schema.guilds.customInviteUses,
      systemChannelId: schema.guilds.systemChannelId,
      tier: schema.guilds.tier,
      tierExpiresAt: schema.guilds.tierExpiresAt,
    })
    .from(schema.guilds)
    .where(eq(schema.guilds.customInviteCode, normalizeCustomInvite(code)))
    .limit(1);
  if (guild?.code == null || !getEntitlements(guild).customInvite) return null;
  return {
    id: guild.id,
    code: guild.code,
    uses: guild.uses,
    systemChannelId: guild.systemChannelId,
  };
}

/** One more use, in the same transaction that adds whoever joins. */
export function incrementCustomInviteUses(tx: Pick<typeof db, 'update'>, guildId: bigint) {
  return tx
    .update(schema.guilds)
    .set({ customInviteUses: sql`${schema.guilds.customInviteUses} + 1` })
    .where(eq(schema.guilds.id, guildId));
}
