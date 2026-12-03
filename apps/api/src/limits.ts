/**
 * The plan limits that apply to someone in a given place (docs/06). Always through
 * `getEntitlements`: here we only look up its two inputs, the server's tier and the
 * user's plan.
 */
import { eq, planOf, schema } from '@klang/db';
import { getEntitlements, type Entitlements } from '@klang/shared';

import { db } from './db.js';

async function guildTier(guildId: bigint) {
  const [guild] = await db
    .select({ tier: schema.guilds.tier, tierExpiresAt: schema.guilds.tierExpiresAt })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  return guild ?? null;
}

export async function entitlementsInGuild(
  guildId: bigint,
  userId: bigint | null,
): Promise<Entitlements> {
  const [guild, plan] = await Promise.all([
    guildTier(guildId),
    userId === null ? Promise.resolve('free' as const) : planOf(db, userId),
  ]);
  return getEntitlements(guild, plan);
}

export async function entitlementsInChannel(
  channelId: bigint,
  userId: bigint,
): Promise<Entitlements> {
  const [channel] = await db
    .select({ guildId: schema.channels.guildId })
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId))
    .limit(1);
  if (!channel) return getEntitlements(null, await planOf(db, userId));
  return entitlementsInGuild(channel.guildId, userId);
}
