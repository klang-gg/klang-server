/**
 * Incoming webhooks (Klang 0.0.23, migration 0068; docs/02, incoming webhooks).
 *
 * A webhook belongs to one text channel of a server and publishes there without an account:
 * its URL carries its id and a secret token, and the token is the only authorization. What
 * it publishes is a normal message of that channel (`messages.webhook_id`).
 */
import { boolean, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { bytea, snowflake } from './columns.js';
import { channels, guilds } from './guilds.js';
import { users } from './users.js';

export const webhooks = pgTable(
  'webhooks',
  {
    /** Snowflake; it goes in the URL. */
    id: snowflake().primaryKey(),
    /** Denormalised: the cap per server and the Settings list without a join. */
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** Where it publishes. Deleting the channel deletes its webhooks, as in Discord. */
    channelId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    /**
     * Who created it. If their account is deleted (or they leave the server) the webhook keeps
     * working, as in Discord.
     */
    creatorId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    /** 1 to 80 characters, never "klang" (`webhookNameProblem`, @klang/shared). */
    name: text().notNull(),
    /** Its avatar in storage (`webhooks/<id>/<snowflake>.<ext>`); NULL: the default one. */
    avatarKey: text(),
    /**
     * The token, encrypted (AES-256-GCM with `WEBHOOK_TOKEN_KEY`: version byte, nonce,
     * ciphertext and tag). Not a hash: whoever manages it can copy the URL again.
     */
    tokenEncrypted: bytea().notNull(),
    /** Whether its `@everyone` notifies. Off at birth; only `MENTION_EVERYONE` turns it on. */
    canMentionEveryone: boolean().notNull().default(false),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // A channel's list and its cap of 15.
    index('webhooks_channel_id_idx').on(table.channelId),
    // The Settings list and the server's cap of 50.
    index('webhooks_guild_id_idx').on(table.guildId),
  ],
);
