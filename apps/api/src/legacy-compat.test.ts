import { readFileSync } from 'node:fs';

import { eq, inArray, schema } from '@klang/db';
import { ErrorCode, DEVICE_HEADER, generate } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * Without the Spanish aliases of 0.0.20 (docs/07, dropping the Spanish aliases): nothing goes
 * out with the Spanish names, what 0.0.20 sent in Spanish only (the 0.0.21 trap) is no longer
 * translated since 0.0.22, and migrations 0061 and 0063 leave the stored jsonb in English.
 * Against the real API (`inject`), Postgres and Valkey.
 */

let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.61`;

interface Person {
  cookie: string;
  id: bigint;
}

function request(
  person: Person | null,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS',
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(person ? { cookie: person.cookie } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

function cookieOf(response: Awaited<ReturnType<typeof request>>): string {
  const header = response.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  return list.map((value) => value.split(';')[0]).join('; ');
}

async function anonymous(): Promise<Person> {
  const signUp = await request(null, 'POST', '/api/auth/sign-in/anonymous', {});
  expect(signUp.statusCode).toBe(200);
  const cookie = cookieOf(signUp);
  const me = await request({ cookie, id: 0n }, 'GET', '/api/v1/users/@me');
  return { cookie, id: BigInt(me.json<{ id: string }>().id) };
}

/**
 * A data migration of `packages/db/drizzle`, as it is in the repository, but only on this
 * test's rows: its function as a temporary one (`pg_temp`, gone with the session) and only
 * its UPDATE of `table`, limited to `ids`. The dev database holds local data that
 * must survive the tests: running the whole migration again would rewrite everybody's rows.
 */
async function runMigrationOn(file: string, table: string, ids: readonly bigint[]): Promise<void> {
  const text = readFileSync(
    new URL(`../../../packages/db/drizzle/${file}`, import.meta.url),
    'utf8',
  );
  const fn = /CREATE FUNCTION (\w+)\(/.exec(text)?.[1];
  if (fn === undefined) throw new Error(`${file} has no function`);
  const temporary = (statement: string) => statement.replaceAll(`${fn}(`, `pg_temp.${fn}(`);
  const statements = text.split('--> statement-breakpoint');
  const create = statements.find((st) => st.includes('CREATE FUNCTION'));
  const update = statements.find((st) => st.includes(`UPDATE "${table}"`));
  if (create === undefined || update === undefined) {
    throw new Error(`${file} doesn't update ${table}`);
  }
  const onlyThese = `${temporary(update).trim().replace(/;\s*$/, '')} AND "id" IN (${ids.join(', ')})`;
  await sql.begin(async (tx) => {
    await tx.unsafe(temporary(create));
    await tx.unsafe(onlyThese);
    // The connection goes back to the pool: the next one on it would find it.
    await tx.unsafe(`DROP FUNCTION pg_temp.${fn}(jsonb, jsonb)`);
  });
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
});

