import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import { connectionFromUrl, createDatabase, preparing, warmConnections } from './client.js';
import * as schema from './schema/index.js';

/**
 * A postgres.js client that answers nothing and writes down the options of each query: enough
 * for Drizzle (it sets its parsers on `options` and reads rows with `.values()`).
 */
function recordingClient(calls: unknown[]): Sql {
  const unsafe = (_query: string, _params: unknown[], options: unknown) => {
    calls.push(options);
    return Object.assign(Promise.resolve([]), { values: () => Promise.resolve([]) });
  };
  // A fake with only what Drizzle touches: the cast is the point of it.
  return { options: { parsers: {}, serializers: {} }, unsafe } as unknown as Sql;
}

describe('prepared statements (DATABASE_PREPARE)', () => {
  it('every query Drizzle sends goes prepared, even when Drizzle says not to', async () => {
    const calls: unknown[] = [];
    const db = drizzle(preparing(recordingClient(calls)), { schema, casing: 'snake_case' });
    await db.select().from(schema.users).limit(1);
    await db.select({ id: schema.users.id }).from(schema.users).limit(1);
    // drizzle-orm 0.45 passes `{ prepare: false }` on both: it has to end up true.
    expect(calls).toEqual([{ prepare: true }, { prepare: true }]);
  });

  it('without the wrapper, Drizzle leaves them unprepared (what the wrapper is for)', async () => {
    const calls: unknown[] = [];
    const db = drizzle(recordingClient(calls), { schema, casing: 'snake_case' });
    await db.select().from(schema.users).limit(1);
    expect(calls).toEqual([{ prepare: false }]);
  });
});

describe('the pool (Klang 0.0.30)', () => {
  // postgres.js connects on the first query: none of these opens a connection.
  const url = 'postgres://u:p@localhost:1/none';

  it('keeps its connections with maxLifetime: null, and leaves the default without it', async () => {
    const kept = createDatabase(url, { maxLifetime: null });
    const recycled = createDatabase(url);
    expect(kept.sql.options.max_lifetime).toBeNull();
    // postgres.js's default: between 30 and 60 minutes, drawn per connection.
    expect(typeof recycled.sql.options.max_lifetime).toBe('function');
    await Promise.all([kept.sql.end(), recycled.sql.end()]);
  });

  it('warming without prepared statements does nothing (nothing would stay prepared)', async () => {
    const connection = createDatabase(url, { prepare: false });
    expect(connection.prepared).toBe(false);
    let runs = 0;
    await warmConnections(connection, () => {
      runs++;
      return Promise.resolve();
    });
    expect(runs).toBe(0);
    await connection.sql.end();
  });
});

describe('connection URL', () => {
  it('removes sslrootcert=system and verifies the certificate with verify-full', () => {
    const c = connectionFromUrl(
      'postgresql://ana:se%23creto@db.ejemplo.net:5432/postgres?sslmode=verify-full&sslrootcert=system',
    );
    expect(c.url).toBe('postgresql://ana:se%23creto@db.ejemplo.net:5432/postgres');
    expect(c.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('leaves a URL without sslrootcert as is (development, or sslmode=require)', () => {
    const url = 'postgres://klang:klang@localhost:5432/klang';
    expect(connectionFromUrl(url)).toEqual({ url, ssl: undefined });
    const withMode = 'postgres://u:p@h:5432/d?sslmode=require';
    expect(connectionFromUrl(withMode)).toEqual({ url: withMode, ssl: undefined });
  });

  it('does not connect unverified if sslrootcert points at another CA', () => {
    expect(() =>
      connectionFromUrl('postgres://u:p@h/d?sslmode=verify-full&sslrootcert=/ca.pem'),
    ).toThrow(/sslrootcert/);
  });
});
