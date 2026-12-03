import { customType } from 'drizzle-orm/pg-core';

/**
 * `citext`: case-insensitive text, which is what `docs/02-modelo-de-datos.md` asks for
 * `username` and `email`. Drizzle doesn't ship it; the extension is enabled in the migration
 * that creates these tables.
 */
export const citext = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'citext';
  },
});

/**
 * Snowflake: 64-bit `bigint` in Postgres, JavaScript `bigint` in TypeScript. It's serialised
 * to a string at the API edge, never before.
 */
export const snowflake = customType<{ data: bigint; driverData: string }>({
  dataType() {
    return 'bigint';
  },
  fromDriver(value): bigint {
    // postgres.js returns int8 as bigint (see `types` in client.ts), but if someone changes
    // that option a string would arrive. BigInt() accepts both.
    return BigInt(value);
  },
  toDriver(value): string {
    // Our code hands over a bigint; Better Auth hands over the same id as a string, because
    // its adapter treats all ids as text. String() works for both cases and Postgres parses
    // the literal into a bigint.
    return String(value);
  },
});

/** `bytea`: postgres.js reads and writes it as a `Buffer` (webhook tokens, bot token hashes). */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});
