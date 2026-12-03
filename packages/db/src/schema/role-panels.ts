/**
 * Role panels (docs/02, role panels; migration 0043).
 *
 * The panel is a `role_panel` message in its channel, and its data (title, description, mode
 * and buttons) goes here and not in `messages`, for three reasons: it's listed per server in
 * Settings (on the partitioned table that would need a per-server-and-type index on every
 * partition), it's counted for the cap of 25 with the server row locked, and every press reads
 * it by its key without touching `messages`. As in `polls`, `message_id` carries no foreign key
 * to `messages` (an FK against the partitioned table would prevent `DROP PARTITION`): it's
 * deleted with the message, in the same transaction.
 */
import type { RolePanelOption } from '@klang/shared';
import { sql } from 'drizzle-orm';
import { index, jsonb, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { channels, guilds } from './guilds.js';
import { users } from './users.js';

/** "Multiple" (each button on its own) or "single" (picking one removes the panel's others). */
export const rolePanelMode = pgEnum('role_panel_mode', ['multiple', 'single']);

export const rolePanels = pgTable(
  'role_panels',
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
     * Whoever answers for the panel: whoever published it or last edited it. On every press
     * it's checked that they're still in the server with `MANAGE_ROLES` and above the role
     * (docs/04): if they leave (or delete the account, which removes them from all), the panel
     * stops giving roles until someone edits it.
     */
    managedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    title: text().notNull(),
    /** Message Markdown; empty if there's none. */
    description: text().notNull().default(''),
    mode: rolePanelMode().notNull().default('multiple'),
    /**
     * 1-25 buttons `{ roleId, label, emoji }`, in their order. Validated with Zod when saving
     * and reading. No FK to the roles (it's an array): a deleted one stays without effect.
     */
    options: jsonb().$type<RolePanelOption[]>().notNull(),
    createdAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // The Settings list (a server's ones, newest first) and its count.
    index('role_panels_guild_id_idx').on(table.guildId, table.messageId),
    // The panels someone answers for, by cursor: exporting their data (GDPR, docs/02).
    // Partial: those of someone who deleted the account and were set to NULL don't go in.
    index('role_panels_managed_by_idx')
      .on(table.managedBy, table.messageId)
      .where(sql`${table.managedBy} IS NOT NULL`),
  ],
);
