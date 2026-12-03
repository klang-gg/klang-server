import { and, eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  Permission,
  fromAnyId,
  toCompatId,
  type CreatedApplication,
} from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Application commands through `/api/v10` (Klang 0.0.26, U2; docs/12, 6.1 and 12.9), against the
 * real API of the `.env`: global and server commands (list, the upsert, the bulk `PUT`, one
 * command's `GET`, `PATCH` and `DELETE`), Discord's errors (`50035` with its paths, `20012`,
 * `50001`, `10063`, `30032`, `30034`, `20001`, `10066`), the localizations, the translation of
 * `default_member_permissions`, the read-only permissions, and the two notices of a change
 * (`commands:invalidate` and `APPLICATION_COMMANDS_UPDATE`).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

type Json = Record<string, unknown>;
type Command = Json & {
  id: string;
  type: number;
  name: string;
  description: string;
  version: string;
  guild_id?: string;
  default_member_permissions: string | null;
  options?: Json[];
};

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly body: T;
  readonly headers: Headers;
}

const D = DiscordPermission;
const compat = (id: string): string => toCompatId(BigInt(id)).toString();
const internal = (id: string): string => String(fromAnyId(BigInt(id)));

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `c${suffix}`,
      displayName: 'Commands tester',
      email: `c${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User) {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? null : JSON.parse(text)) as T,
      headers: response.headers,
    };
  };
}

/** A request as a bot library sends it. */
async function call<T = Json>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer<T>> {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === '' ? null : JSON.parse(text)) as T,
    headers: response.headers,
  };
}

/** The Discord `errors` paths of a `50035`, as `a.b.c`. */
function errorPaths(body: unknown): string[] {
  const paths: string[] = [];
  const walk = (node: unknown, path: string[]) => {
    if (typeof node !== 'object' || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === '_errors') paths.push(path.join('.'));
      else walk(value, [...path, key]);
    }
  };
  walk((body as { errors?: unknown }).errors, []);
  return paths;
}

const dice = (extra: Json = {}): Json => ({
  name: 'dado',
  description: 'Tira un dado',
  options: [
    {
      type: 4,
      name: 'caras',
      description: 'Cuántas caras',
      required: true,
      min_value: 2,
      max_value: 100,
    },
  ],
  ...extra,
});

/** Everything heard on a few Valkey channels while `work` runs (and a moment after). */
async function listen(channels: string[], work: () => Promise<void>) {
  const subscriber = valkey.duplicate();
  const heard: { channel: string; message: Json }[] = [];
  await subscriber.subscribe(...channels);
  subscriber.on('message', (channel: string, raw: string) => {
    heard.push({ channel, message: JSON.parse(raw) as Json });
  });
  try {
    await work();
    // The publishes go after the answer is decided, before it's sent: a short margin.
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    await subscriber.quit();
  }
  return heard;
}

describe('/api/v10, application commands', () => {
  let ana: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let elsewhere: string;
  let appId: string;
  let appCompat: string;
  let token: string;
  let otherToken: string;
  let otherId: string;

  async function createBot(name: string) {
    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name,
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    const installed = await asAna('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: (D.VIEW_CHANNEL | D.SEND_MESSAGES).toString(),
    });
    expect(installed.status).toBe(201);
    return created.body;
  }

  async function clearLimits(): Promise<void> {
    const keys = [
      ...(await valkey.keys('rl:bot-*')),
      ...(await valkey.keys(`commands-created:${appId}:*`)),
    ];
    if (keys.length > 0) await valkey.del(...keys);
  }

  /** Empties both scopes of the bot (a bulk `PUT` of nothing). */
  async function emptyScopes(): Promise<void> {
    expect((await call(token, 'PUT', `/applications/${appCompat}/commands`, [])).status).toBe(200);
    const guild = await call(
      token,
      'PUT',
      `/applications/${appCompat}/guilds/${compat(server)}/commands`,
      [],
    );
    expect(guild.status).toBe(200);
  }

  beforeAll(async () => {
    ana = await createUser();
    asAna = as(ana);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const guild = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Commands playground' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    elsewhere = (await asAna<{ id: string }>('POST', '/api/v1/guilds', { name: 'No bots here' }))
      .body.id;
    const bot = await createBot('Dado');
    [appId, appCompat, token] = [bot.application.id, bot.application.compatId, bot.token];
    const other = await createBot('Otro');
    [otherId, otherToken] = [other.application.id, other.token];
    await clearLimits();
  }, 60_000);

  beforeEach(async () => {
    await clearLimits();
    await emptyScopes();
  });

  afterAll(async () => {
    await clearLimits();
    await sql.end();
    valkey.disconnect();
  });

  describe('global commands', () => {
    it('create (201), read, list, upsert by name (200, same id, new version), edit and delete', async () => {
      const created = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        dice(),
      );
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        type: 1,
        application_id: appCompat,
        name: 'dado',
        description: 'Tira un dado',
        default_member_permissions: null,
        dm_permission: true,
        nsfw: false,
        integration_types: [0],
        contexts: null,
        options: [{ type: 4, name: 'caras', required: true, min_value: 2, max_value: 100 }],
      });
      expect(created.body).not.toHaveProperty('guild_id');
      // Compatible ids, and the rate limit headers of the writes' bucket.
      expect(created.body.id).toBe(compat(internal(created.body.id)));
      expect(created.headers.get('x-ratelimit-bucket')).toMatch(/^[0-9a-f]{32}$/);
      expect(created.headers.get('x-ratelimit-limit')).toBe('20');

      // The same again: nothing changes, not even the version.
      const again = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        dice(),
      );
      expect(again.status).toBe(200);
      expect(again.body).toEqual(created.body);

      // Same name and type, other content: an update of the same command.
      const upserted = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        dice({ description: 'Lanza un dado' }),
      );
      expect(upserted.status).toBe(200);
      expect(upserted.body.id).toBe(created.body.id);
      expect(upserted.body.version).not.toBe(created.body.version);
      expect(upserted.body.description).toBe('Lanza un dado');

      // Same name, another type: another command.
      const user = await call<Command>(token, 'POST', `/applications/${appCompat}/commands`, {
        type: 2,
        name: 'dado',
      });
      expect(user.status).toBe(201);
      expect(user.body.id).not.toBe(created.body.id);

      const list = await call<Command[]>(token, 'GET', `/applications/${appCompat}/commands`);
      expect(list.status).toBe(200);
      expect(list.body.map((c) => [c.name, c.type])).toEqual([
        ['dado', 1],
        ['dado', 2],
      ]);
      // The internal ids work too, for the application and the command.
      const one = await call<Command>(
        token,
        'GET',
        `/applications/${appId}/commands/${internal(created.body.id)}`,
      );
      expect(one.body).toEqual(upserted.body);

      // PATCH: merged over the stored command (the options stay).
      const patched = await call<Command>(
        token,
        'PATCH',
        `/applications/${appCompat}/commands/${created.body.id}`,
        { description: 'Otra descripción', nsfw: true },
      );
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({
        id: created.body.id,
        description: 'Otra descripción',
        nsfw: true,
        options: [{ name: 'caras', min_value: 2 }],
      });
      expect(patched.body.version).not.toBe(upserted.body.version);

      const deleted = await call(
        token,
        'DELETE',
        `/applications/${appCompat}/commands/${created.body.id}`,
      );
      expect(deleted.status).toBe(204);
      const gone = await call(
        token,
        'GET',
        `/applications/${appCompat}/commands/${created.body.id}`,
      );
      expect(gone.status).toBe(404);
      expect(gone.body).toEqual({ code: 10063, message: 'Unknown application command' });
      const again404 = await call(
        token,
        'DELETE',
        `/applications/${appCompat}/commands/${created.body.id}`,
      );
      expect(again404.body).toMatchObject({ code: 10063 });
    });

    it('a server command isn’t one of the globals (10063), and the other way round', async () => {
      const guildOne = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/guilds/${compat(server)}/commands`,
        dice(),
      );
      expect(guildOne.status).toBe(201);
      expect(guildOne.body.guild_id).toBe(compat(server));
      const asGlobal = await call(
        token,
        'GET',
        `/applications/${appCompat}/commands/${guildOne.body.id}`,
      );
      expect(asGlobal.body).toMatchObject({ code: 10063 });
      const global = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        dice(),
      );
      const asGuild = await call(
        token,
        'PATCH',
        `/applications/${appCompat}/guilds/${compat(server)}/commands/${global.body.id}`,
        { description: 'x' },
      );
      expect(asGuild.body).toMatchObject({ code: 10063 });
    });
  });

  describe('who can register', () => {
    it('another application’s token: 403 20012; @me isn’t an id: 50035', async () => {
      for (const [method, body] of [
        ['GET', undefined],
        ['POST', dice()],
        ['PUT', []],
      ] as const) {
        const refused = await call(otherToken, method, `/applications/${appCompat}/commands`, body);
        expect(refused.status, method).toBe(403);
        expect(refused.body).toEqual({
          code: 20012,
          message: 'You are not authorized to perform this action on this application',
        });
      }
      const guild = await call(
        otherToken,
        'GET',
        `/applications/${appCompat}/guilds/${compat(server)}/commands`,
      );
      expect(guild.body).toMatchObject({ code: 20012 });
      // Its own works.
      const own = await call(otherToken, 'GET', `/applications/${compat(otherId)}/commands`);
      expect(own.status).toBe(200);

      const me = await call(token, 'GET', '/applications/@me/commands');
      expect(me.status).toBe(400);
      expect(me.body).toMatchObject({ code: 50035 });
      expect(errorPaths(me.body)).toEqual(['applicationId']);
      // Without a token: 401.
      const anonymous = await fetch(`${API}/api/v10/applications/${appCompat}/commands`);
      expect(anonymous.status).toBe(401);
    });

    it('a server where the bot isn’t installed (or that doesn’t exist): 403 50001', async () => {
      for (const guildId of [elsewhere, '123456789']) {
        for (const [method, path, body] of [
          ['GET', '', undefined],
          ['POST', '', dice()],
          ['PUT', '', []],
          ['GET', '/permissions', undefined],
        ] as const) {
          const refused = await call(
            token,
            method,
            `/applications/${appCompat}/guilds/${compat(guildId)}/commands${path}`,
            body,
          );
          expect(refused.status, `${method} ${path}`).toBe(403);
          expect(refused.body).toEqual({ code: 50001, message: 'Missing Access' });
        }
      }
    });
  });

  describe('server commands', () => {
    it('the same routes, with guild_id; internal ids work', async () => {
      const created = await call<Command>(
        token,
        'POST',
        `/applications/${appId}/guilds/${server}/commands`,
        dice(),
      );
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ guild_id: compat(server), application_id: appCompat });
      const list = await call<Command[]>(
        token,
        'GET',
        `/applications/${appCompat}/guilds/${compat(server)}/commands`,
      );
      expect(list.body.map((c) => c.id)).toEqual([created.body.id]);
      // The globals are apart.
      const globals = await call<Command[]>(token, 'GET', `/applications/${appCompat}/commands`);
      expect(globals.body).toEqual([]);
      const patched = await call<Command>(
        token,
        'PATCH',
        `/applications/${appCompat}/guilds/${compat(server)}/commands/${created.body.id}`,
        { name: 'dados' },
      );
      expect(patched.body).toMatchObject({ id: created.body.id, name: 'dados' });
      const deleted = await call(
        token,
        'DELETE',
        `/applications/${appCompat}/guilds/${compat(server)}/commands/${created.body.id}`,
      );
      expect(deleted.status).toBe(204);
    });
  });

  describe('the bulk PUT', () => {
    it('replaces the scope: keeps the ids of what stays (by name and type, or by id), deletes the rest', async () => {
      const path = `/applications/${appCompat}/guilds/${compat(server)}/commands`;
      const first = await call<Command[]>(token, 'PUT', path, [
        dice(),
        { name: 'hola', description: 'Saluda' },
        { type: 2, name: 'Perfil' },
        { type: 3, name: 'Citar' },
      ]);
      expect(first.status).toBe(200);
      expect(first.body.map((c) => c.name)).toEqual(['dado', 'hola', 'Perfil', 'Citar']);
      const [diceCommand, hello, profile, quote] = first.body as [
        Command,
        Command,
        Command,
        Command,
      ];

      // Nothing new: nothing changes, not even the versions.
      const same = await call<Command[]>(token, 'PUT', path, [
        dice(),
        { name: 'hola', description: 'Saluda' },
        { type: 2, name: 'Perfil' },
        { type: 3, name: 'Citar' },
      ]);
      expect(same.body).toEqual(first.body);

      const second = await call<Command[]>(token, 'PUT', path, [
        // Renamed, by its id (compatible).
        { id: hello.id, name: 'saludo', description: 'Saluda' },
        // Kept by name and type, with another description.
        dice({ description: 'Tira dos' }),
        // Unchanged.
        { type: 2, name: 'Perfil' },
        // New.
        { name: 'nuevo', description: 'Nuevo' },
      ]);
      expect(second.status).toBe(200);
      const byName = new Map(second.body.map((c) => [c.name, c]));
      expect(second.body.map((c) => c.name)).toEqual(['saludo', 'dado', 'Perfil', 'nuevo']);
      expect(byName.get('saludo')?.id).toBe(hello.id);
      expect(byName.get('dado')?.id).toBe(diceCommand.id);
      expect(byName.get('dado')?.version).not.toBe(diceCommand.version);
      expect(byName.get('Perfil')).toEqual(profile);
      expect(byName.get('nuevo')?.id).not.toBe(quote.id);
      const list = await call<Command[]>(token, 'GET', path);
      expect(list.body.map((c) => c.name).sort()).toEqual(['Perfil', 'dado', 'nuevo', 'saludo']);
      const gone = await call(token, 'GET', `${path}/${quote.id}`);
      expect(gone.body).toMatchObject({ code: 10063 });
    });

    it('two names swapped in one PUT (by id) don’t trip over each other', async () => {
      const path = `/applications/${appCompat}/commands`;
      const first = await call<Command[]>(token, 'PUT', path, [
        { name: 'uno', description: 'Uno' },
        { name: 'dos', description: 'Dos' },
      ]);
      const [uno, dos] = first.body as [Command, Command];
      const swapped = await call<Command[]>(token, 'PUT', path, [
        { id: uno.id, name: 'dos', description: 'Dos' },
        { id: dos.id, name: 'uno', description: 'Uno' },
      ]);
      expect(swapped.status).toBe(200);
      expect(swapped.body.map((c) => [c.id, c.name])).toEqual([
        [uno.id, 'dos'],
        [dos.id, 'uno'],
      ]);
    });

    it('two at once (a bot started twice) go one after the other: no 500, one list', async () => {
      const path = `/applications/${appCompat}/commands`;
      const list = [dice(), { name: 'hola', description: 'Saluda' }];
      const answers = await Promise.all([
        call<Command[]>(token, 'PUT', path, list),
        call<Command[]>(token, 'PUT', path, list),
        call<Command>(token, 'POST', path, { name: 'hola', description: 'Saluda' }),
      ]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, expect.any(Number)]);
      expect([200, 201]).toContain(answers[2].status);
      const stored = await call<Command[]>(token, 'GET', path);
      expect(stored.body.map((c) => c.name)).toEqual(['dado', 'hola']);
    });

    it('the command permissions of a deleted command go with it', async () => {
      const path = `/applications/${appCompat}/guilds/${compat(server)}/commands`;
      const [kept, dropped] = (
        await call<Command[]>(token, 'PUT', path, [
          { name: 'queda', description: 'Queda' },
          { name: 'sale', description: 'Sale' },
        ])
      ).body as [Command, Command];
      await db.insert(schema.applicationCommandPermissions).values(
        [kept, dropped].map((command) => ({
          guildId: BigInt(server),
          commandId: BigInt(internal(command.id)),
          applicationId: BigInt(appId),
          targetId: BigInt(general),
          targetType: 'channel' as const,
          allowed: false,
        })),
      );
      await call(token, 'PUT', path, [{ name: 'queda', description: 'Queda' }]);
      const rows = await db
        .select({ commandId: schema.applicationCommandPermissions.commandId })
        .from(schema.applicationCommandPermissions)
        .where(eq(schema.applicationCommandPermissions.applicationId, BigInt(appId)))
        .limit(10);
      expect(rows.map((row) => row.commandId)).toEqual([BigInt(internal(kept.id))]);
      await db
        .delete(schema.applicationCommandPermissions)
        .where(eq(schema.applicationCommandPermissions.applicationId, BigInt(appId)));
    });
  });

  describe('validation (50035, with Discord’s paths)', () => {
    it('POST, PUT and PATCH', async () => {
      const post = await call(token, 'POST', `/applications/${appCompat}/commands`, {
        name: 'Con Espacios',
        description: '',
      });
      expect(post.status).toBe(400);
      expect(post.body).toMatchObject({ code: 50035 });
      expect(errorPaths(post.body).sort()).toEqual(['description', 'name']);

      const put = await call(token, 'PUT', `/applications/${appCompat}/commands`, [
        dice(),
        dice({ name: 'otro', options: [{ type: 3, name: 'Mal', description: 'x' }] }),
      ]);
      expect(put.status).toBe(400);
      expect(errorPaths(put.body)).toEqual(['1.options.0.name']);
      // Nothing of the PUT was written.
      const list = await call<Command[]>(token, 'GET', `/applications/${appCompat}/commands`);
      expect(list.body).toEqual([]);

      const notAList = await call(token, 'PUT', `/applications/${appCompat}/commands`, dice());
      expect(notAList.body).toMatchObject({ code: 50035 });

      const created = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        dice(),
      );
      const patch = await call(
        token,
        'PATCH',
        `/applications/${appCompat}/commands/${created.body.id}`,
        { options: [{ type: 4, name: 'caras', description: 'x', min_value: 10, max_value: 1 }] },
      );
      expect(errorPaths(patch.body)).toEqual(['options.0.min_value']);
      const other = await call<Command>(token, 'POST', `/applications/${appCompat}/commands`, {
        name: 'otro',
        description: 'Otro',
      });
      const taken = await call(
        token,
        'PATCH',
        `/applications/${appCompat}/commands/${other.body.id}`,
        { name: 'dado' },
      );
      expect(taken.status).toBe(400);
      expect(errorPaths(taken.body)).toEqual(['name']);
    });
  });

  describe('the caps', () => {
    it('100 slash, 15 user and 15 message commands per scope: 30032 past them', async () => {
      const path = `/applications/${appCompat}/commands`;
      const full = [
        ...Array.from({ length: 100 }, (_, i) => ({ name: `c${String(i)}`, description: 'x' })),
        ...Array.from({ length: 15 }, (_, i) => ({ type: 2, name: `User ${String(i)}` })),
        ...Array.from({ length: 15 }, (_, i) => ({ type: 3, name: `Message ${String(i)}` })),
      ];
      const put = await call<Command[]>(token, 'PUT', path, full);
      expect(put.status).toBe(200);
      expect(put.body).toHaveLength(130);
      for (const extra of [
        { name: 'c100', description: 'x' },
        { type: 2, name: 'User 15' },
        { type: 3, name: 'Message 15' },
      ]) {
        const refused = await call(token, 'POST', path, extra);
        expect(refused.status, JSON.stringify(extra)).toBe(400);
        expect(refused.body).toMatchObject({ code: 30032 });
      }
      // An upsert of one that's there still works.
      const upsert = await call(token, 'POST', path, { name: 'c5', description: 'y' });
      expect(upsert.status).toBe(200);
      // A PUT with one more of a type: 50035.
      const over = await call(token, 'PUT', path, [...full, { type: 2, name: 'User 15' }]);
      expect(over.body).toMatchObject({ code: 50035 });
      // The list GET gives all 130.
      const list = await call<Command[]>(token, 'GET', path);
      expect(list.body).toHaveLength(130);
    });

    it('200 creations a day per server: 30034, the upserts don’t count, and a PUT over it writes nothing', async () => {
      const path = `/applications/${appCompat}/guilds/${compat(server)}/commands`;
      const day = new Date().toISOString().slice(0, 10);
      const key = `commands-created:${appId}:${server}:${day}`;
      await valkey.set(key, '198');
      expect((await call(token, 'POST', path, dice())).status).toBe(201);
      expect(await valkey.get(key)).toBe('199');
      // An update isn't a creation.
      expect((await call(token, 'POST', path, dice({ description: 'Otra' }))).status).toBe(200);
      expect(await valkey.get(key)).toBe('199');
      // Two new ones in a PUT: one too many.
      const put = await call(token, 'PUT', path, [
        dice(),
        { name: 'a', description: 'a' },
        { name: 'b', description: 'b' },
      ]);
      expect(put.status).toBe(400);
      expect(put.body).toEqual({
        code: 30034,
        message: 'Max number of daily application command creates has been reached (200)',
      });
      expect(await valkey.get(key)).toBe('199');
      const list = await call<Command[]>(token, 'GET', path);
      expect(list.body.map((c) => c.name)).toEqual(['dado']);
      expect((await call(token, 'POST', path, { name: 'a', description: 'a' })).status).toBe(201);
      const refused = await call(token, 'POST', path, { name: 'b', description: 'b' });
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ code: 30034 });
      // The global commands don't count.
      const global = await call(token, 'POST', `/applications/${appCompat}/commands`, dice());
      expect(global.status).toBe(201);
    });

    it('the writes share a bucket per application: 429 past it', async () => {
      await valkey.del(`rl:bot-commands-write:${appId}`);
      let status = 0;
      for (let i = 0; i < 25 && status !== 429; i += 1) {
        status = (await call(token, 'POST', `/applications/${appCompat}/commands`, dice())).status;
      }
      expect(status).toBe(429);
      // Reads go apart.
      expect((await call(token, 'GET', `/applications/${appCompat}/commands`)).status).toBe(200);
      await clearLimits();
    });
  });

  describe('default_member_permissions (Klang’s bits in the database, Discord’s on the wire)', () => {
    it('round trip: what a bot writes is what it reads; the database keeps Klang’s', async () => {
      const discord = (D.MANAGE_GUILD | D.KICK_MEMBERS).toString();
      const created = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        dice({ default_member_permissions: discord }),
      );
      expect(created.body.default_member_permissions).toBe(discord);
      const [row] = await db
        .select({ bits: schema.applicationCommands.defaultMemberPermissions })
        .from(schema.applicationCommands)
        .where(
          and(
            eq(schema.applicationCommands.applicationId, BigInt(appId)),
            eq(schema.applicationCommands.name, 'dado'),
          ),
        )
        .limit(1);
      expect(row?.bits).toBe(Permission.MANAGE_GUILD | Permission.KICK_MEMBERS);
      const read = await call<Command>(
        token,
        'GET',
        `/applications/${appCompat}/commands/${created.body.id}`,
      );
      expect(read.body.default_member_permissions).toBe(discord);
      // "0": only administrators; a number works too.
      const admins = await call<Command>(
        token,
        'PATCH',
        `/applications/${appCompat}/commands/${created.body.id}`,
        { default_member_permissions: 0 },
      );
      expect(admins.body.default_member_permissions).toBe('0');
      const everyone = await call<Command>(
        token,
        'PATCH',
        `/applications/${appCompat}/commands/${created.body.id}`,
        { default_member_permissions: null },
      );
      expect(everyone.body.default_member_permissions).toBeNull();
    });

    it('dm_permission: false is contexts [0], and a PATCH of it decides again', async () => {
      const created = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        dice({ dm_permission: false }),
      );
      expect(created.body).toMatchObject({ dm_permission: false, contexts: [0] });
      const patched = await call<Command>(
        token,
        'PATCH',
        `/applications/${appCompat}/commands/${created.body.id}`,
        { dm_permission: true },
      );
      expect(patched.body).toMatchObject({ dm_permission: true, contexts: null });
    });
  });

  describe('localizations', () => {
    it('the list without with_localizations leaves the maps out; with it, all of them; X-Discord-Locale gives *_localized', async () => {
      const body = dice({
        name_localizations: { 'en-US': 'dice', 'es-ES': 'dado', ko: '주사위' },
        description_localizations: { 'en-US': 'Roll a die' },
      });
      const created = await call<Command>(
        token,
        'POST',
        `/applications/${appCompat}/commands`,
        body,
      );
      expect(created.body).toMatchObject({
        name_localizations: { 'en-US': 'dice', 'es-ES': 'dado', ko: '주사위' },
        description_localizations: { 'en-US': 'Roll a die' },
      });
      const path = `/applications/${appCompat}/commands`;
      const plain = await call<Command[]>(token, 'GET', path);
      expect(JSON.stringify(plain.body)).not.toContain('localiz');
      const full = await call<Command[]>(token, 'GET', `${path}?with_localizations=true`);
      expect(full.body[0]).toEqual(created.body);
      const korean = await call<Command[]>(token, 'GET', path, undefined, {
        'x-discord-locale': 'ko',
      });
      expect(korean.body[0]).toMatchObject({
        name_localized: '주사위',
        description_localized: 'Tira un dado',
      });
      // One command's GET always has the maps.
      const one = await call<Command>(token, 'GET', `${path}/${created.body.id}`);
      expect(one.body).toEqual(created.body);
      const wrong = await call(token, 'GET', `${path}?with_localizations=maybe`);
      expect(wrong.body).toMatchObject({ code: 50035 });
      const unknown = await call(token, 'POST', path, dice({ name_localizations: { xx: 'x' } }));
      expect(errorPaths(unknown.body)).toEqual(['name_localizations']);
    });
  });

  describe('the command permissions (read only for bots)', () => {
    it('the server’s and one command’s, in Discord’s shape; editing them is 20001', async () => {
      const path = `/applications/${appCompat}/guilds/${compat(server)}/commands`;
      const created = await call<Command>(token, 'POST', path, dice());
      const commandId = BigInt(internal(created.body.id));
      const [everyone] = await db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(and(eq(schema.roles.guildId, BigInt(server)), eq(schema.roles.isEveryone, true)))
        .limit(1);
      const base = {
        guildId: BigInt(server),
        applicationId: BigInt(appId),
      };
      await db.insert(schema.applicationCommandPermissions).values([
        { ...base, commandId, targetId: everyone?.id ?? 0n, targetType: 'role', allowed: false },
        { ...base, commandId, targetId: BigInt(server), targetType: 'channel', allowed: false },
        {
          ...base,
          commandId: BigInt(appId),
          targetId: BigInt(general),
          targetType: 'channel',
          allowed: true,
        },
      ]);
      try {
        const all = await call<Json[]>(token, 'GET', `${path}/permissions`);
        expect(all.body).toEqual([
          {
            id: appCompat,
            application_id: appCompat,
            guild_id: compat(server),
            permissions: [{ id: compat(general), type: 3, permission: true }],
          },
          {
            id: created.body.id,
            application_id: appCompat,
            guild_id: compat(server),
            permissions: expect.arrayContaining([
              { id: compat(server), type: 1, permission: false },
              { id: (BigInt(compat(server)) - 1n).toString(), type: 3, permission: false },
            ]) as unknown,
          },
        ]);
        const one = await call(token, 'GET', `${path}/${created.body.id}/permissions`);
        expect(one.body).toMatchObject({ id: created.body.id });
        // A global command can have them in a server too: none here.
        const global = await call<Command>(
          token,
          'POST',
          `/applications/${appCompat}/commands`,
          dice(),
        );
        const none = await call(token, 'GET', `${path}/${global.body.id}/permissions`);
        expect(none.status).toBe(404);
        expect(none.body).toEqual({
          code: 10066,
          message: 'Unknown application command permissions',
        });
        const unknown = await call(token, 'GET', `${path}/${compat(general)}/permissions`);
        expect(unknown.body).toMatchObject({ code: 10063 });

        for (const target of [`${path}/permissions`, `${path}/${created.body.id}/permissions`]) {
          const edit = await call(token, 'PUT', target, { permissions: [] });
          expect(edit.status).toBe(403);
          expect(edit.body).toEqual({ code: 20001, message: 'Bots cannot use this endpoint' });
        }
      } finally {
        await db
          .delete(schema.applicationCommandPermissions)
          .where(eq(schema.applicationCommandPermissions.applicationId, BigInt(appId)));
      }
    });
  });

  describe('telling the change (commands:invalidate and APPLICATION_COMMANDS_UPDATE)', () => {
    it('a server’s change: { guildId } and the event to that server; nothing for an unchanged one', async () => {
      const path = `/applications/${appCompat}/guilds/${compat(server)}/commands`;
      const heard = await listen(['commands:invalidate', `guild:${server}`], async () => {
        expect((await call(token, 'POST', path, dice())).status).toBe(201);
      });
      expect(heard).toContainEqual({
        channel: 'commands:invalidate',
        message: { guildId: server },
      });
      expect(heard).toContainEqual({
        channel: `guild:${server}`,
        message: { event: 'APPLICATION_COMMANDS_UPDATE', data: { guildId: server } },
      });
      const quiet = await listen(['commands:invalidate', `guild:${server}`], async () => {
        expect((await call(token, 'POST', path, dice())).status).toBe(200);
        expect((await call(token, 'PUT', path, [dice()])).status).toBe(200);
      });
      expect(quiet.filter((m) => JSON.stringify(m.message).includes(server))).toEqual([]);
    });

    it('a global change: { applicationId } and the event to every server where it’s installed', async () => {
      const heard = await listen(
        ['commands:invalidate', `guild:${server}`, `guild:${elsewhere}`],
        async () => {
          expect(
            (await call(token, 'PUT', `/applications/${appCompat}/commands`, [dice()])).status,
          ).toBe(200);
        },
      );
      expect(heard).toContainEqual({
        channel: 'commands:invalidate',
        message: { applicationId: appId },
      });
      expect(heard).toContainEqual({
        channel: `guild:${server}`,
        message: { event: 'APPLICATION_COMMANDS_UPDATE', data: { guildId: server } },
      });
      expect(heard.filter((m) => m.channel === `guild:${elsewhere}`)).toEqual([]);
    });

    it('PATCH and DELETE tell it too', async () => {
      const path = `/applications/${appCompat}/guilds/${compat(server)}/commands`;
      const created = await call<Command>(token, 'POST', path, dice());
      const heard = await listen(['commands:invalidate'], async () => {
        await call(token, 'PATCH', `${path}/${created.body.id}`, { description: 'Otra' });
        await call(token, 'DELETE', `${path}/${created.body.id}`);
      });
      expect(
        heard.filter((m) => JSON.stringify(m.message) === JSON.stringify({ guildId: server })),
      ).toHaveLength(2);
    });
  });

  it('deleting the application deletes its commands and their permissions, and tells it', async () => {
    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Efímero',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    const app = created.body.application;
    await asAna('POST', '/api/v1/oauth2/authorize', {
      clientId: app.compatId,
      guildId: server,
      permissions: D.VIEW_CHANNEL.toString(),
    });
    const command = await call<Command>(
      created.body.token,
      'POST',
      `/applications/${app.compatId}/guilds/${compat(server)}/commands`,
      dice(),
    );
    expect(command.status).toBe(201);
    await call(created.body.token, 'POST', `/applications/${app.compatId}/commands`, dice());
    await db.insert(schema.applicationCommandPermissions).values({
      guildId: BigInt(server),
      commandId: BigInt(app.id),
      applicationId: BigInt(app.id),
      targetId: BigInt(general),
      targetType: 'channel',
      allowed: false,
    });
    const heard = await listen(['commands:invalidate', `guild:${server}`], async () => {
      const deleted = await asAna('DELETE', `/api/v1/applications/${app.id}`, { name: 'Efímero' });
      expect(deleted.status).toBe(204);
    });
    expect(heard).toContainEqual({
      channel: 'commands:invalidate',
      message: { applicationId: app.id },
    });
    expect(heard).toContainEqual({
      channel: `guild:${server}`,
      message: { event: 'APPLICATION_COMMANDS_UPDATE', data: { guildId: server } },
    });
    const commands = await db
      .select({ id: schema.applicationCommands.id })
      .from(schema.applicationCommands)
      .where(eq(schema.applicationCommands.applicationId, BigInt(app.id)))
      .limit(5);
    expect(commands).toEqual([]);
    const permissions = await db
      .select({ id: schema.applicationCommandPermissions.commandId })
      .from(schema.applicationCommandPermissions)
      .where(eq(schema.applicationCommandPermissions.applicationId, BigInt(app.id)))
      .limit(5);
    expect(permissions).toEqual([]);
  });
});
