/**
 * Welcome messages (docs/02, welcome messages): when someone joins a server that
 * has them on, a `member_join` system message in its welcome channel, with a random
 * phrase (`WELCOME_PHRASE_COUNT`, which everyone reads in their own language). Whoever
 * joins "writes" it, just like whoever pins writes a pin notice: that way their name leads
 * to their profile and, if they delete their account, it stays as "Deleted user".
 *
 * It runs after joining and never makes it fail: if it can't be written, it stays in the
 * log and the user is already in.
 */
import { randomInt } from 'node:crypto';

import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { WELCOME_PHRASE_COUNT, generate } from '@klang/shared';

import { db } from './db.js';
import { publishToGuild } from './gateway.js';
import { logger } from './logger.js';
import { hydrate } from './messages.js';

export async function sendWelcome(guildId: bigint, userId: bigint): Promise<void> {
  try {
    const [guild] = await db
      .select({
        type: schema.guilds.type,
        systemChannelId: schema.guilds.systemChannelId,
        welcomeMessages: schema.guilds.welcomeMessages,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1);
    if (guild?.type !== 'server' || !guild.welcomeMessages || guild.systemChannelId === null) {
      return;
    }
    // The welcome channel may have been deleted (there's no foreign key cleaning it up).
    const [channel] = await db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(
        and(
          eq(schema.channels.id, guild.systemChannelId),
          eq(schema.channels.guildId, guildId),
          eq(schema.channels.type, 'text'),
        ),
      )
      .limit(1);
    if (!channel) return;

    const [row] = await db
      .insert(schema.messages)
      .values({
        id: generate(),
        channelId: channel.id,
        guildId,
        authorId: userId,
        type: 'member_join',
        content: '',
        welcomeVariant: randomInt(WELCOME_PHRASE_COUNT),
      })
      .returning();
    if (!row) return;
    const [message] = await hydrate([row], userId);
    // Like any message: the gateway hands it out to whoever can read the channel.
    if (message) await publishToGuild(guildId, GatewayEvent.MESSAGE_CREATE, message);
  } catch (error) {
    logger.warn(
      { err: error, guildId: guildId.toString(), userId: userId.toString() },
      'welcome: could not write the message',
    );
  }
}
