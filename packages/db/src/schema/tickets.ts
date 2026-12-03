/**
 * Tickets (docs/02, tickets; migration 0049).
 *
 * `ticket_panels` is copied from `role_panels`, for the same reasons: the panel is a
 * `ticket_panel` message in its channel, and its data goes here because it's listed per
 * server in Settings, counted for the plan cap with the server row locked, and every opening
 * reads it by its key without touching `messages`. As in `polls`, `message_id` carries no
 * foreign key to the partitioned table: it's deleted with the message, in the same transaction.
 *
 * `tickets` is what makes a normal text channel a ticket: its number in the server, its type,
 * who opened it, who handles it, its status and the answers given when opening it. Deleting
 * the channel deletes the ticket.
 */
import type { TicketAnswer, TicketType } from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { channels, guilds } from './guilds.js';
import { users } from './users.js';

export const ticketPanels = pgTable(
  'ticket_panels',
  {
    /** The panel's message. */
    messageId: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** Ties the panel to its channel: through another channel's URL, it doesn't exist. */
    channelId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    /**
     * Whoever answers for the panel: whoever published it or last edited it. On every opening
     * it's checked that they're still in the server with `MANAGE_GUILD`; if not, the panel
     * opens no tickets until someone edits it.
     */
    managedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    title: text().notNull(),
    /** Message Markdown; empty if there's none. */
    description: text().notNull().default(''),
    /**
     * 1-5 ticket types `{ id, label, emoji, categoryId, supportRoleIds, questions,
     * maxOpenPerUser }`, in their order. Validated with Zod when saving and reading. No FK to
     * the roles or the category (they're ids inside a jsonb).
     */
    options: jsonb().$type<TicketType[]>().notNull(),
    createdAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // The Settings list (a server's ones, newest first) and its count.
    index('ticket_panels_guild_id_idx').on(table.guildId, table.messageId),
    // The panels someone answers for, by cursor: exporting their data (GDPR).
    index('ticket_panels_managed_by_idx')
      .on(table.managedBy, table.messageId)
      .where(sql`${table.managedBy} IS NOT NULL`),
  ],
);

export const ticketStatus = pgEnum('ticket_status', ['open', 'closed']);

export const tickets = pgTable(
  'tickets',
  {
    /** Snowflake. The ticket's welcome message carries this same id. */
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** The ticket's channel: deleting it deletes the ticket. */
    channelId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    /** The panel it was opened from (no FK: if the panel is deleted, the ticket goes on). */
    panelMessageId: snowflake(),
    /** The ticket type's `id` in the panel. */
    optionId: text().notNull(),
    /** The type's label when opened, copied: it's understandable even if the panel changes. */
    label: text().notNull(),
    /** The ticket's number in the server (1, 2, 3…), from `guilds.ticket_counter`. */
    number: integer().notNull(),
    openedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    /** Which team member handles it. Another team member can claim it over them. */
    claimedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    status: ticketStatus().notNull().default('open'),
    /** `[{ question, answer }]`: the question copied and what was answered (`[]` if none). */
    answers: jsonb()
      .$type<TicketAnswer[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    closedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    closedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // A channel's ticket: every action reads it this way.
    uniqueIndex('tickets_channel_id_key').on(table.channelId),
    // The cap per person and type (the open ones).
    index('tickets_open_per_person_idx')
      .on(table.guildId, table.openedBy, table.optionId)
      .where(sql`${table.status} = 'open'`),
    // The server's cap (the open ones).
    index('tickets_open_idx')
      .on(table.guildId)
      .where(sql`${table.status} = 'open'`),
    // The ones someone opened, by cursor: exporting their data (GDPR).
    index('tickets_opened_by_idx')
      .on(table.openedBy, table.id)
      .where(sql`${table.openedBy} IS NOT NULL`),
  ],
);
