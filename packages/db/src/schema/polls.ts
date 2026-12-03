/**
 * Polls (docs/02, polls; migration 0031).
 *
 * A poll hangs from a message (the `ENCUESTA` bit of `messages.flags`), and its data goes
 * here and not in `messages`: votes change all the time and that table is partitioned. As in
 * `reactions`, `message_id` carries no foreign key to `messages` (an FK against the
 * partitioned table would prevent `DROP PARTITION`): they're deleted with the message, in the
 * same transaction.
 */
import type { PollAnswer } from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { channels, guilds } from './guilds.js';
import { users } from './users.js';

export const polls = pgTable(
  'polls',
  {
    /** The poll's message. */
    messageId: snowflake().primaryKey(),
    /** Ties the poll to its channel: through another channel's URL, it doesn't exist. */
    channelId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    /** To publish the closing without reading the message. */
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    question: text().notNull(),
    /** 2-10 answers `{ id, text, emoji }`, with ids 1 to 10 in order. They never change. */
    answers: jsonb().$type<PollAnswer[]>().notNull(),
    allowMultiselect: boolean().notNull().default(false),
    /** When it closes by itself. */
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    /** When it really closed (on expiry or before, by its creator). NULL: open. */
    endedAt: timestamp({ withTimezone: true }),
    /** Goes up with every vote and with the closing: the client keeps the highest one's data. */
    version: integer().notNull().default(0),
  },
  (table) => [
    // The sweep of the ones expiring: only open ones, by when they close.
    index('polls_open_idx')
      .on(table.expiresAt)
      .where(sql`${table.endedAt} IS NULL`),
  ],
);

export const pollVotes = pgTable(
  'poll_votes',
  {
    messageId: snowflake()
      .notNull()
      .references(() => polls.messageId, { onDelete: 'cascade' }),
    /** From 1 to 10: one of that poll's answers. */
    answerId: smallint().notNull(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // One vote per person and answer. In this order it's also the count per answer and "who
    // voted for this answer" by cursor.
    primaryKey({ columns: [table.messageId, table.answerId, table.userId] }),
    // What the viewer voted on a page of messages, and a person's votes to export them or
    // delete them with their account (GDPR).
    index('poll_votes_user_id_idx').on(table.userId, table.messageId),
  ],
);