describe('what travels: the English names only', () => {
  it('a response no longer carries the Spanish names', async () => {
    const response = await request(null, 'GET', '/api/v1/beta');
    expect(response.statusCode).toBe(200);
    // Since 0.0.30 it also says which instance it is (docs/14), in English as well.
    expect(response.json()).toEqual({
      closed: env.BETA_CLOSED,
      instance: expect.objectContaining({ edition: 'cloud', billing: true }) as unknown,
    });
  });

  it("an error's details go in English only, and the Valkey keys up to 0.0.19 no longer count", async () => {
    const ana = await anonymous();
    const until = new Date(Date.now() + 60_000).toISOString();
    const channel = generate().toString();
    // A screen revocation under its 0.0.19 key: nobody writes it any more, nor reads it.
    await valkey.set(`pantalla:retirada:${ana.id.toString()}`, until, 'PX', 60_000);
    try {
      const old = await request(ana, 'POST', `/api/v1/channels/${channel}/voice/stream`, {
        active: true,
      });
      expect(old.json<{ code: number }>().code).not.toBe(ErrorCode.SCREEN_SHARE_SUSPENDED);
    } finally {
      await valkey.del(`pantalla:retirada:${ana.id.toString()}`);
    }
    await valkey.set(`screen:revoked:${ana.id.toString()}`, until, 'PX', 60_000);
    try {
      const revoked = await request(ana, 'POST', `/api/v1/channels/${channel}/voice/stream`, {
        active: true,
      });
      expect(revoked.statusCode).toBe(403);
      const body = revoked.json<{ code: number; details: Record<string, unknown> }>();
      expect(body.code).toBe(ErrorCode.SCREEN_SHARE_SUSPENDED);
      expect(body.details).toEqual({ until });
    } finally {
      await valkey.del(`screen:revoked:${ana.id.toString()}`);
    }
  });

  it('a body with the Spanish names only is no longer translated, but the dual one the 0.0.20 web sends still works', async () => {
    const ana = await anonymous();
    const url = `/api/v1/channels/${generate().toString()}/voice/stream`;
    // `activo` was the 0.0.19 name of `active`.
    const spanish = await request(ana, 'POST', url, { activo: true });
    expect(spanish.statusCode).toBe(400);
    expect(spanish.json<{ code: number }>().code).toBe(ErrorCode.INVALID_BODY);
    const dual = await request(ana, 'POST', url, { active: true, activo: true });
    expect(dual.json<{ code: number }>().code).not.toBe(ErrorCode.INVALID_BODY);
  });

  it('the stream quality report: neither its Spanish value (0.0.21 webs) nor its 0.0.20 Spanish names are accepted', async () => {
    const ana = await anonymous();
    const url = `/api/v1/channels/${generate().toString()}/voice/stream-reports`;
    // Reporting yourself is a 400 with this detail: it only comes once the body is valid.
    const ownReport = { userId: 'You can’t report your own screen share.' };
    const measurement = { width: 1920, height: 1080, fps: 30, bitrate: 4_000_000, seconds: 20 };
    const english = await request(ana, 'POST', url, {
      userId: ana.id.toString(),
      source: 'screen',
      measurement,
    });
    expect(english.statusCode).toBe(400);
    expect(english.json<{ details?: unknown }>().details).toEqual(ownReport);
    // The Spanish value, read until 0.0.22 (docs/17, the values).
    const spanishValue = await request(ana, 'POST', url, {
      userId: ana.id.toString(),
      source: 'pantalla',
      measurement,
    });
    expect(spanishValue.statusCode).toBe(400);
    expect(spanishValue.json<{ code: number }>().code).toBe(ErrorCode.INVALID_BODY);
    const spanish = await request(ana, 'POST', url, {
      userId: ana.id.toString(),
      fuente: 'pantalla',
      medida: { width: 1920, height: 1080, fps: 30, bitrate: 4_000_000, segundos: 20 },
    });
    expect(spanish.statusCode).toBe(400);
    expect(spanish.json<{ code: number }>().code).toBe(ErrorCode.INVALID_BODY);
  });

  it('CORS lets through only the English names of the device and beta headers (0.0.22)', async () => {
    const preflight = await request(null, 'OPTIONS', '/api/v1/users/@me', undefined, {
      'access-control-request-method': 'GET',
      'access-control-request-headers': DEVICE_HEADER,
    });
    const allowed = preflight.headers['access-control-allow-headers'] ?? '';
    expect(allowed).toContain(DEVICE_HEADER);
    expect(allowed).toContain('x-klang-invite');
    expect(allowed).not.toContain('x-klang-dispositivo');
    expect(allowed).not.toContain('x-klang-invitacion');
  });

  it('a theme with the Spanish names only (as 0.0.20 sent it) is no longer accepted', async () => {
    const ana = await anonymous();
    const created = await request(ana, 'POST', '/api/v1/themes', {
      name: 'De la 0.0.20',
      data: { version: 1, base: 'dark', colores: { accent: '#e0457b' } },
    });
    expect(created.statusCode).toBe(400);
  });
});

