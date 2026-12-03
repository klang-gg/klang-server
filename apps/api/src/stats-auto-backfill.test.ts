import { and, eq, schema, sql as drizzleSql } from '@klang/db';
import { STAT_SERIES, utcDay, fromTimestamp, addDays, type ServerDashboards } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { backfillLockKey, backfillIfNeeded } from './stats/auto-backfill.js';
import { backfillServer } from './stats/backfill.js';
import { flush } from './stats/flush.js';
import { valkey } from './valkey.js';

/**
 * The automatic backfill of the past (docs/02, backfill): the first time a
 * server's stats are opened, the API counts its last 90 days by itself, only once, in a
 * single instance and without counting twice what the live counter already counts.
 */

const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
}

async function createUser(name: string): Promise<User> {
  const signup = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signup.ok) throw new Error(`Could not create the user (HTTP ${String(signup.status)}).`);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `r${suffix}`,
      displayName: name,
      email: `r${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  return { cookie, id: me.id };
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in estadisticas.test
async function request<T>(user: User, method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

/**
 * A message id for that instant, with the tests' worker and process (31/31). The instant is
 * shifted a few random milliseconds: with fixed ids, two runs on the same day against the
 * same database clashed with the previous run's messages.
 */
let sequence = 0n;
function idAt(instant: number): bigint {
  sequence = (sequence + 1n) % 4096n;
  const offset = Math.floor(Math.random() * 3_000_000);
  return fromTimestamp(instant + offset) | (31n << 17n) | (31n << 12n) | sequence;
}

describe('the automatic stats backfill', () => {
  let owner: User;
  let guild: string;
  let general: string;
  const now = Date.now();
  const today = utcDay(now);
  const yesterday = addDays(today, -1);
  const fourDaysAgo = addDays(today, -4);
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { event: string; data: { refreshed?: boolean } }[] = [];

  /** What there is in `stats_daily` of messages for a day, summed up. */
  async function messagesOn(day: string): Promise<number> {
    const [row] = await db
      .select({ n: drizzleSql<number>`coalesce(sum(${schema.statsDaily.value}), 0)::int` })
      .from(schema.statsDaily)
      .where(
        and(
          eq(schema.statsDaily.guildId, BigInt(guild)),
          eq(schema.statsDaily.series, STAT_SERIES.messages),
          eq(schema.statsDaily.day, day),
        ),
      )
      .limit(1);
    return row?.n ?? 0;
  }

  async function backfilledAt(): Promise<Date | null> {
    const [row] = await db
      .select({ at: schema.statsGuilds.backfilledAt })
      .from(schema.statsGuilds)
      .where(eq(schema.statsGuilds.guildId, BigInt(guild)))
      .limit(1);
    return row?.at ?? null;
  }

  beforeAll(async () => {
    owner = await createUser('Con historia');
    const created = await request<{ id: string; channels: { id: string; type: string }[] }>(
      owner,
      'POST',
      '/api/v1/guilds',
      { name: 'Con historia' },
    );
    guild = created.body.id;
    general = created.body.channels.find((c) => c.type === 'text')?.id ?? '';

    // What came before the stats: three messages yesterday and two four days ago.
    const before = [
      ...[1, 2, 3].map((i) => Date.parse(`${yesterday}T10:00:00Z`) + i * 1000),
      ...[1, 2].map((i) => Date.parse(`${fourDaysAgo}T18:00:00Z`) + i * 1000),
    ];
    await db.insert(schema.messages).values(
      before.map((instant, i) => ({
        id: idAt(instant),
        channelId: BigInt(general),
        guildId: BigInt(guild),
        authorId: BigInt(owner.id),
        content: `de antes ${String(i)}`,
      })),
    );

    await listener.subscribe(`guild:${guild}`);
    listener.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as (typeof events)[number]);
    });
  }, 60_000);

  afterAll(async () => {
    listener.disconnect();
    await valkey.del(backfillLockKey(BigInt(guild)));
    await sql.end();
    valkey.disconnect();
  });

  it('with another instance holding the lock, it does not backfill (and the list says it is in progress)', async () => {
    await valkey.set(backfillLockKey(BigInt(guild)), 'otra', 'PX', 60_000);
    const list = await request<ServerDashboards>(
      owner,
      'GET',
      `/api/v1/guilds/${guild}/stats/dashboards`,
    );
    expect(list.status).toBe(200);
    expect(list.body.backfilling).toBe(true);
    expect(await backfillIfNeeded(BigInt(guild))).toBe('other-instance');
    expect(await backfilledAt()).toBeNull();
    expect(await messagesOn(yesterday)).toBe(0);
    await valkey.del(backfillLockKey(BigInt(guild)));
  });

  it('when opened, it counts the past by itself, once, and notifies to refresh', async () => {
    // Today is handled by the live counter.
    for (const text of ['hoy 1', 'hoy 2']) {
      const r = await request(owner, 'POST', `/api/v1/channels/${general}/messages`, {
        content: text,
      });
      expect(r.status).toBe(201);
    }

    const list = await request<ServerDashboards>(
      owner,
      'GET',
      `/api/v1/guilds/${guild}/stats/dashboards`,
    );
    expect(list.body.backfilling).toBe(true);
    await expect.poll(backfilledAt, { timeout: 15_000, interval: 200 }).not.toBeNull();

    expect(await messagesOn(yesterday)).toBe(3);
    expect(await messagesOn(fourDaysAgo)).toBe(2);
    await expect
      .poll(() => events.filter((e) => e.event === 'STATS_DASHBOARDS_UPDATE' && e.data.refreshed), {
        timeout: 5_000,
      })
      .toHaveLength(1);

    // Done: the list doesn't say so and another opening doesn't launch it again.
    const another = await request<ServerDashboards>(
      owner,
      'GET',
      `/api/v1/guilds/${guild}/stats/dashboards`,
    );
    expect(another.body.backfilling).toBe(false);
    expect(await backfillIfNeeded(BigInt(guild))).toBe('already-done');
  });

  it('does not count today or yesterday twice, even if backfilled again', async () => {
    await expect
      .poll(
        async () => {
          await flush();
          return messagesOn(today);
        },
        { timeout: 10_000, interval: 300 },
      )
      .toBe(2);
    // The backfill doesn't touch today, and with GREATEST launching it again leaves the same.
    await backfillServer(BigInt(guild), 90, now);
    await backfillServer(BigInt(guild), 90, now);
    await flush();
    expect(await messagesOn(today)).toBe(2);
    expect(await messagesOn(yesterday)).toBe(3);
    expect(await messagesOn(fourDaysAgo)).toBe(2);
  });

  it('two openings at the same time on the same instance do a single backfill', async () => {
    await db
      .update(schema.statsGuilds)
      .set({ backfilledAt: null })
      .where(eq(schema.statsGuilds.guildId, BigInt(guild)));
    const before = events.length;
    const [a, b] = await Promise.all([
      backfillIfNeeded(BigInt(guild)),
      backfillIfNeeded(BigInt(guild)),
    ]);
    expect([a, b]).toEqual(['done', 'done']);
    expect(await backfilledAt()).not.toBeNull();
    await expect
      .poll(() => events.slice(before).filter((e) => e.data.refreshed).length, { timeout: 5_000 })
      .toBe(1);
    expect(await messagesOn(yesterday)).toBe(3);
  });
});
