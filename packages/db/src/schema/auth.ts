/**
 * Better Auth tables.
 *
 * `docs/02-modelo-de-datos.md` says they aren't redesigned: here are their fields as they are,
 * only with two adjustments the document itself imposes. Names go plural and in snake_case,
 * and ids are snowflakes like the rest of the domain, instead of the random
 * strings Better Auth generates by default.
 *
 * The password lives in `accounts.password` (provider `credential`), which is where Better
 * Auth puts it. There's no `users.password_hash`.
 */
import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { users } from './users.js';

export const sessions = pgTable(
  'sessions',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    ipAddress: text(),
    userAgent: text(),
    /**
     * The device mark (docs/02, sessions; migration 0054): random, from the web, so that a
     * sanction isn't dodged with another account (`signup_blocks`). Better Auth additional
     * field (`deviceId`): it comes from the header, never from the body.
     */
    deviceId: text(),
    /**
     * When this session passed the two-factor code (docs/09, 2FA; migration 0065): it was
     * born from `/two-factor/verify-*`, signing in with the code or turning 2FA on. `null`
     * for every other one (a session without 2FA, one opened before turning it on, one from
     * a trusted device). The admin panel only lets in a session that has it. Better Auth
     * additional field (`twoFactorVerifiedAt`, `input: false`): only the server sets it.
     */
    twoFactorVerifiedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('sessions_token_key').on(table.token),
    index('sessions_user_id_idx').on(table.userId),
    // How many other accounts share a live session's IP or device (docs/02, migration 0066).
    index('sessions_ip_address_idx')
      .on(table.ipAddress)
      .where(sql`${table.ipAddress} IS NOT NULL`),
    index('sessions_device_id_idx')
      .on(table.deviceId)
      .where(sql`${table.deviceId} IS NOT NULL`),
  ],
);

export const accounts = pgTable(
  'accounts',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text().notNull(),
    providerId: text().notNull(),
    /** The password hash when `provider_id` is `credential`. */
    password: text(),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: timestamp({ withTimezone: true }),
    refreshTokenExpiresAt: timestamp({ withTimezone: true }),
    scope: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('accounts_user_id_idx').on(table.userId)],
);

export const verifications = pgTable(
  'verifications',
  {
    id: snowflake().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('verifications_identifier_idx').on(table.identifier)],
);