describe('what is stored: migration 0061', () => {
  const MIGRATION = '0061_english_jsonb_keys_only.sql';

  it('notifications: a row of 0.0.19 (Spanish only) and one of 0.0.20 (both) end up in English only', async () => {
    const ana = await anonymous();
    const [old, dual, current] = [generate(), generate(), generate()];
    await db.insert(schema.notifications).values([
      { id: old, userId: ana.id, type: 'warning', data: { motivo: 'Por spam' } },
      {
        id: dual,
        userId: ana.id,
        type: 'warning',
        data: { reason: 'Por spam', motivo: 'Por spam', estado: 'x', status: 'x' },
      },
      { id: current, userId: ana.id, type: 'warning', data: { reason: 'Ya en inglés' } },
    ]);
    try {
      await runMigrationOn(MIGRATION, 'notifications', [old, dual, current]);
      const list = await request(ana, 'GET', '/api/v1/users/@me/notifications');
      expect(list.statusCode).toBe(200);
      const data = new Map(
        list
          .json<{ id: string; data: Record<string, unknown> }[]>()
          .map((n) => [n.id, n.data] as const),
      );
      expect(data.get(old.toString())).toEqual({ reason: 'Por spam' });
      expect(data.get(dual.toString())).toEqual({ reason: 'Por spam', status: 'x' });
      expect(data.get(current.toString())).toEqual({ reason: 'Ya en inglés' });
    } finally {
      await db.delete(schema.notifications).where(eq(schema.notifications.userId, ana.id));
    }
  });

  it("a server's audit log, at any depth: the Spanish names go and the English ones win", async () => {
    // Any server will do (the seed's): the rows are removed at the end.
    const [guild] = await db.select({ id: schema.guilds.id }).from(schema.guilds).limit(1);
    if (!guild) throw new Error('the database has no server: run pnpm db:seed');
    const [old, dual] = [generate(), generate()];
    const rule = { before: null, after: { id: '1', name: 'Enlaces' } };
    const closed = { before: null, after: { number: 3, reason: 'opener_left' } };
    type Changes = Record<string, { before: unknown; after: unknown }>;
    await db.insert(schema.auditLogs).values([
      {
        id: old,
        guildId: guild.id,
        actorId: null,
        action: 'automod_block',
        changes: {
          regla: { antes: null, despues: { id: '1', name: 'Enlaces' } },
          ticket: { antes: null, despues: { number: 3, motivo: 'opener_left' } },
        } as unknown as Changes,
      },
      {
        id: dual,
        guildId: guild.id,
        actorId: null,
        action: 'automod_block',
        // As 0058 left it, or as 0.0.20 wrote it.
        changes: {
          rule: { ...rule, antes: null, despues: rule.after },
          regla: { ...rule, antes: null, despues: rule.after },
        } as unknown as Changes,
      },
    ]);
    try {
      await runMigrationOn(MIGRATION, 'audit_logs', [old, dual]);
      // Twice: it's idempotent.
      await runMigrationOn(MIGRATION, 'audit_logs', [old, dual]);
      const rows = await db
        .select({ id: schema.auditLogs.id, changes: schema.auditLogs.changes })
        .from(schema.auditLogs)
        .where(inArray(schema.auditLogs.id, [old, dual]))
        .limit(2);
      const changes = new Map(rows.map((r) => [r.id, r.changes]));
      expect(changes.get(old)).toEqual({ rule, ticket: closed });
      expect(changes.get(dual)).toEqual({ rule });
    } finally {
      await db.delete(schema.auditLogs).where(inArray(schema.auditLogs.id, [old, dual]));
    }
  });

  it("a report's copy and a theme stored in Spanish: in English", async () => {
    const ana = await anonymous();
    const [report, theme] = [generate(), generate()];
    await db.insert(schema.reports).values({
      id: report,
      reporterId: ana.id,
      targetType: 'user',
      targetUserId: ana.id,
      reason: 'spam',
      priority: 3,
      snapshot: { usuario: { username: 'u' }, mensajes: [{ id: '1', content: 'hola' }] },
    });
    // As 0.0.20 stored it (migration 0059).
    await db.insert(schema.themes).values({
      id: theme,
      ownerId: ana.id,
      name: 'De la 0.0.20',
      data: {
        version: 1,
        base: 'dark',
        colores: { accent: '#e0457b' },
        degradado: { angulo: 135, colores: ['#0b0b0e', '#1d1030'] },
        fondo: { url: 'https://example.com/temas/1/2.png', visibilidad: 30, desenfoque: 4 },
      },
    });
    try {
      await runMigrationOn(MIGRATION, 'reports', [report]);
      await runMigrationOn(MIGRATION, 'themes', [theme]);
      const [reportRow] = await db
        .select({ snapshot: schema.reports.snapshot })
        .from(schema.reports)
        .where(eq(schema.reports.id, report))
        .limit(1);
      expect(reportRow?.snapshot).toEqual({
        user: { username: 'u' },
        messages: [{ id: '1', content: 'hola' }],
      });
      const [themeRow] = await db
        .select({ data: schema.themes.data })
        .from(schema.themes)
        .where(eq(schema.themes.id, theme))
        .limit(1);
      expect(themeRow?.data).toEqual({
        version: 1,
        base: 'dark',
        colors: { accent: '#e0457b' },
        gradient: { angle: 135, colors: ['#0b0b0e', '#1d1030'] },
        background: { url: 'https://example.com/temas/1/2.png', visibility: 30, blur: 4 },
      });
    } finally {
      await db.delete(schema.reports).where(eq(schema.reports.id, report));
      await db.delete(schema.themes).where(eq(schema.themes.id, theme));
    }
  });
});

