/**
 * Telling people that someone changed what's seen of them.
 *
 * A profile shows up in many places that aren't theirs: their messages in a channel, the
 * member list of each server, other people's friend lists, their DMs and groups. Until now
 * the change only reached them (`USER_UPDATE`), and everyone else —and their own copies in
 * old messages— kept the old name and face until reloading.
 *
 * Now it goes in two parts (docs/03):
 *  - to the user themselves, `USER_UPDATE` with everything of theirs (email and chosen
 *    status);
 *  - to whoever shares something with them, `USER_PROFILE_UPDATE` with **only** what's
 *    visible (`profileOf`): neither the email nor the status, which is presence and has its
 *    own event.
 *
 * The second goes through their guilds' channels (servers, DMs and groups: a DM is also a
 * guild), which is where presence goes, and through the channel of each user they have a
 * friendship or a request with, who sees them in their list even if they share nothing
 * else. Whoever shares several things receives it several times; the client discards it if
 * nothing changes, and changing the profile is rare: an extra query to merge them isn't
 * worth it.
 */
import { and, eq, ne, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { profileOf, type PublicUser } from '@klang/shared';

import { db } from './db.js';
import { guildChannel, publishToUser, userChannel } from './gateway.js';
import { toOwnUser, toPublicUser } from './serializers.js';
import { valkey } from './valkey.js';

type UserRow = typeof schema.users.$inferSelect;

/**
 * Cap on guilds and friendships notified. Generous on purpose: a server beyond this number
 * wouldn't see the change until its next load, nothing breaks. Both are index scans
 * (`guild_members_user_id_idx` and the primary key of `relationships`, which starts with
 * `user_id`).
 */
const GUILD_CAP = 1000;
const FRIENDSHIP_CAP = 1000;

/** Whom someone's profile has to be told to: their guilds and their friendships. */
export async function profileAudience(
  userId: bigint,
): Promise<{ guildIds: bigint[]; userIds: bigint[] }> {
  const [guilds, friendships] = await Promise.all([
    db
      .select({ guildId: schema.guildMembers.guildId })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.userId, userId))
      .limit(GUILD_CAP),
    // Relationships are stored in both directions (relationships.ts): whoever has me as a
    // friend or with a request is exactly whom I have that way. A block is one-way and
    // doesn't count: the blocked user isn't told anything about whoever blocks them.
    db
      .select({ targetId: schema.relationships.targetId })
      .from(schema.relationships)
      .where(and(eq(schema.relationships.userId, userId), ne(schema.relationships.type, 'blocked')))
      .limit(FRIENDSHIP_CAP),
  ]);

  return {
    guildIds: guilds.map((row) => row.guildId),
    userIds: friendships.map((row) => row.targetId),
  };
}

/**
 * Tells the change to whoever sees it. It's called **after** writing to Postgres,
 * with the row already changed, and returns what the user themselves sees
 * (`toMiUsuario`), which is what the route answers.
 */
export async function announceProfile(row: UserRow): Promise<PublicUser> {
  const me = toOwnUser(row);
  await publishToUser(row.id, GatewayEvent.USER_UPDATE, me);

  const { guildIds, userIds: users } = await profileAudience(row.id);
  if (guildIds.length === 0 && users.length === 0) return me;

  // It's serialized once and published in a single trip to Valkey.
  const message = JSON.stringify({
    event: GatewayEvent.USER_PROFILE_UPDATE,
    data: profileOf(toPublicUser(row)),
  });
  const pipeline = valkey.pipeline();
  for (const guildId of guildIds) pipeline.publish(guildChannel(guildId), message);
  for (const user of users) pipeline.publish(userChannel(user), message);
  await pipeline.exec();

  return me;
}
