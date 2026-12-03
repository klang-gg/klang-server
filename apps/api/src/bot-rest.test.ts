import { and, eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  Permission,
  fromAnyId,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
  type Message,
  type StoredComponent,
  type Thread,
  type Webhook,
} from '@klang/shared';
import {
  BOT_TOKEN_REVOKED_CHANNEL,
  botIdentifyDayKey,
  botTokenCacheKey,
  botTokenEpochKey,
  generateBotToken,
  hashBotToken,
} from '@klang/shared/server-only';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * `/api/v10` (Klang 0.0.25, U6; docs/07, point 3; docs/12, 5 and 12.5) against the real API of
 * the `.env`: the bot's token (missing, malformed, a bad CRC, revoked, suspended), the ids both
 * ways (compatible out, either in, JSON numbers of 19 digits), Discord's shapes and errors,
 * the permissions through the same services as a person's (`50013`, `10003`), `MESSAGE_CONTENT`,
 * the rate limit headers and the `429`s, DMs, leaving a server, and the webhook aliases.
 *
 * The application is created and installed through U5's routes, as a developer would.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'a-long-enough-password';

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

function compat(id: string): string {
  return toCompatId(BigInt(id)).toString();
}
function internal(id: unknown): string {
  return String(fromAnyId(BigInt(String(id))));
}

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
      username: `v${suffix}`,
      displayName: 'Bot API tester',
      email: `v${suffix}@example.com`,
      password: PASSWORD,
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
      headers: response.headers,
      body: (text === '' ? null : JSON.parse(text)) as T,
    };
  };
}

interface CallOptions {
  /** The body as it goes, without `JSON.stringify` (a 19-digit number, broken JSON). */
  readonly raw?: string;
  readonly contentType?: string;
  readonly authorization?: string | null;
  readonly cookie?: string;
  readonly version?: 'v10' | 'v9';
}

/** A request as a bot library sends it: `Authorization: Bot …`, no cookie, no origin. */

