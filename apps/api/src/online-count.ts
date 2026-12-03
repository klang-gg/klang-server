/**
 * How many people of a server are online, for an invite's preview.
 *
 * Presence lives in Valkey (the gateway writes it, docs/02) and there's no per-server
 * counter: it's counted by looking at its members'. It's a number to get an idea ("12
 * online"), so it's cached for a minute per server and counted over the first `CAP`
 * members: an invite to a huge server pasted in twenty chats can't cost twenty sweeps of
 * its whole list.
 */
import { eq, schema } from '@klang/db';
import { presenceKey } from '@klang/shared';

import { db } from './db.js';
import { valkey } from './valkey.js';

const CAP = 5000;
const CACHE_SECONDS = 60;

function cacheKey(guildId: bigint): string {
  return `invite:online:${guildId.toString()}`;
}

/** When someone new joins: the next preview counts them, without waiting for the minute. */
export async function invalidateOnlineCount(guildId: bigint): Promise<void> {
  await valkey.del(cacheKey(guildId));
}

export async function onlineCountIn(guildId: bigint): Promise<number> {
  const cached = await valkey.get(cacheKey(guildId));
  if (cached !== null) return Number(cached);

  const members = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.guildId, guildId))
    .limit(CAP);

  let online = 0;
  if (members.length > 0) {
    const pipeline = valkey.pipeline();
    for (const { userId } of members) pipeline.hget(presenceKey(userId.toString()), 'status');
    const results = (await pipeline.exec()) ?? [];
    // Invisible counts as offline: it's what everyone sees (gateway/presence.ts).
    online = results.filter(
      ([, state]) => typeof state === 'string' && state !== 'invisible',
    ).length;
  }

  await valkey.set(cacheKey(guildId), String(online), 'EX', CACHE_SECONDS);
  return online;
}
