import { readFileSync } from 'node:fs';

import { eq, inArray, schema } from '@klang/db';
import { OVERTURE_PHASES, generate } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';

/**
 * The values that were still in Spanish up to 0.0.20 (docs/17, the values): since 0.0.23 only the
 * English ones are accepted, everything goes out in English, migration 0063 (the search
 * configuration, the unnamed groups, the check constraints) left the database in English and
 * 0067 dropped the stats' `serie`. Against the real API (`inject`) and Postgres.
 */

let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.62`;

interface Person {
  readonly cookie: string;
  readonly id: bigint;
}

function request(
  person: Person | null,
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  body?: unknown,
  origin: string = env.WEB_ORIGIN,
) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(person ? { cookie: person.cookie } : {}),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function account(role?: 'admin'): Promise<Person> {
  const signUp = await request(null, 'POST', '/api/auth/sign-in/anonymous', {});
  expect(signUp.statusCode).toBe(200);
  const header = signUp.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  const cookie = list.map((value) => value.split(';')[0]).join('; ');
  const me = await request({ cookie, id: 0n }, 'GET', '/api/v1/users/@me');
  const id = BigInt(me.json<{ id: string }>().id);
  if (role) {
    // The role and 2FA, in the database: the real flow is tested by the admin panel e2e.
    await db.insert(schema.staffMembers).values({ userId: id, role });
    await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
    // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
    await db
      .update(schema.sessions)
      .set({ twoFactorVerifiedAt: new Date() })
      .where(eq(schema.sessions.userId, id));
  }
  return { cookie, id };
}

/** A registered account (creating servers takes one, docs/00), the way the app claims it. */
async function registered(): Promise<Person> {
  const person = await account();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const claim = await request(person, 'POST', '/api/v1/users/@me/claim', {
    username: `v${suffix}`,
    displayName: 'Tester',
    email: `v${suffix}@example.com`,
    password: 'a-long-enough-password',
  });
  expect(claim.statusCode).toBeLessThan(300);
  return person;
}

const MIGRATION = new URL(
  '../../../packages/db/drizzle/0063_english_names_contract.sql',
  import.meta.url,
);

/** One statement of migration 0063, as it is in the repository. */
function statementOf(includes: string): string {
  const statement = readFileSync(MIGRATION, 'utf8')
    .split('--> statement-breakpoint')
    .find((st) => st.includes(includes));
  if (statement === undefined) throw new Error(`0063 has no statement with ${includes}`);
  // Without the comments before it.
  return statement
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
    .replace(/;\s*$/, '');
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
});

describe('what a 0.0.21 client sent in Spanish is no longer accepted (0.0.23)', () => {
  it('a server from a template: English only', async () => {
    const ana = await registered();
    const created = await request(ana, 'POST', '/api/v1/guilds', {
      name: 'Plantilla community',
      template: 'community',
      locale: 'en',
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    try {
      const channels = await db
        .select({ name: schema.channels.name })
        .from(schema.channels)
        .where(eq(schema.channels.guildId, BigInt(id)))
        .limit(100);
      expect(channels.length).toBeGreaterThan(1);
      for (const template of ['comunidad', 'cero', 'fiesta']) {
        const refused = await request(ana, 'POST', '/api/v1/guilds', {
          name: `Plantilla ${template}`,
          template,
        });
        expect(refused.statusCode, template).toBe(400);
      }
    } finally {
      await request(ana, 'DELETE', `/api/v1/guilds/${id}`);
    }
  }, 30_000);

  it("the panel's filters: English only", async () => {
    const admin = await account('admin');
    const english = [
      '/api/admin/v1/users?filter=online',
      '/api/admin/v1/users?filter=all',
      '/api/admin/v1/subscriptions?type=server',
      '/api/admin/v1/games?filter=with-cover',
      '/api/admin/v1/games?filter=hidden',
    ];
    for (const url of english) {
      const response = await request(admin, 'GET', url, undefined, env.ADMIN_ORIGIN);
      expect(response.statusCode, url).toBe(200);
    }
    const spanish = [
      '/api/admin/v1/users?filter=conectados',
      '/api/admin/v1/users?filter=sancionados',
      '/api/admin/v1/subscriptions?type=servidor',
      '/api/admin/v1/games?filter=con-portada',
      '/api/admin/v1/games?filter=ocultos',
      '/api/admin/v1/users?filter=nadie',
    ];
    for (const url of spanish) {
      const response = await request(admin, 'GET', url, undefined, env.ADMIN_ORIGIN);
      expect(response.statusCode, url).toBe(400);
    }
  }, 30_000);
});

describe('what goes out is English since 0.0.22 (every 0.0.21 client reads both)', () => {
  it('the Overture phase and why it closed', async () => {
    const response = await request(null, 'GET', '/api/v1/overture');
    expect(response.statusCode).toBe(200);
    const status = response.json<{ phase: string; closedBy: string | null }>();
    expect(OVERTURE_PHASES).toContain(status.phase);
    if (status.closedBy !== null) expect(['sold-out', 'date']).toContain(status.closedBy);
  });

  it("why a server isn't in Discovery", async () => {
    const ana = await registered();
    const created = await request(ana, 'POST', '/api/v1/guilds', { name: 'Sin descubrir' });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    try {
      const settings = await request(ana, 'GET', `/api/v1/guilds/${id}/discovery`);
      expect(settings.statusCode).toBe(200);
      expect(settings.json<{ reason: string | null }>().reason).toBe('off');
    } finally {
      await request(ana, 'DELETE', `/api/v1/guilds/${id}`);
    }
  });
});

describe('migration 0063', () => {
  it('leaves the search configuration and the check constraints in English', async () => {
    const configs = await sql<{ cfgname: string }[]>`
      SELECT cfgname FROM pg_ts_config WHERE cfgname IN ('klang_busqueda', 'klang_search')
    `;
    expect(configs.map((c) => c.cfgname)).toEqual(['klang_search']);
    // The index kept the configuration by its OID: renaming it rebuilt nothing.
    const [index] = await sql<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'messages_search_idx'
    `;
    expect(index?.indexdef).toContain("'klang_search'::regconfig");

    const constraints = await sql<{ conname: string }[]>`
      SELECT conname FROM pg_constraint
      WHERE conrelid IN ('user_settings'::regclass, 'plan_grants'::regclass,
        'stats_daily'::regclass, 'stats_hourly'::regclass) AND contype IN ('c', 'p')
    `;
    const names = constraints.map((c) => c.conname);
    for (const name of [
      'user_settings_single_theme',
      'plan_grants_target',
      'stats_daily_guild_id_series_day_target_id_user_id_pk',
      'stats_hourly_guild_id_series_hour_target_id_pk',
    ]) {
      expect(names, name).toContain(name);
    }
    expect(names).not.toContain('user_settings_un_solo_tema');
    expect(names).not.toContain('plan_grants_destino');
  });

  it("migration 0067 dropped the stats' `serie`: only `series` is left", async () => {
    const columns = await sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_name IN ('stats_daily', 'stats_hourly') AND column_name IN ('serie', 'series')
      ORDER BY table_name
    `;
    expect(columns).toEqual([
      { table_name: 'stats_daily', column_name: 'series' },
      { table_name: 'stats_hourly', column_name: 'series' },
    ]);
  });

  it('an unnamed group written by 0.0.20 (`grupo`) ends up as `group`, and nothing else changes', async () => {
    const ana = await account();
    const [unnamed, named] = [generate(), generate()];
    const [unnamedChannel, namedChannel] = [generate(), generate()];
    await db.insert(schema.guilds).values([
      { id: unnamed, type: 'group', name: null, ownerId: ana.id },
      { id: named, type: 'group', name: 'grupo', ownerId: ana.id },
    ]);
    await db.insert(schema.channels).values([
      { id: unnamedChannel, guildId: unnamed, type: 'text', name: 'grupo' },
      { id: namedChannel, guildId: named, type: 'text', name: 'grupo' },
    ]);
    try {
      // Only on this test's rows: the dev database holds local data that must survive.
      const update = statementOf('UPDATE "channels"');
      const ids = [unnamedChannel, namedChannel].join(', ');
      await sql.unsafe(`${update} AND "channels"."id" IN (${ids})`);
      const rows = await db
        .select({ id: schema.channels.id, name: schema.channels.name })
        .from(schema.channels)
        .where(inArray(schema.channels.id, [unnamedChannel, namedChannel]))
        .limit(2);
      const names = new Map(rows.map((r) => [r.id, r.name]));
      expect(names.get(unnamedChannel)).toBe('group');
      // A group someone gave that name keeps its channel as it was.
      expect(names.get(namedChannel)).toBe('grupo');
    } finally {
      await db
        .delete(schema.channels)
        .where(inArray(schema.channels.id, [unnamedChannel, namedChannel]));
      await db.delete(schema.guilds).where(inArray(schema.guilds.id, [unnamed, named]));
    }
  });
});