describe('what is stored: migration 0063, after a 0.0.20 API wrote during the 0.0.21 deploy', () => {
  const MIGRATION = '0063_english_names_contract.sql';

  it('a theme in Spanish only and a notification in dual form end up in English only', async () => {
    const ana = await anonymous();
    const [theme, english, dual] = [generate(), generate(), generate()];
    const data = {
      version: 1,
      base: 'dark',
      colors: { accent: '#e0457b' },
      gradient: { angle: 135, colors: ['#0b0b0e', '#1d1030'] },
      background: { url: 'https://example.com/temas/1/2.png', visibility: 30, blur: 4 },
    };
    await db.insert(schema.themes).values([
      {
        id: theme,
        ownerId: ana.id,
        name: 'De la 0.0.20',
        data: {
          version: 1,
          base: 'dark',
          colores: { accent: '#e0457b' },
          degradado: { angulo: 135, colores: ['#0b0b0e', '#1d1030'] },
          fondo: { url: 'https://example.com/temas/1/2.png', visibilidad: 30, desenfoque: 4 },
        },
      },
      { id: english, ownerId: ana.id, name: 'De la 0.0.21', data },
    ]);
    await db.insert(schema.notifications).values({
      id: dual,
      userId: ana.id,
      type: 'warning',
      data: { reason: 'Por spam', motivo: 'Por spam', estado: 'x', status: 'x' },
    });
    try {
      await runMigrationOn(MIGRATION, 'themes', [theme, english]);
      await runMigrationOn(MIGRATION, 'notifications', [dual]);
      const rows = await db
        .select({ id: schema.themes.id, data: schema.themes.data })
        .from(schema.themes)
        .where(inArray(schema.themes.id, [theme, english]))
        .limit(2);
      for (const row of rows) expect(row.data).toEqual(data);
      // And the API reads it as it is, without translating (readThemeData is gone).
      const mine = await request(ana, 'GET', '/api/v1/users/@me/themes');
      expect(mine.statusCode).toBe(200);
      expect(JSON.stringify(mine.json())).not.toMatch(/colores|fondo|degradado/);
      const [notification] = await db
        .select({ data: schema.notifications.data })
        .from(schema.notifications)
        .where(eq(schema.notifications.id, dual))
        .limit(1);
      expect(notification?.data).toEqual({ reason: 'Por spam', status: 'x' });
    } finally {
      await db.delete(schema.themes).where(inArray(schema.themes.id, [theme, english]));
      await db.delete(schema.notifications).where(eq(schema.notifications.userId, ana.id));
    }
  });
});
