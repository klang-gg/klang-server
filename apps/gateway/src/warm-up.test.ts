import {
  createDatabase,
  eq,
  schema,
  warmConnections,
  type Database,
  type DatabaseConnection,
} from '@klang/db';
import { NO_STOPWATCH, guildIdsOf } from '@klang/gateway-core';
import { afterAll, describe, expect, it } from 'vitest';

import { accountDenial } from './account-check.js';
import { friendsOf, guildPathsOf } from './announce.js';
import { preferencesOf } from './preferences.js';
import { buildReady } from './ready.js';
import { handshakeStatements } from './warm-up.js';

/**
 * The pool warm before the first socket (Klang 0.0.30, docs/01, "Medir el READY"):
 * `warmConnections` prepares on **every** connection, and the gateway's set (`handshakeStatements`)
 * covers what a real IDENTIFY and RESUME send, so afterwards no statement is prepared again
 * (each one would be an extra round trip in someone's READY). Against the development Postgres,
 * directly (each pool connection is a backend: `pg_prepared_statements` is per connection).
 *
 * Needs the infrastructure and the API running (for the account it reads).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const DATABASE_URL = process.env['DATABASE_URL'] ?? '';

const pools: DatabaseConnection[] = [];
const cleanup: (() => Promise<unknown>)[] = [];

function pool(max: number): DatabaseConnection {
  const connection = createDatabase(DATABASE_URL, { max, prepare: true, maxLifetime: null });
  pools.push(connection);
  return connection;
}

/** The statements prepared on each connection of the pool (all of them, reserved at once). */
async function preparedByConnection(connection: DatabaseConnection): Promise<string[][]> {
  const count = connection.sql.options.max;
  const reserved = await Promise.all(Array.from({ length: count }, () => connection.sql.reserve()));
  try {
    return await Promise.all(
      reserved.map(async (client) => {
        // Without parameters: postgres.js sends it unprepared (simple protocol), so it doesn't
        // count itself.
        const rows = await client.unsafe<{ statement: string }[]>(
          'select statement from pg_prepared_statements order by statement',
        );
        return rows.map((row) => row.statement);
      }),
    );
  } finally {
    for (const client of reserved) client.release();
  }
}

async function call(
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${String(response.status)} ${text}`);
  return (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
}

/** A registered account, with its cookie, id, username and Better Auth session id. */
async function registered(): Promise<{ cookie: string; id: string; username: string }> {
  const response = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await call(cookie, 'POST', '/api/v1/users/@me/claim', {
    username: `w${suffix}`,
    displayName: 'Warm',
    email: `w${suffix}@ejemplo.com`,
    password: 'una-contraseña-larga',
  });
  const me = await call(cookie, 'GET', '/api/v1/users/@me');
  return { cookie, id: String(me['id']), username: String(me['username']) };
}

afterAll(async () => {
  for (const step of cleanup) await step();
  for (const connection of pools) await connection.sql.end({ timeout: 5 });
});

describe('warming the pool', () => {
  it('runs the work on every connection, so each one has the statement prepared', async () => {
    const connection = pool(3);
    let runs = 0;
    await warmConnections(connection, async (db: Database) => {
      runs++;
      await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.id, 0n))
        .limit(1);
    });
    expect(runs).toBe(3);
    const prepared = await preparedByConnection(connection);
    expect(prepared).toHaveLength(3);
    for (const statements of prepared) {
      expect(
        statements.filter((text) => text.includes('from "users" where "users"."id" = $1')),
      ).toHaveLength(1);
    }
  });

  it('after the warm-up, a real IDENTIFY and RESUME prepare nothing new', async () => {
    // A single connection: everything goes through the one being looked at.
    const connection = pool(1);
    await warmConnections(connection, handshakeStatements);
    const [warm = []] = await preparedByConnection(connection);
    expect(warm.length).toBeGreaterThan(20);

    // An account with a bit of everything the READY brings: a server it owns, two friends, a
    // DM and a group.
    const ana = await registered();
    const luis = await registered();
    const eva = await registered();
    const guild = await call(ana.cookie, 'POST', '/api/v1/guilds', { name: 'Warm' });
    const guildId = BigInt(String(guild['id']));
    for (const friend of [luis, eva]) {
      await call(ana.cookie, 'POST', '/api/v1/users/@me/relationships', {
        username: friend.username,
      });
      await call(friend.cookie, 'PUT', `/api/v1/users/@me/relationships/${ana.id}`, {
        type: 'friend',
      });
    }
    await call(ana.cookie, 'POST', '/api/v1/users/@me/channels', { recipientIds: [luis.id] });
    await call(ana.cookie, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id, eva.id],
      name: 'Warm group',
    });
    cleanup.push(() => connection.db.delete(schema.guilds).where(eq(schema.guilds.id, guildId)));

    const userId = BigInt(ana.id);
    const [session] = await connection.db
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, userId))
      .limit(1);
    const { db } = connection;
    const ready = await buildReady(userId, 'warm-test', NO_STOPWATCH, db);
    expect(ready?.guilds.map((server) => server.id)).toContain(guildId.toString());
    expect(ready?.privateChannels).toHaveLength(2);
    expect(ready?.relationships).toHaveLength(2);
    await Promise.all([
      accountDenial(userId, session?.id.toString() ?? null, new Date(), db),
      guildIdsOf(db, userId),
      preferencesOf(userId, db),
      guildPathsOf(userId, db),
      friendsOf(userId, db),
    ]);

    // The session lookup above is the test's own: it isn't part of a handshake.
    const [after = []] = await preparedByConnection(connection);
    const added = after.filter(
      (text) => !warm.includes(text) && !text.includes('from "sessions" where'),
    );
    expect(added).toEqual([]);
  });
});