async function call<T = Json>(
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<Answer<T>> {
  const authorization =
    options.authorization !== undefined
      ? options.authorization
      : token === null
        ? null
        : `Bot ${token}`;
  const payload = options.raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const response = await fetch(`${API}/api/${options.version ?? 'v10'}${path}`, {
    method,
    headers: {
      ...(authorization === null ? {} : { authorization }),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(payload === undefined
        ? {}
        : { 'content-type': options.contentType ?? 'application/json' }),
    },
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, headers: response.headers, body: parsed as T };
}

function expectKeys(object: unknown, keys: readonly string[]): void {
  expect(object).toBeTypeOf('object');
  for (const key of keys) expect(object, key).toHaveProperty(key);
}

/** The fields discord-api-types marks as required, per object (the libraries read them). */
const USER_KEYS = ['id', 'username', 'discriminator', 'global_name', 'avatar'];
const ROLE_KEYS = [
  'id',
  'name',
  'color',
  'hoist',
  'position',
  'permissions',
  'managed',
  'mentionable',
  'flags',
];
const GUILD_KEYS = [
  'id',
  'name',
  'icon',
  'splash',
  'discovery_splash',
  'owner_id',
  'afk_channel_id',
  'afk_timeout',
  'verification_level',
  'default_message_notifications',
  'explicit_content_filter',
  'roles',
  'emojis',
  'features',
  'mfa_level',
  'application_id',
  'system_channel_id',
  'system_channel_flags',
  'rules_channel_id',
  'vanity_url_code',
  'description',
  'banner',
  'premium_tier',
  'preferred_locale',
  'public_updates_channel_id',
  'nsfw_level',
  'stickers',
  'premium_progress_bar_enabled',
  'hub_type',
  'safety_alerts_channel_id',
  'incidents_data',
];
const MESSAGE_KEYS = [
  'id',
  'channel_id',
  'author',
  'content',
  'timestamp',
  'edited_timestamp',
  'tts',
  'mention_everyone',
  'mentions',
  'mention_roles',
  'attachments',
  'embeds',
  'pinned',
  'type',
];
const CHANNEL_KEYS = [
  'id',
  'type',
  'guild_id',
  'name',
  'position',
  'permission_overwrites',
  'flags',
];

const BOT_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY |
  DiscordPermission.ADD_REACTIONS |
  DiscordPermission.EMBED_LINKS;

describe('/api/v10, the bots’ REST API', () => {
  let ana: User;
  let luis: User;
  let carla: User;
  let asAna: ReturnType<typeof as>;
  let asLuis: ReturnType<typeof as>;
  let asCarla: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let hidden: string;
  let readOnly: string;
  let everyoneRole: string;
  let botId: string;
  let token: string;
  let managedRole: string;

  async function clearLimits(): Promise<void> {
    const keys = [
      ...(await valkey.keys(`rl:*${botId}*`)),
      ...(await valkey.keys('rl:bot-*')),
      ...[ana, luis, carla].flatMap((user) => [
        `rl:global:${user.id}`,
        `rl:message:${general}:${user.id}`,
        `rl:webhook-manage:${user.id}`,
        `rl:thread-create:${user.id}`,
      ]),
    ];
    if (keys.length > 0) await valkey.del(...keys);
  }

  /** Drops the token from every cache, as resetting it does (U5's `announceRevoked`). */
  async function forgetToken(value: string): Promise<void> {
    await valkey.del(botTokenCacheKey(hashBotToken(value)));
    await valkey.publish(BOT_TOKEN_REVOKED_CHANNEL, JSON.stringify({ applicationId: botId }));
    // The API hears it through pubsub.
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  async function setIntents(intents: { guildMembers?: boolean; messageContent?: boolean }) {
    const updated = await asAna('PATCH', `/api/v1/applications/${botId}`, { intents });
    expect(updated.status).toBe(200);
    await forgetToken(token);
  }

  async function personMessage(who: ReturnType<typeof as>, content: string, channel = general) {
    const sent = await who<Message>('POST', `/api/v1/channels/${channel}/messages`, { content });
    expect(sent.status).toBe(201);
    return sent.body;
  }

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = as(ana);
    asLuis = as(luis);
    asCarla = as(carla);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();

    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    }>('POST', '/api/v1/guilds', { name: 'Bot playground' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    everyoneRole = guild.body.roles.find((role) => role.isEveryone)?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    expect((await asCarla('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    hidden = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'hidden',
      })
    ).body.id;
    readOnly = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'announcements',
      })
    ).body.id;
    for (const [channel, deny] of [
      [hidden, Permission.VIEW_CHANNEL],
      [readOnly, Permission.SEND_MESSAGES],
    ] as const) {
      const set = await asAna('PUT', `/api/v1/channels/${channel}/permissions/${everyoneRole}`, {
        targetType: 'role',
        allow: '0',
        deny: String(deny),
      });
      expect(set.status).toBe(204);
    }

    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Pingo',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    botId = created.body.application.id;
    token = created.body.token;
    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: BOT_PERMISSIONS.toString(),
    });
    expect(installed.status).toBe(201);
    managedRole = installed.body.roleId ?? '';
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    await clearLimits();
    await sql.end();
    valkey.disconnect();
  });

  describe('the token', () => {
    it('without one, with a malformed one, Bearer or a session cookie: 401 in Discord’s shape', async () => {
      const unauthorized = { code: 0, message: '401: Unauthorized' };
      for (const authorization of [
        null,
        'Bot',
        'Bot not-a-token',
        `Bearer ${token}`,
        token,
        // The right shape and a wrong CRC: refused before Valkey or Postgres.
        `Bot ${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`,
        // A well formed token nobody has.
        `Bot ${generateBotToken(BigInt(compat(botId)))}`,
      ]) {
        const answer = await call(null, 'GET', '/users/@me', undefined, { authorization });
        expect(answer.status, String(authorization)).toBe(401);
        expect(answer.body).toEqual(unauthorized);
      }
      const withCookie = await call(null, 'GET', '/users/@me', undefined, { cookie: ana.cookie });
      expect(withCookie.status).toBe(401);
    });

    it('and the bot token doesn’t open /api/v1', async () => {
      const response = await fetch(`${API}/api/v1/users/@me`, {
        headers: { authorization: `Bot ${token}` },
      });
      expect(response.status).toBe(401);
    });

    it('a good one works in v10 and v9; the cache keeps the application and last_used_at is written', async () => {
      await valkey.del(botTokenCacheKey(hashBotToken(token)));
      await db
        .update(schema.applicationTokens)
        .set({ lastUsedAt: null })
        .where(eq(schema.applicationTokens.applicationId, BigInt(botId)));
      await forgetToken(token);
      expect((await call(token, 'GET', '/users/@me')).status).toBe(200);
      expect((await call(token, 'GET', '/users/@me', undefined, { version: 'v9' })).status).toBe(
        200,
      );
      const cached = await valkey.get(botTokenCacheKey(hashBotToken(token)));
      expect(JSON.parse(cached ?? '{}')).toMatchObject({ applicationId: botId });
      await expect
        .poll(async () => {
          const [row] = await db
            .select({ lastUsedAt: schema.applicationTokens.lastUsedAt })
            .from(schema.applicationTokens)
            .where(eq(schema.applicationTokens.applicationId, BigInt(botId)))
            .limit(1);
          return row?.lastUsedAt !== null;
        })
        .toBe(true);
    });

    it('resetting it: the old one stops at once, the new one works', async () => {
      expect((await call(token, 'GET', '/users/@me')).status).toBe(200);
      const reset = await asAna<CreatedApplication>(
        'POST',
        `/api/v1/applications/${botId}/bot/reset-token`,
        { password: PASSWORD },
      );
      expect(reset.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await call(token, 'GET', '/users/@me')).status).toBe(401);
      token = reset.body.token;
      expect((await call(token, 'GET', '/users/@me')).status).toBe(200);
    });

    it('a check that read the token just before a reset doesn’t bring it back (docs/09, the 0.0.25 review)', async () => {
      const old = token;
      expect((await call(old, 'GET', '/users/@me')).status).toBe(200);
      // A request that checks the old token in Postgres just before the reset commits read the
      // epoch first…
      const epochBefore = (await valkey.get(botTokenEpochKey(BigInt(botId)))) ?? '0';
      const reset = await asAna<CreatedApplication>(
        'POST',
        `/api/v1/applications/${botId}/bot/reset-token`,
        { password: PASSWORD },
      );
      expect(reset.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 150));
      // …and its cache entry lands after the reset deleted it.
      await valkey.set(
        botTokenCacheKey(hashBotToken(old)),
        JSON.stringify({ applicationId: botId, flags: 0, epoch: epochBefore }),
        'EX',
        300,
      );
      expect((await call(old, 'GET', '/users/@me')).status).toBe(401);
      token = reset.body.token;
      expect((await call(token, 'GET', '/users/@me')).status).toBe(200);
    });

    it('a suspended application, or its owner out of the beta: 401', async () => {
      await db
        .update(schema.applications)
        .set({ suspendedAt: new Date(), suspensionReason: 'spam' })
        .where(eq(schema.applications.id, BigInt(botId)));
      await forgetToken(token);
      expect((await call(token, 'GET', '/users/@me')).status).toBe(401);
      await db
        .update(schema.applications)
        .set({ suspendedAt: null, suspensionReason: null })
        .where(eq(schema.applications.id, BigInt(botId)));

      await db.delete(schema.botDevelopers).where(eq(schema.botDevelopers.userId, BigInt(ana.id)));
      await forgetToken(token);
      expect((await call(token, 'GET', '/users/@me')).status).toBe(401);
      await db.insert(schema.botDevelopers).values({ userId: BigInt(ana.id) });
      await forgetToken(token);
      expect((await call(token, 'GET', '/users/@me')).status).toBe(200);
    });
  });

  describe('errors and limits', () => {
    it('a route that doesn’t exist: Discord’s 404, never a 500', async () => {
      // `/applications/{app}/commands` exists from 0.0.26 (U2, bot-commands.test.ts), and the audit
      // log too (U19, bot-management.test.ts).
      for (const path of [
        '/nope',
        '/guilds/1/scheduled-events',
        '/applications/1/commands/1/nope',
        '/voice/regions',
      ]) {
        const answer = await call(token, 'GET', path);
        expect(answer.status, path).toBe(404);
        expect(answer.body).toEqual({ code: 0, message: '404: Not Found' });
      }
      expect((await call(token, 'POST', '/channels/1/messages/1/crosspost')).status).toBe(404);
    });

    it('JSON answers say application/json exactly, which discord.py needs to parse them', async () => {
      // discord.py (2.7.1) reads a body as JSON only when the header is that string; with
      // Fastify's "; charset=utf-8" it got text and couldn't even sign in.
      for (const answer of [
        await call(token, 'GET', '/users/@me'),
        await call(token, 'GET', '/nope'),
        await call(null, 'GET', '/users/@me'),
        await call(token, 'GET', '/gateway', undefined, { version: 'v9' }),
      ]) {
        expect(answer.headers.get('content-type')).toBe('application/json');
      }
    });

    it('a broken JSON body is 50109; an invalid one, 50035 with Discord’s nested errors', async () => {
      const broken = await call(token, 'POST', `/channels/${general}/messages`, undefined, {
        raw: '{"content":',
      });
      expect(broken.status).toBe(400);
      expect(broken.body).toMatchObject({ code: 50109 });

      const tooLong = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'x'.repeat(4001),
      });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body).toMatchObject({
        code: 50035,
        errors: { content: { _errors: [{ code: 'BASE_TYPE_MAX_LENGTH' }] } },
      });

      const empty = await call(token, 'POST', `/channels/${general}/messages`, { content: '  ' });
      expect(empty.status).toBe(400);
      expect(empty.body).toMatchObject({ code: 50006 });

      const form = await call(token, 'POST', `/channels/${general}/messages`, undefined, {
        raw: 'content=hi',
        contentType: 'application/x-www-form-urlencoded',
      });
      expect(form.status).toBe(400);
      expect(form.body).toMatchObject({ code: 0 });
    });

    it('the route’s bucket in Discord’s headers, and its 429 with retry_after', async () => {
      const first = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'counting',
      });
      expect(first.status).toBe(200);
      expect(first.headers.get('x-ratelimit-limit')).toBe('5');
      expect(first.headers.get('x-ratelimit-remaining')).toBe('4');
      const resetAfter = Number(first.headers.get('x-ratelimit-reset-after'));
      expect(resetAfter).toBeGreaterThan(0);
      expect(resetAfter).toBeLessThanOrEqual(5);
      const reset = Number(first.headers.get('x-ratelimit-reset'));
      expect(Math.abs(reset - (Date.now() / 1000 + resetAfter))).toBeLessThan(10);
      expect(first.headers.get('x-ratelimit-bucket')).toMatch(/^[0-9a-f]{32}$/);
      // No cookie, no CORS.
      expect(first.headers.get('set-cookie')).toBeNull();

      let last = first;
      for (let i = 0; i < 5; i++) {
        last = await call(token, 'POST', `/channels/${general}/messages`, {
          content: `n${String(i)}`,
        });
      }
      expect(last.status).toBe(429);
      expect(last.headers.get('x-ratelimit-scope')).toBe('user');
      expect(last.headers.get('x-ratelimit-remaining')).toBe('0');
      expect(Number(last.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(last.body).toMatchObject({ global: false });
      expect((last.body as { retry_after: number }).retry_after).toBeGreaterThan(0);
      expect((last.body as { retry_after: number }).retry_after).toBeLessThanOrEqual(1);
    });

    it('the global limit: 50 a second per bot, then a global 429', async () => {
      const answers = await Promise.all(
        Array.from({ length: 70 }, () => call(token, 'GET', '/gateway/bot')),
      );
      const limited = answers.filter((answer) => answer.status === 429);
      expect(limited.length).toBeGreaterThan(0);
      // 50, plus what the bucket refills (50 a second) while the 70 are served: `/gateway/bot`
      // reads the day's IDENTIFY count from Valkey, so they take a few milliseconds.
      expect(answers.filter((answer) => answer.status === 200).length).toBeLessThanOrEqual(55);
      const sample = limited[0];
      expect(sample?.body).toMatchObject({ global: true });
      expect(sample?.headers.get('x-ratelimit-global')).toBe('true');
      expect(sample?.headers.get('x-ratelimit-scope')).toBe('global');
    });
  });

  describe('the gateway, the bot and its application', () => {
    it('GET /gateway without a token, /gateway/bot with one shard', async () => {
      const open = await call(null, 'GET', '/gateway');
      expect(open.status).toBe(200);
      expect(open.body).toEqual({ url: expect.stringMatching(/^wss?:\/\//) as unknown });
      const bot = await call(token, 'GET', '/gateway/bot');
      expect(bot.body).toMatchObject({
        shards: 1,
        session_start_limit: { total: 1000, max_concurrency: 1 },
      });
      expect((await call(null, 'GET', '/gateway/bot')).status).toBe(401);
    });

    it('/gateway/bot says the IDENTIFYs the bot gateway counted today, and when the day ends', async () => {
      const key = botIdentifyDayKey(botId);
      await valkey.set(key, '7', 'EX', 60);
      try {
        const bot = await call(token, 'GET', '/gateway/bot');
        const limit = (
          bot.body as { session_start_limit: { remaining: number; reset_after: number } }
        ).session_start_limit;
        expect(limit.remaining).toBe(993);
        expect(limit.reset_after).toBeGreaterThan(0);
        expect(limit.reset_after).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
      } finally {
        await valkey.del(key);
      }
    });

    it('GET /users/@me: the bot, with its compatible id', async () => {
      const me = await call(token, 'GET', '/users/@me');
      expectKeys(me.body, [...USER_KEYS, 'verified', 'mfa_enabled', 'flags']);
      expect(me.body).toMatchObject({
        id: compat(botId),
        bot: true,
        discriminator: '0',
        global_name: 'Pingo',
      });
    });

    it('GET /users/{id}: someone it shares a server with, by either id; anyone else is 10013', async () => {
      for (const id of [luis.id, compat(luis.id)]) {
        const answer = await call(token, 'GET', `/users/${id}`);
        expect(answer.status).toBe(200);
        expectKeys(answer.body, USER_KEYS);
        expect(answer.body).toMatchObject({ id: compat(luis.id) });
        expect(answer.body).not.toHaveProperty('email');
      }
      const stranger = await createUser();
      const unknown = await call(token, 'GET', `/users/${compat(stranger.id)}`);
      expect(unknown.status).toBe(404);
      expect(unknown.body).toMatchObject({ code: 10013 });
    });

    it('GET /applications/@me and /oauth2/applications/@me: its id, its bot and its owner', async () => {
      for (const path of ['/applications/@me', '/oauth2/applications/@me']) {
        const answer = await call(token, 'GET', path);
        expect(answer.status).toBe(200);
        expect(answer.body).toMatchObject({
          id: compat(botId),
          name: 'Pingo',
          bot: { id: compat(botId), bot: true },
          owner: { id: compat(ana.id) },
          bot_public: false,
          approximate_guild_count: 1,
        });
      }
    });
  });

  describe('servers', () => {
    it('GET /users/@me/guilds: its servers with its permissions in Discord’s bits', async () => {
      const answer = await call<Json[]>(token, 'GET', '/users/@me/guilds?with_counts=true');
      expect(answer.status).toBe(200);
      const mine = answer.body.find((guild) => guild['id'] === compat(server));
      expect(mine).toMatchObject({ name: 'Bot playground', owner: false });
      const bits = BigInt(String(mine?.['permissions']));
      expect(bits & DiscordPermission.SEND_MESSAGES).toBe(DiscordPermission.SEND_MESSAGES);
      expect(bits & DiscordPermission.ADMINISTRATOR).toBe(0n);
      expect(mine?.['approximate_member_count']).toBe(4);
      const after = await call<Json[]>(token, 'GET', `/users/@me/guilds?after=${compat(server)}`);
      expect(after.body.some((guild) => guild['id'] === compat(server))).toBe(false);
    });

    it('GET /guilds/{id}: Discord’s guild, @everyone with the guild’s id, its managed role', async () => {
      for (const id of [server, compat(server)]) {
        const answer = await call(token, 'GET', `/guilds/${id}`);
        expect(answer.status).toBe(200);
        expectKeys(answer.body, GUILD_KEYS);
        expect(answer.body).toMatchObject({ id: compat(server), owner_id: compat(ana.id) });
        const roles = answer.body['roles'] as Json[];
        for (const role of roles) expectKeys(role, ROLE_KEYS);
        expect(roles.find((role) => role['id'] === compat(server))).toMatchObject({
          name: '@everyone',
        });
        expect(roles.find((role) => role['id'] === compat(managedRole))).toMatchObject({
          managed: true,
          tags: { bot_id: compat(botId) },
        });
      }
      const other = await asCarla<{ id: string }>('POST', '/api/v1/guilds', { name: 'Not here' });
      const notIn = await call(token, 'GET', `/guilds/${compat(other.body.id)}`);
      expect(notIn.status).toBe(404);
      expect(notIn.body).toMatchObject({ code: 10004 });
    });

    it('GET /guilds/{id}/channels: only what it sees, with numeric types and its active threads', async () => {
      const thread = await asAna<Thread>('POST', `/api/v1/channels/${general}/threads`, {
        name: 'A thread',
      });
      expect(thread.status).toBe(201);
      await personMessage(asAna, 'in the thread', thread.body.id);
      const answer = await call<Json[]>(token, 'GET', `/guilds/${compat(server)}/channels`);
      expect(answer.status).toBe(200);
      const ids = answer.body.map((channel) => channel['id']);
      expect(ids).toContain(compat(general));
      expect(ids).toContain(compat(readOnly));
      expect(ids).not.toContain(compat(hidden));
      const text = answer.body.find((channel) => channel['id'] === compat(general));
      expectKeys(text, CHANNEL_KEYS);
      expect(text).toMatchObject({ type: 0, guild_id: compat(server) });
      expect(answer.body.find((channel) => channel['id'] === compat(thread.body.id))).toMatchObject(
        { type: 11, parent_id: compat(general), thread_metadata: { archived: false } },
      );
      // The read-only channel carries its overwrite, @everyone by the guild's id.
      const announcements = answer.body.find((channel) => channel['id'] === compat(readOnly));
      const overwrite = (announcements?.['permission_overwrites'] as Json[]).find(
        (entry) => entry['id'] === compat(server),
      );
      expect(overwrite).toMatchObject({ type: 0, allow: '0' });
      const denied = BigInt(String(overwrite?.['deny']));
      expect(denied & DiscordPermission.SEND_MESSAGES).toBe(DiscordPermission.SEND_MESSAGES);
    });

    it('GET /guilds/{id}/roles and /members/{user} (10007 for someone not in it)', async () => {
      const roles = await call<Json[]>(token, 'GET', `/guilds/${server}/roles`);
      expect(roles.body.map((role) => role['id'])).toContain(compat(managedRole));
      const member = await call(token, 'GET', `/guilds/${server}/members/${compat(luis.id)}`);
      expect(member.status).toBe(200);
      expectKeys(member.body, ['user', 'roles', 'joined_at', 'deaf', 'mute', 'flags']);
      expect(member.body).toMatchObject({ user: { id: compat(luis.id) } });
      const itself = await call(token, 'GET', `/guilds/${server}/members/${compat(botId)}`);
      expect(itself.body).toMatchObject({ roles: [compat(managedRole)], user: { bot: true } });
      const stranger = await createUser();
      const missing = await call(token, 'GET', `/guilds/${server}/members/${stranger.id}`);
      expect(missing.status).toBe(404);
      expect(missing.body).toMatchObject({ code: 10007 });
    });

    it('GET /guilds/{id}/members: 50001 without GUILD_MEMBERS, the list with it', async () => {
      const without = await call(token, 'GET', `/guilds/${server}/members?limit=10`);
      expect(without.status).toBe(403);
      expect(without.body).toMatchObject({ code: 50001 });
      await setIntents({ guildMembers: true });
      const all = await call<Json[]>(token, 'GET', `/guilds/${server}/members?limit=1000`);
      expect(all.status).toBe(200);
      expect(all.body).toHaveLength(4);
      const page = await call<Json[]>(token, 'GET', `/guilds/${server}/members?limit=2`);
      expect(page.body).toHaveLength(2);
      const last = (page.body[1]?.['user'] as Json)['id'];
      const next = await call<Json[]>(
        token,
        'GET',
        `/guilds/${server}/members?limit=10&after=${String(last)}`,
      );
      expect(next.body).toHaveLength(2);
      await setIntents({ guildMembers: false });
    });
  });

  describe('channels and messages', () => {
    it('GET /channels/{id}: one it sees by either id; a hidden one is 10003', async () => {
      const seen = await call(token, 'GET', `/channels/${general}`);
      expect(seen.status).toBe(200);
      expect(seen.body).toMatchObject({ id: compat(general), type: 0, guild_id: compat(server) });
      const notSeen = await call(token, 'GET', `/channels/${compat(hidden)}`);
      expect(notSeen.status).toBe(404);
      expect(notSeen.body).toMatchObject({ code: 10003, message: expect.any(String) as unknown });
    });

    it('an age-restricted channel says nsfw: true, alone and in the server’s list', async () => {
      const adult = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'text',
          name: 'after-dark',
        })
      ).body.id;
      expect((await asAna('PATCH', `/api/v1/channels/${adult}`, { nsfw: true })).status).toBe(200);
      const one = await call(token, 'GET', `/channels/${compat(adult)}`);
      expect(one.body).toMatchObject({ id: compat(adult), nsfw: true });
      const list = await call<Json[]>(token, 'GET', `/guilds/${compat(server)}/channels`);
      expect(list.body.find((channel) => channel['id'] === compat(adult))).toMatchObject({
        nsfw: true,
      });
      expect(list.body.find((channel) => channel['id'] === compat(general))).toMatchObject({
        nsfw: false,
      });
      expect((await asAna('DELETE', `/api/v1/channels/${adult}`)).status).toBe(204);
    });

    it('POST a message: mentions in and out with the right ids, embeds, and Discord’s message back', async () => {
      const sent = await call(token, 'POST', `/channels/${compat(general)}/messages`, {
        content: `hi <@!${compat(luis.id)}> and <#${compat(general)}>`,
        embeds: [{ title: 'Status', description: `for <@${compat(luis.id)}>`, color: 0x00ff00 }],
        allowed_mentions: { parse: ['users'] },
        nonce: 'abc123',
      });
      expect(sent.status).toBe(200);
      expectKeys(sent.body, MESSAGE_KEYS);
      expect(sent.body).toMatchObject({
        channel_id: compat(general),
        type: 0,
        author: { id: compat(botId), bot: true },
        content: `hi <@${compat(luis.id)}> and <#${compat(general)}>`,
        mentions: [{ id: compat(luis.id) }],
        embeds: [{ type: 'rich', title: 'Status', description: `for <@${compat(luis.id)}>` }],
        nonce: 'abc123',
      });
      // Stored with the internal ids, as the app reads it.
      const id = internal(sent.body['id']);
      const page = await asAna<Message[]>(
        'GET',
        `/api/v1/channels/${general}/messages?around=${id}&limit=1`,
      );
      const stored = page.body.find((message) => message.id === id);
      expect(stored?.content).toBe(`hi <@${luis.id}> and <#${general}>`);
      expect(stored?.mentionUserIds).toEqual([luis.id]);
      expect(stored?.author?.bot).toBe(true);
      expect(stored?.richEmbeds?.[0]).toMatchObject({ description: `for <@${luis.id}>` });
    });

    it('a message’s components (0.0.27) are read back: internal for the app, Discord’s for the bot', async () => {
      const sent = await call(token, 'POST', `/channels/${general}/messages`, { content: 'pick' });
      const id = internal(sent.body['id']);
      // Sending them is U3's; the read path is U2's: the column written as U3 will.
      const components: StoredComponent[] = [
        {
          type: 1,
          id: 1,
          components: [{ type: 2, id: 2, style: 1, label: 'Red', customId: 'role:red' }],
        },
        {
          type: 1,
          id: 4,
          components: [
            { type: 5, id: 5, customId: 'who', defaultValues: [{ id: luis.id, type: 'user' }] },
          ],
        },
      ];
      await db
        .update(schema.messages)
        .set({ components })
        .where(
          and(eq(schema.messages.channelId, BigInt(general)), eq(schema.messages.id, BigInt(id))),
        );

      const page = await asAna<Message[]>(
        'GET',
        `/api/v1/channels/${general}/messages?around=${id}&limit=3`,
      );
      const stored = page.body.find((message) => message.id === id);
      expect(stored?.components).toEqual(components);
      // A message without components doesn't carry the field (the payloads don't grow).
      const others = page.body.filter((message) => message.id !== id);
      for (const other of others) expect(other).not.toHaveProperty('components');

      const forBot = await call(token, 'GET', `/channels/${general}/messages/${compat(id)}`);
      expect(forBot.body['components']).toEqual([
        {
          type: 1,
          id: 1,
          components: [{ type: 2, id: 2, style: 1, label: 'Red', custom_id: 'role:red' }],
        },
        {
          type: 1,
          id: 4,
          components: [
            {
              type: 5,
              id: 5,
              custom_id: 'who',
              default_values: [{ id: compat(luis.id), type: 'user' }],
            },
          ],
        },
      ]);
      const plain = await call(token, 'POST', `/channels/${general}/messages`, { content: 'none' });
      expect(plain.body['components']).toEqual([]);
    });

    it('a 19-digit id as a JSON number keeps its digits (a reply), and fail_if_not_exists', async () => {
      const target = await personMessage(asLuis, 'reply to me');
      const raw = `{"content":"a reply","message_reference":{"message_id":${compat(target.id)}}}`;
      const reply = await call(token, 'POST', `/channels/${general}/messages`, undefined, { raw });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        type: 19,
        message_reference: { message_id: compat(target.id), channel_id: compat(general) },
        referenced_message: { id: compat(target.id), content: '' },
      });
      const gone = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'to nothing',
        message_reference: { message_id: '1', fail_if_not_exists: false },
      });
      expect(gone.status).toBe(200);
      expect(gone.body).toMatchObject({ type: 0 });
      const strict = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'to nothing',
        message_reference: { message_id: '1' },
      });
      expect(strict.status).toBe(404);
      expect(strict.body).toMatchObject({ code: 10008 });
      const elsewhere = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'across',
        message_reference: { message_id: target.id, channel_id: readOnly },
      });
      expect(elsewhere.body).toMatchObject({ code: 50035 });
    });

    it('enforce_nonce: the same nonce gives back the same message', async () => {
      const nonce = `n${String(Date.now())}`;
      const first = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'once',
        nonce,
        enforce_nonce: true,
      });
      const again = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'once',
        nonce,
        enforce_nonce: true,
      });
      expect(again.status).toBe(200);
      expect(again.body['id']).toBe(first.body['id']);
    });

    it('permissions are the person’s: 10003 where it can’t see, 50013 where it can’t write', async () => {
      const blind = await call(token, 'POST', `/channels/${hidden}/messages`, { content: 'x' });
      expect(blind.status).toBe(404);
      expect(blind.body).toMatchObject({ code: 10003 });
      const mute = await call(token, 'POST', `/channels/${readOnly}/messages`, { content: 'x' });
      expect(mute.status).toBe(403);
      expect(mute.body).toMatchObject({ code: 50013 });
      expect((await call(token, 'POST', `/channels/${readOnly}/typing`)).status).toBe(403);
    });

    it('MESSAGE_CONTENT: without it, others’ server messages come empty, but not its own nor a mention', async () => {
      const plain = await personMessage(asLuis, 'secret words');
      const mention = await personMessage(asLuis, `hey <@${botId}>`);
      const own = await call(token, 'POST', `/channels/${general}/messages`, { content: 'mine' });
      const ownId = String(own.body['id']);
      const read = async () =>
        (await call<Json[]>(token, 'GET', `/channels/${general}/messages?limit=10`)).body;
      let page = await read();
      const byId = (id: string) => page.find((message) => message['id'] === id);
      expect(byId(compat(plain.id))).toMatchObject({ content: '', embeds: [] });
      expect(byId(compat(mention.id))).toMatchObject({ content: `hey <@${compat(botId)}>` });
      expect(byId(ownId)).toMatchObject({ content: 'mine' });
      const single = await call(token, 'GET', `/channels/${general}/messages/${compat(plain.id)}`);
      expect(single.body).toMatchObject({ content: '' });

      await setIntents({ messageContent: true });
      page = await read();
      expect(byId(compat(plain.id))).toMatchObject({ content: 'secret words' });
      await setIntents({ messageContent: false });
    });

    it('GET messages: before, after, around and up to 100; 101 is 50035', async () => {
      const a = await personMessage(asAna, 'a');
      const b = await personMessage(asAna, 'b');
      const before = await call<Json[]>(
        token,
        'GET',
        `/channels/${general}/messages?before=${compat(b.id)}&limit=1`,
      );
      expect(before.body.map((m) => m['id'])).toEqual([compat(a.id)]);
      const after = await call<Json[]>(
        token,
        'GET',
        `/channels/${general}/messages?after=${a.id}&limit=1`,
      );
      expect(after.body.map((m) => m['id'])).toEqual([compat(b.id)]);
      expect((await call(token, 'GET', `/channels/${general}/messages?limit=100`)).status).toBe(
        200,
      );
      const tooMany = await call(token, 'GET', `/channels/${general}/messages?limit=101`);
      expect(tooMany.status).toBe(400);
      expect(tooMany.body).toMatchObject({ code: 50035 });
      const unknown = await call(token, 'GET', `/channels/${general}/messages/1`);
      expect(unknown.body).toMatchObject({ code: 10008 });
    });

    it('GET messages: deleted ones don’t shorten a page (discord.py stops paging on a short one)', async () => {
      const kept = await personMessage(asAna, 'kept');
      const gone = await personMessage(asAna, 'gone');
      const last = await personMessage(asAna, 'last');
      expect(
        (await asAna('DELETE', `/api/v1/channels/${general}/messages/${gone.id}`)).status,
      ).toBe(204);
      const page = await call<Json[]>(
        token,
        'GET',
        `/channels/${general}/messages?before=${compat(last.id)}&limit=2`,
      );
      expect(page.body).toHaveLength(2);
      expect(page.body[0]?.['id']).toBe(compat(kept.id));
      const newer = await call<Json[]>(
        token,
        'GET',
        `/channels/${general}/messages?after=${compat(kept.id)}&limit=1`,
      );
      expect(newer.body.map((m) => m['id'])).toEqual([compat(last.id)]);
    });

    it('PATCH its own (text and embeds), 50005 on someone else’s; DELETE its own, 50013 on someone else’s', async () => {
      const sent = await call(token, 'POST', `/channels/${general}/messages`, { content: 'v1' });
      const id = String(sent.body['id']);
      const edited = await call(token, 'PATCH', `/channels/${general}/messages/${id}`, {
        content: 'v2',
      });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({ id, content: 'v2' });
      expect(edited.body['edited_timestamp']).not.toBeNull();
      expect(edited.headers.get('x-ratelimit-limit')).toBe('10');
      const embedsOnly = await call(token, 'PATCH', `/channels/${general}/messages/${id}`, {
        embeds: [{ title: 'Now an embed' }],
      });
      expect(embedsOnly.body).toMatchObject({ content: 'v2', embeds: [{ title: 'Now an embed' }] });

      const theirs = await personMessage(asLuis, 'not yours');
      const hijack = await call(token, 'PATCH', `/channels/${general}/messages/${theirs.id}`, {
        content: 'mine now',
      });
      expect(hijack.status).toBe(403);
      expect(hijack.body).toMatchObject({ code: 50005 });
      const remove = await call(token, 'DELETE', `/channels/${general}/messages/${theirs.id}`);
      expect(remove.status).toBe(403);
      expect(remove.body).toMatchObject({ code: 50013 });

      expect((await call(token, 'DELETE', `/channels/${general}/messages/${id}`)).status).toBe(204);
      expect((await call(token, 'GET', `/channels/${general}/messages/${id}`)).status).toBe(404);
    });

    it('PATCH with only flags turns SUPPRESS_EMBEDS on: its own, or someone else’s with MANAGE_MESSAGES; never off', async () => {
      const preview = {
        url: 'https://example.com/page',
        type: 'link' as const,
        siteName: 'Example',
        title: 'A page',
        description: null,
        color: null,
        author: null,
        image: null,
        video: null,
      };
      // A link preview, as the background job would have left it (no link in the texts: no job races
      // it, and no network in the tests). By either id: the bot's are compatible ones.
      async function withPreview(messageId: string): Promise<void> {
        await db
          .update(schema.messages)
          .set({ embeds: [preview] })
          .where(eq(schema.messages.id, BigInt(internal(messageId))));
      }
      async function stored(messageId: string) {
        const [row] = await db
          .select({ flags: schema.messages.flags, embeds: schema.messages.embeds })
          .from(schema.messages)
          .where(eq(schema.messages.id, BigInt(internal(messageId))))
          .limit(1);
        return row;
      }
      const SUPPRESS = 1 << 2;

      // Its own: the previews go, its rich embed stays, and it isn't marked as edited.
      const sent = await call(token, 'POST', `/channels/${general}/messages`, {
        content: 'see the page',
        embeds: [{ title: 'Mine' }],
      });
      const own = String(sent.body['id']);
      await withPreview(own);
      const before = await call(token, 'GET', `/channels/${general}/messages/${own}`);
      expect(before.body['embeds']).toHaveLength(2);
      const suppressed = await call(token, 'PATCH', `/channels/${general}/messages/${own}`, {
        flags: SUPPRESS,
      });
      expect(suppressed.status).toBe(200);
      expect(Number(suppressed.body['flags']) & SUPPRESS).toBe(SUPPRESS);
      expect(suppressed.body['edited_timestamp']).toBeNull();
      expect(suppressed.body['embeds']).toEqual([expect.objectContaining({ title: 'Mine' })]);
      expect(await stored(own)).toMatchObject({ embeds: [] });
      // Never off: the bit stays (a person's "Remove previews" doesn't come back either).
      const back = await call(token, 'PATCH', `/channels/${general}/messages/${own}`, {
        flags: 0,
      });
      expect(back.status).toBe(200);
      expect(Number(back.body['flags']) & SUPPRESS).toBe(SUPPRESS);
      // Along with a text edit, too: the edit keeps it.
      const edited = await call(token, 'PATCH', `/channels/${general}/messages/${own}`, {
        content: 'still the page',
      });
      expect(Number(edited.body['flags']) & SUPPRESS).toBe(SUPPRESS);

      // Someone else's: without MANAGE_MESSAGES, 50013; anything besides flags, 50005.
      const theirs = await personMessage(asLuis, 'read the page');
      await withPreview(theirs.id);
      const denied = await call(token, 'PATCH', `/channels/${general}/messages/${theirs.id}`, {
        flags: SUPPRESS,
      });
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ code: 50013 });
      expect(await stored(theirs.id)).toMatchObject({ flags: 0, embeds: [preview] });

      const allow = await asAna('PUT', `/api/v1/channels/${general}/permissions/${managedRole}`, {
        targetType: 'role',
        allow: String(Permission.MANAGE_MESSAGES),
        deny: '0',
      });
      expect(allow.status).toBe(204);
      try {
        await expect
          .poll(
            async () =>
              (
                await call(token, 'PATCH', `/channels/${general}/messages/${theirs.id}`, {
                  flags: SUPPRESS,
                })
              ).status,
          )
          .toBe(200);
        const row = await stored(theirs.id);
        expect((row?.flags ?? 0) & SUPPRESS).toBe(SUPPRESS);
        expect(row?.embeds).toEqual([]);
        const read = await call(token, 'GET', `/channels/${general}/messages/${theirs.id}`);
        expect(read.body).toMatchObject({ embeds: [] });
        expect(read.body['edited_timestamp']).toBeNull();
        const text = await call(token, 'PATCH', `/channels/${general}/messages/${theirs.id}`, {
          content: 'mine now',
          flags: SUPPRESS,
        });
        expect(text.status).toBe(403);
        expect(text.body).toMatchObject({ code: 50005 });
      } finally {
        await asAna('DELETE', `/api/v1/channels/${general}/permissions/${managedRole}`);
      }
    });

    it('typing, and its own reactions (Unicode and a custom one by name:id)', async () => {
      expect((await call(token, 'POST', `/channels/${general}/typing`)).status).toBe(204);
      const target = await personMessage(asLuis, 'react to me');
      const thumbs = encodeURIComponent('👍');
      const put = await call(
        token,
        'PUT',
        `/channels/${general}/messages/${compat(target.id)}/reactions/${thumbs}/@me`,
      );
      expect(put.status).toBe(204);
      const read = await call(token, 'GET', `/channels/${general}/messages/${target.id}`);
      expect(read.body).toMatchObject({
        reactions: [{ emoji: { id: null, name: '👍' }, count: 1, me: true }],
      });
      expect(
        (
          await call(
            token,
            'DELETE',
            `/channels/${general}/messages/${target.id}/reactions/${thumbs}/@me`,
          )
        ).status,
      ).toBe(204);
      const after = await asAna<Message[]>(
        'GET',
        `/api/v1/channels/${general}/messages?around=${target.id}&limit=1`,
      );
      expect(after.body.find((m) => m.id === target.id)?.reactions).toEqual([]);
      const bad = await call(
        token,
        'PUT',
        `/channels/${general}/messages/${target.id}/reactions/notanemoji/@me`,
      );
      expect(bad.body).toMatchObject({ code: 10014 });
    });

    it('an empty body of any type is no body, as aiohttp sends it (discord.py)', async () => {
      // aiohttp puts `Content-Type: application/octet-stream` and `Content-Length: 0` on a PUT
      // or POST without a body: discord.py's reactions and "is typing".
      const empty = { raw: '', contentType: 'application/octet-stream' };
      const target = await personMessage(asLuis, 'react to me, aiohttp');
      const thumbs = encodeURIComponent('👍');
      const reaction = `/channels/${general}/messages/${target.id}/reactions/${thumbs}/@me`;
      expect((await call(token, 'PUT', reaction, undefined, empty)).status).toBe(204);
      expect((await call(token, 'DELETE', reaction, undefined, empty)).status).toBe(204);
      expect(
        (await call(token, 'POST', `/channels/${general}/typing`, undefined, empty)).status,
      ).toBe(204);
      // A body that isn't JSON is still refused.
      const bytes = await call(token, 'POST', `/channels/${general}/messages`, undefined, {
        raw: 'hi',
        contentType: 'application/octet-stream',
      });
      expect(bytes.status).toBe(400);
      expect(bytes.body).toMatchObject({ code: 0 });
    });
  });

  describe('DMs', () => {
    it('opens one with someone who shares a server and allows it; not with friends-only', async () => {
      const dm = await call(token, 'POST', '/users/@me/channels', {
        recipient_id: compat(luis.id),
      });
      expect(dm.status).toBe(200);
      expect(dm.body).toMatchObject({ type: 1, recipients: [{ id: compat(luis.id) }] });
      expect(dm.body).not.toHaveProperty('guild_id');
      const channelId = String(dm.body['id']);
      const sent = await call(token, 'POST', `/channels/${channelId}/messages`, {
        content: 'psst',
      });
      expect(sent.status).toBe(200);
      expect(sent.body).not.toHaveProperty('guild_id');
      const read = await call(token, 'GET', `/channels/${channelId}`);
      expect(read.body).toMatchObject({ type: 1, id: channelId });

      const settings = await asCarla('PATCH', '/api/v1/users/@me/settings', {
        directMessagesFrom: 'friends',
      });
      expect(settings.status).toBe(200);
      const closed = await call(token, 'POST', '/users/@me/channels', {
        recipient_id: compat(carla.id),
      });
      expect(closed.status).toBe(403);
      expect(closed.body).toMatchObject({ code: 50007 });
    });
  });

  describe('webhooks, through /api/v10', () => {
    it('the URL carries the compatible id; the old one and the aliases work, with either id', async () => {
      const created = await asAna<Webhook>('POST', `/api/v1/channels/${general}/webhooks`, {
        name: 'Deploys',
      });
      expect(created.status).toBe(201);
      const match = /\/api\/webhooks\/(\d+)\/([A-Za-z0-9_-]{64})$/.exec(created.body.url);
      expect(match?.[1]).toBe(compat(created.body.id));
      const secret = match?.[2] ?? '';
      const post = async (base: string, id: string, query = '') => {
        const response = await fetch(`${API}${base}/${id}/${secret}${query}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: `via ${base}` }),
        });
        const text = await response.text();
        return {
          status: response.status,
          type: response.headers.get('content-type'),
          body: (text === '' ? null : JSON.parse(text)) as Json,
        };
      };
      expect((await post('/api/webhooks', created.body.id)).status).toBe(204);
      const v10 = await post('/api/v10/webhooks', compat(created.body.id), '?wait=true');
      expect(v10.status).toBe(200);
      // Exactly, as discord.py's webhooks need it (see the errors' test).
      expect(v10.type).toBe('application/json');
      expect(v10.body).toMatchObject({
        channel_id: compat(general),
        webhook_id: compat(created.body.id),
        content: 'via /api/v10/webhooks',
      });
      const thread = await asAna<Thread>('POST', `/api/v1/channels/${general}/threads`, {
        name: 'Hooks',
      });
      for (const id of [thread.body.id, compat(thread.body.id)]) {
        const inThread = await post(
          '/api/v9/webhooks',
          created.body.id,
          `?wait=true&thread_id=${id}`,
        );
        expect(inThread.status).toBe(200);
        expect(inThread.body).toMatchObject({ channel_id: compat(thread.body.id) });
      }
      const edit = await fetch(
        `${API}/api/v10/webhooks/${compat(created.body.id)}/${secret}/messages/${String(v10.body['id'])}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: 'edited' }),
        },
      );
      expect(edit.status).toBe(200);
      // BOTS_ENABLED and tokens have nothing to do with webhooks: no Authorization needed.
      await valkey.del(`rl:webhook-execute:${created.body.id}`, `rl:webhook-channel:${general}`);
    });
  });

  describe('leaving a server', () => {
    it('DELETE /users/@me/guilds/{id}: out, with its role, and bot_remove by itself', async () => {
      const left = await call(token, 'DELETE', `/users/@me/guilds/${compat(server)}`);
      expect(left.status).toBe(204);
      expect((await call(token, 'GET', `/guilds/${server}`)).status).toBe(404);
      const [role] = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.id, BigInt(managedRole)))
        .limit(1);
      expect(role).toBeUndefined();
      const [log] = await db
        .select()
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.guildId, BigInt(server)),
            eq(schema.auditLogs.action, 'bot_remove'),
          ),
        )
        .limit(1);
      expect(log?.actorId).toBe(BigInt(botId));
      const again = await call(token, 'DELETE', `/users/@me/guilds/${server}`);
      expect(again.body).toMatchObject({ code: 10004 });
    });
  });
});
