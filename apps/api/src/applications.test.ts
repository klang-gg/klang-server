import { and, desc, eq, inArray, schema } from '@klang/db';
import {
  ApplicationFlag,
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  ErrorCode,
  MAX_APPLICATIONS_PER_DEVELOPER,
  MAX_BOTS_PER_GUILD,
  Permission,
  fromDiscordPermissions,
  generate,
  toCompatId,
  type AdminApplication,
  type AdminBotDeveloper,
  type AdminUserDetail,
  type Application,
  type AuthorizeInfo,
  type CreatedApplication,
  type DecisionNotice,
  type DeveloperStatus,
  type GuildBot,
  type PublicApplication,
} from '@klang/shared';
import { botTokenCacheKey, hashBotToken, parseBotToken } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { purgeAccount } from './delete-account.js';
import { valkey } from './valkey.js';

/**
 * Applications and bots, the internal API (Klang 0.0.25, U5), against the real API of the
 * `.env`: the beta gate and the developer terms, creating (the token once, its shape and its
 * hash), the caps, editing, the icon, resetting the token (the old one revoked at once),
 * installing (`MANAGE_GUILD`, no escalation, the managed role, the audit log and the events),
 * Integrations › Bots, removing, the managed role's rules, the DM policy, deleting, the staff
 * panel, the GDPR export and the account purge.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const PASSWORD = 'a-long-enough-password';

/** A real 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}
interface WithError {
  readonly code?: number;
  readonly details?: Record<string, unknown>;
}

async function anonymous(): Promise<{ cookie: string; id: string }> {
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
  return { cookie, id: me.id };
}

async function createUser(): Promise<User> {
  const { cookie, id } = await anonymous();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `b${suffix}`,
      displayName: 'Bot tester',
      email: `b${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  return { cookie, id, username: `b${suffix}` };
}

function as(user: { cookie: string }, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in webhooks.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        ...origin,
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

async function addToBeta(user: { id: string }): Promise<void> {
  await db
    .insert(schema.botDevelopers)
    .values({ userId: BigInt(user.id) })
    .onConflictDoNothing();
}

async function staffMember(role: 'moderator' | 'admin'): Promise<User> {
  const person = await createUser();
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

async function auditRows(guildId: string, action: 'bot_add' | 'bot_remove', targetId: string) {
  return db
    .select()
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.guildId, BigInt(guildId)),
        eq(schema.auditLogs.action, action),
        eq(schema.auditLogs.targetId, BigInt(targetId)),
      ),
    )
    .limit(5);
}

async function memberRow(guildId: string, userId: string) {
  const [row] = await db
    .select()
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.guildId, BigInt(guildId)),
        eq(schema.guildMembers.userId, BigInt(userId)),
      ),
    )
    .limit(1);
  return row;
}

async function installationRow(applicationId: string, guildId: string) {
  const [row] = await db
    .select()
    .from(schema.applicationInstallations)
    .where(
      and(
        eq(schema.applicationInstallations.applicationId, BigInt(applicationId)),
        eq(schema.applicationInstallations.guildId, BigInt(guildId)),
      ),
    )
    .limit(1);
  return row;
}

async function roleRow(roleId: string) {
  const [row] = await db
    .select()
    .from(schema.roles)
    .where(eq(schema.roles.id, BigInt(roleId)))
    .limit(1);
  return row;
}

/** A bare application straight in the database (for the caps): its bot user and its row. */
async function rawApplication(ownerId: string): Promise<bigint> {
  const id = generate();
  await db.insert(schema.users).values({
    id,
    username: `rawbot${id.toString(36)}`,
    displayName: 'Raw bot',
    email: `${id.toString()}@bots.invalid`,
    bot: true,
  });
  await db.insert(schema.applications).values({ id, ownerId: BigInt(ownerId), name: 'Raw bot' });
  return id;
}

describe('applications and bots (0.0.25)', () => {
  /** In the beta, owner of the server. */
  let ana: User;
  /** In the beta, a member of Ana's server; later with a role that gives MANAGE_GUILD. */
  let luis: User;
  /** Not in the beta; owner of a server of her own. */
  let carla: User;
  /** A member of Ana's server, nothing else. */
  let dani: User;
  let asAna: ReturnType<typeof as>;
  let asLuis: ReturnType<typeof as>;
  let asCarla: ReturnType<typeof as>;
  let asDani: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let carlaServer: string;
  /** Ana's application, created in the tests below. */
  let lumen: Application;
  let lumenToken: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { channel: string; event: string | undefined; data: unknown }[] = [];
  const raw: bigint[] = [];

  async function clearLimits(): Promise<void> {
    const keys = [ana, luis, carla, dani].flatMap((u) => [
      `rl:global:${u.id}`,
      `rl:application-manage:${u.id}`,
      `rl:bot-install:${u.id}`,
      `rl:upload:${u.id}`,
      `rl:dm-create:${u.id}`,
      `rl:friend-request:${u.id}`,
      `rl:export:${u.id}`,
    ]);
    await valkey.del(...keys);
  }

  async function waitFor<T>(find: () => T | undefined, ms = 3000): Promise<T> {
    const until = Date.now() + ms;
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      if (Date.now() > until) throw new Error('Timed out waiting for an event.');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  beforeAll(async () => {
    [ana, luis, carla, dani] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
      createUser(),
    ]);
    asAna = as(ana);
    asLuis = as(luis);
    asCarla = as(carla);
    asDani = as(dani);
    await addToBeta(ana);
    await addToBeta(luis);
    const guild = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Bots' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    expect((await asDani('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    carlaServer = (await asCarla<{ id: string }>('POST', '/api/v1/guilds', { name: 'Carla' })).body
      .id;

    await listener.subscribe(`guild:${server}`, 'bot:token-revoked');
    listener.on('message', (channel: string, message: string) => {
      const parsed = JSON.parse(message) as { event?: string; data?: unknown };
      events.push({ channel, event: parsed.event, data: parsed.data ?? parsed });
    });
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    if (raw.length > 0) {
      await db.delete(schema.users).where(inArray(schema.users.id, raw));
    }
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  describe('the beta and the terms', () => {
    it('outside the list: Developers is hidden and every portal route is 4090', async () => {
      const status = await asCarla<DeveloperStatus>('GET', '/api/v1/users/@me/developer');
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({
        developer: false,
        botsEnabled: true,
        termsVersion: DEVELOPER_TERMS_VERSION,
        termsAccepted: false,
      });
      for (const [method, path, body] of [
        ['GET', '/api/v1/applications', undefined],
        ['POST', '/api/v1/applications', { name: 'Nope' }],
        ['PUT', '/api/v1/users/@me/developer/terms', { version: DEVELOPER_TERMS_VERSION }],
        ['GET', '/api/v1/oauth2/authorize?client_id=1', undefined],
      ] as const) {
        const result = await asCarla(method, path, body);
        expect(result.status, path).toBe(403);
        expect(result.body.code, path).toBe(ErrorCode.NOT_A_BOT_DEVELOPER);
      }
      // A guest, even on the list, isn't let in.
      const guest = await anonymous();
      await addToBeta(guest);
      const asGuest = as(guest);
      expect((await asGuest('GET', '/api/v1/applications')).body.code).toBe(
        ErrorCode.NOT_A_BOT_DEVELOPER,
      );
    });

    it('the first application needs the current developer terms, which are stored', async () => {
      const without = await asAna('POST', '/api/v1/applications', { name: 'Lumen' });
      expect(without.status).toBe(403);
      expect(without.body.code).toBe(ErrorCode.DEVELOPER_TERMS_REQUIRED);
      expect(without.body.details?.['termsVersion']).toBe(DEVELOPER_TERMS_VERSION);

      const old = await asAna('PUT', '/api/v1/users/@me/developer/terms', {
        version: '2020-01-01',
      });
      expect(old.status).toBe(400);

      const accepted = await asAna<DeveloperStatus>('PUT', '/api/v1/users/@me/developer/terms', {
        version: DEVELOPER_TERMS_VERSION,
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({
        developer: true,
        termsAccepted: true,
        acceptedTermsVersion: DEVELOPER_TERMS_VERSION,
        applicationCount: 0,
        applicationLimit: MAX_APPLICATIONS_PER_DEVELOPER,
      });
      const [row] = await db
        .select()
        .from(schema.botDevelopers)
        .where(eq(schema.botDevelopers.userId, BigInt(ana.id)))
        .limit(1);
      expect(row?.termsVersion).toBe(DEVELOPER_TERMS_VERSION);
      expect(row?.termsAcceptedAt).toBeInstanceOf(Date);
    });
  });

  describe('creating', () => {
    it('creates the application, its bot user and its token, shown once', async () => {
      const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
        name: '  Lumen  ',
      });
      expect(created.status).toBe(201);
      lumen = created.body.application;
      lumenToken = created.body.token;
      expect(lumen).toMatchObject({
        name: 'Lumen',
        description: '',
        iconUrl: null,
        flags: 0,
        intents: { guildMembers: false, messageContent: false },
        guildCount: 0,
        guildLimit: 100,
        verified: false,
        suspension: null,
      });
      expect(lumen.compatId).toBe(toCompatId(BigInt(lumen.id)).toString());
      expect(lumen.bot).toMatchObject({ id: lumen.id, bot: true, displayName: 'Lumen' });
      expect(lumen.bot.username).toMatch(/^lumen/);
      expect(lumen.token?.lastUsedAt).toBeNull();

      // The token: its shape, the bot's compatible id inside, and only its hash stored.
      const parsed = parseBotToken(lumenToken);
      expect(parsed?.id).toBe(toCompatId(BigInt(lumen.id)));
      const [token] = await db
        .select()
        .from(schema.applicationTokens)
        .where(eq(schema.applicationTokens.applicationId, BigInt(lumen.id)))
        .limit(1);
      expect(Buffer.from(token?.tokenHash ?? []).equals(hashBotToken(lumenToken))).toBe(true);

      const [bot] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(lumen.id)))
        .limit(1);
      expect(bot).toMatchObject({
        bot: true,
        isAnonymous: false,
        email: `${lumen.id}@bots.invalid`,
      });
      const accounts = await db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.userId, BigInt(lumen.id)))
        .limit(1);
      expect(accounts).toHaveLength(0);

      // Never again: not in the list nor in the application.
      const list = await asAna<Application[]>('GET', '/api/v1/applications');
      expect(list.body.map((a) => a.id)).toEqual([lumen.id]);
      const one = await asAna<Application>('GET', `/api/v1/applications/${lumen.id}`);
      expect(JSON.stringify(list.body)).not.toContain(lumenToken);
      expect(JSON.stringify(one.body)).not.toContain(lumenToken);
      expect(JSON.stringify(one.body)).not.toContain(lumenToken.split('.')[2] ?? '-');
    });

    it('accepts the terms in the same request, and rejects names that pass for Klang', async () => {
      const klang = await asLuis('POST', '/api/v1/applications', {
        name: 'Klang helper',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(klang.status).toBe(400);
      const short = await asLuis('POST', '/api/v1/applications', {
        name: 'x',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(short.status).toBe(400);
      const ok = await asLuis<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Lumen',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(ok.status).toBe(201);
      // Same name, another username: the first free one.
      expect(ok.body.application.bot.username).not.toBe(lumen.bot.username);
      expect(
        (await asLuis<DeveloperStatus>('GET', '/api/v1/users/@me/developer')).body.termsAccepted,
      ).toBe(true);
      // Someone else's application doesn't exist for you.
      const foreign = await asLuis('GET', `/api/v1/applications/${lumen.id}`);
      expect(foreign.status).toBe(404);
      expect(foreign.body.code).toBe(ErrorCode.UNKNOWN_APPLICATION);
      await asLuis('DELETE', `/api/v1/applications/${ok.body.application.id}`, { name: 'Lumen' });
    });

    it('caps at 10 live applications per person (6130)', async () => {
      const extra: string[] = [];
      for (let i = extra.length + 1; i < MAX_APPLICATIONS_PER_DEVELOPER; i++) {
        const made = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
          name: `Filler ${String(i)}`,
        });
        expect(made.status).toBe(201);
        extra.push(made.body.application.id);
      }
      const over = await asAna('POST', '/api/v1/applications', { name: 'One too many' });
      expect(over.status).toBe(403);
      expect(over.body.code).toBe(ErrorCode.APPLICATION_LIMIT_REACHED);
      expect(over.body.details?.['max']).toBe(MAX_APPLICATIONS_PER_DEVELOPER);
      // Deleting one frees its place.
      await clearLimits();
      for (const id of extra) {
        const name = `Filler ${String(extra.indexOf(id) + 1)}`;
        expect((await asAna('DELETE', `/api/v1/applications/${id}`, { name })).status).toBe(204);
        await clearLimits();
      }
      expect((await asAna<Application[]>('GET', '/api/v1/applications')).body).toHaveLength(1);
    });
  });

  describe('editing', () => {
    it('name, description, the bot’s username and the privileged intents, closed', async () => {
      const edited = await asAna<Application>('PATCH', `/api/v1/applications/${lumen.id}`, {
        name: 'Lumen Pro',
        description: 'Lights up your server.',
        username: `Lumen.${lumen.id.slice(-6)}`,
        intents: { guildMembers: true, messageContent: true },
      });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({
        name: 'Lumen Pro',
        description: 'Lights up your server.',
        intents: { guildMembers: true, messageContent: true },
        flags:
          ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED |
          ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED,
      });
      expect(edited.body.bot).toMatchObject({
        displayName: 'Lumen Pro',
        username: `lumen.${lumen.id.slice(-6)}`,
      });
      const off = await asAna<Application>('PATCH', `/api/v1/applications/${lumen.id}`, {
        intents: { guildMembers: false },
      });
      expect(off.body.intents).toEqual({ guildMembers: false, messageContent: true });

      for (const body of [
        { intents: { presences: true } },
        { verified: true },
        {},
        { description: 'x'.repeat(401) },
        { username: 'no spaces' },
      ]) {
        expect((await asAna('PATCH', `/api/v1/applications/${lumen.id}`, body)).status).toBe(400);
      }
      // The same username space as people (N5).
      const taken = await asAna('PATCH', `/api/v1/applications/${lumen.id}`, {
        username: carla.username,
      });
      expect(taken.status).toBe(409);
      expect(taken.body.code).toBe(ErrorCode.USERNAME_TAKEN);
      lumen = off.body;
    });

    it('the icon goes through the signed upload and is the bot’s avatar', async () => {
      const requested = await asAna<{ uploadUrl: string; key: string }>(
        'POST',
        `/api/v1/applications/${lumen.id}/icon`,
        { format: 'png', size: PNG.length },
      );
      expect(requested.status).toBe(200);
      expect(requested.body.key).toContain(`app-icons/${lumen.id}/`);
      const animated = await asAna('POST', `/api/v1/applications/${lumen.id}/icon`, {
        format: 'gif',
        size: PNG.length,
      });
      expect(animated.status).toBe(403);
      const put = await fetch(requested.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(PNG),
      });
      expect(put.ok).toBe(true);
      // Someone else's key prefix doesn't pass.
      expect(
        (
          await asAna('PUT', `/api/v1/applications/${lumen.id}/icon`, {
            key: requested.body.key.replace(lumen.id, '1'),
          })
        ).status,
      ).toBe(403);
      const confirmed = await asAna<Application>('PUT', `/api/v1/applications/${lumen.id}/icon`, {
        key: requested.body.key,
      });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.iconUrl).toMatch(new RegExp(`/app-icons/${lumen.id}/\\d+\\.png$`));
      expect(confirmed.body.bot.avatarUrl).toBe(confirmed.body.iconUrl);
      const removed = await asAna<Application>('PATCH', `/api/v1/applications/${lumen.id}`, {
        icon: null,
      });
      expect(removed.body.iconUrl).toBeNull();
      expect(removed.body.bot.avatarUrl).toBeNull();
    });
  });

  describe('the token', () => {
    it('resetting asks for the password, shows the new one once and revokes the old at once', async () => {
      const oldHash = hashBotToken(lumenToken);
      await valkey.set(botTokenCacheKey(oldHash), lumen.id, 'EX', 60);

      const wrong = await asAna('POST', `/api/v1/applications/${lumen.id}/bot/reset-token`, {
        password: 'not-the-password',
      });
      expect(wrong.status).toBe(403);
      expect(wrong.body.code).toBe(ErrorCode.INVALID_CREDENTIALS);

      const before = events.length;
      const reset = await asAna<CreatedApplication>(
        'POST',
        `/api/v1/applications/${lumen.id}/bot/reset-token`,
        { password: PASSWORD },
      );
      expect(reset.status).toBe(200);
      expect(reset.body.token).not.toBe(lumenToken);
      expect(parseBotToken(reset.body.token)?.id).toBe(toCompatId(BigInt(lumen.id)));
      const [row] = await db
        .select()
        .from(schema.applicationTokens)
        .where(eq(schema.applicationTokens.applicationId, BigInt(lumen.id)))
        .limit(1);
      expect(Buffer.from(row?.tokenHash ?? []).equals(hashBotToken(reset.body.token))).toBe(true);
      expect(await valkey.exists(botTokenCacheKey(oldHash))).toBe(0);
      const revoked = await waitFor(() =>
        events.slice(before).find((entry) => entry.channel === 'bot:token-revoked'),
      );
      expect(revoked.data).toEqual({ applicationId: lumen.id });
      lumenToken = reset.body.token;
    });

    it('5 resets a day per application, then 429', async () => {
      const key = `rl:application-token-reset:${lumen.id}`;
      await valkey.del(key);
      let last = 0;
      for (let i = 0; i < 6; i++) {
        last = (
          await asAna<CreatedApplication>(
            'POST',
            `/api/v1/applications/${lumen.id}/bot/reset-token`,
            { password: PASSWORD },
          )
        ).status;
        if (i < 5) expect(last).toBe(200);
      }
      expect(last).toBe(429);
      await valkey.del(key);
    });
  });

  describe('installing', () => {
    let managerRole: string;

    it('the screen: the bot, what it asks for, and the servers where you have MANAGE_GUILD', async () => {
      const asked = DiscordPermission.SEND_MESSAGES | DiscordPermission.VIEW_CHANNEL;
      const info = await asAna<AuthorizeInfo>(
        'GET',
        `/api/v1/oauth2/authorize?client_id=${lumen.compatId}&scope=bot+applications.commands&permissions=${asked.toString()}&guild_id=${server}&disable_guild_select=true`,
      );
      expect(info.status).toBe(200);
      expect(info.body.application).toMatchObject({
        id: lumen.id,
        compatId: lumen.compatId,
        name: 'Lumen Pro',
        description: 'Lights up your server.',
        verified: false,
        guildLimitReached: false,
      });
      expect(info.body.application.bot.bot).toBe(true);
      expect(info.body.application.owner?.id).toBe(ana.id);
      expect(info.body.scopes).toEqual(['bot', 'applications.commands']);
      expect(info.body.permissions).toBe(asked.toString());
      expect(info.body.guildId).toBe(server);
      expect(info.body.disableGuildSelect).toBe(true);
      const mine = info.body.guilds.find((guild) => guild.id === server);
      expect(mine).toMatchObject({ name: 'Bots', alreadyInstalled: false, botLimitReached: false });
      // The owner can grant everything.
      expect(BigInt(mine?.grantablePermissions ?? '0') & DiscordPermission.ADMINISTRATOR).not.toBe(
        0n,
      );
      // The internal id works too.
      expect((await asAna('GET', `/api/v1/oauth2/authorize?client_id=${lumen.id}`)).status).toBe(
        200,
      );
      // Luis is in the server without MANAGE_GUILD: it isn't offered to him.
      const luisInfo = await asLuis<AuthorizeInfo>(
        'GET',
        `/api/v1/oauth2/authorize?client_id=${lumen.compatId}`,
      );
      expect(luisInfo.body.guilds.find((guild) => guild.id === server)).toBeUndefined();
      // Only the bot scope; an unknown application.
      expect(
        (await asAna('GET', `/api/v1/oauth2/authorize?client_id=${lumen.compatId}&scope=identify`))
          .status,
      ).toBe(400);
      const unknown = await asAna('GET', '/api/v1/oauth2/authorize?client_id=123');
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe(ErrorCode.UNKNOWN_APPLICATION);
    });

    it('opened against the API, it goes to the web’s screen with the same query', async () => {
      const response = await fetch(
        `${API}/api/oauth2/authorize?client_id=${lumen.compatId}&scope=bot&permissions=8`,
        { redirect: 'manual' },
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(
        `${WEB.origin}/oauth2/authorize?client_id=${lumen.compatId}&scope=bot&permissions=8`,
      );
    });

    it('never escalates: the installer needs MANAGE_GUILD and every bit they give (4001)', async () => {
      const role = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
        name: 'Managers',
        permissions: String(Permission.MANAGE_GUILD | Permission.SEND_MESSAGES),
      });
      managerRole = role.body.id;
      const install = (who: ReturnType<typeof as>, permissions: bigint, guildId = server) =>
        who<GuildBot & WithError>('POST', '/api/v1/oauth2/authorize', {
          clientId: lumen.compatId,
          guildId,
          permissions: permissions.toString(),
        });

      // Without MANAGE_GUILD.
      const without = await install(asLuis, DiscordPermission.SEND_MESSAGES);
      expect(without.status).toBe(403);
      expect(without.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);

      expect(
        (await asAna('PUT', `/api/v1/guilds/${server}/members/${luis.id}/roles/${managerRole}`))
          .status,
      ).toBe(204);
      // Administrator, or banning: Luis doesn't have them.
      for (const bits of [DiscordPermission.ADMINISTRATOR, DiscordPermission.BAN_MEMBERS]) {
        const escalated = await install(asLuis, DiscordPermission.SEND_MESSAGES | bits);
        expect(escalated.status).toBe(403);
        expect(escalated.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
      }
      expect(await installationRow(lumen.id, server)).toBeUndefined();

      // Not on the beta's list: Carla, even in her own server (N3).
      const carlaTry = await install(asCarla, DiscordPermission.SEND_MESSAGES, carlaServer);
      expect(carlaTry.body.code).toBe(ErrorCode.NOT_A_BOT_DEVELOPER);
      // A server you aren't in.
      expect((await install(asLuis, DiscordPermission.SEND_MESSAGES, carlaServer)).status).toBe(
        404,
      );
    });

    it('installs: the member, its managed role at the bottom, the audit log and the events', async () => {
      const before = events.length;
      const asked =
        DiscordPermission.SEND_MESSAGES |
        DiscordPermission.EMBED_LINKS |
        DiscordPermission.MANAGE_CHANNELS;
      // Luis has SEND_MESSAGES but not MANAGE_CHANNELS: asking for it escalates.
      const stream = await asLuis('POST', '/api/v1/oauth2/authorize', {
        clientId: lumen.compatId,
        guildId: server,
        permissions: asked.toString(),
      });
      expect(stream.status).toBe(403);

      const granted = DiscordPermission.SEND_MESSAGES | DiscordPermission.EMBED_LINKS;
      const installed = await asLuis<GuildBot>('POST', '/api/v1/oauth2/authorize', {
        clientId: lumen.compatId,
        guildId: server,
        permissions: granted.toString(),
        scope: 'bot applications.commands',
      });
      expect(installed.status).toBe(201);
      expect(installed.body).toMatchObject({
        applicationId: lumen.id,
        name: 'Lumen Pro',
        installer: { id: luis.id },
        permissions: String(Permission.SEND_MESSAGES),
        suspended: false,
      });
      expect(installed.body.bot.bot).toBe(true);

      expect(await memberRow(server, lumen.id)).toBeDefined();
      const installation = await installationRow(lumen.id, server);
      expect(installation?.installerId).toBe(BigInt(luis.id));
      const role = await roleRow(installed.body.roleId ?? '0');
      expect(role).toMatchObject({
        applicationId: BigInt(lumen.id),
        permissions: fromDiscordPermissions(granted),
        compatPermissions: DiscordPermission.EMBED_LINKS,
        position: 1,
        name: 'Lumen Pro',
      });
      expect(installation?.managedRoleId).toBe(role?.id);
      const memberRoles = await db
        .select()
        .from(schema.memberRoles)
        .where(
          and(
            eq(schema.memberRoles.guildId, BigInt(server)),
            eq(schema.memberRoles.userId, BigInt(lumen.id)),
          ),
        )
        .limit(5);
      expect(memberRoles.map((row) => row.roleId)).toEqual([role?.id]);
      expect(await auditRows(server, 'bot_add', lumen.id)).toHaveLength(1);

      const added = await waitFor(() =>
        events
          .slice(before)
          .find(
            (entry) =>
              entry.event === 'GUILD_MEMBER_ADD' &&
              (entry.data as { user: { id: string } }).user.id === lumen.id,
          ),
      );
      expect((added.data as { user: { bot?: boolean } }).user.bot).toBe(true);

      // The role list shows the managed role with its application (the web's lock).
      const roles = await asAna<{ id: string; applicationId?: string }[]>(
        'GET',
        `/api/v1/guilds/${server}/roles`,
      );
      expect(roles.body.find((r) => r.id === role?.id.toString())?.applicationId).toBe(lumen.id);
      expect(roles.body.filter((r) => r.applicationId !== undefined)).toHaveLength(1);

      // The screen now says it's there; installing again only sets the role's permissions.
      const info = await asAna<AuthorizeInfo>(
        'GET',
        `/api/v1/oauth2/authorize?client_id=${lumen.compatId}`,
      );
      expect(info.body.guilds.find((guild) => guild.id === server)?.alreadyInstalled).toBe(true);
      const again = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
        clientId: lumen.compatId,
        guildId: server,
        permissions: String(DiscordPermission.SEND_MESSAGES | DiscordPermission.VIEW_CHANNEL),
      });
      expect(again.status).toBe(200);
      expect(again.body.permissions).toBe(
        String(Permission.SEND_MESSAGES | Permission.VIEW_CHANNEL),
      );
      expect(await auditRows(server, 'bot_add', lumen.id)).toHaveLength(1);
      expect(
        (await asAna<Application>('GET', `/api/v1/applications/${lumen.id}`)).body.guildCount,
      ).toBe(1);
    });

    it('the managed role: not assigned, not taken away, not deleted; its permissions change', async () => {
      const roleId = (await installationRow(lumen.id, server))?.managedRoleId?.toString() ?? '';
      const assign = await asAna(
        'PUT',
        `/api/v1/guilds/${server}/members/${dani.id}/roles/${roleId}`,
      );
      expect(assign.status).toBe(400);
      const takeAway = await asAna(
        'DELETE',
        `/api/v1/guilds/${server}/members/${lumen.id}/roles/${roleId}`,
      );
      expect(takeAway.status).toBe(400);
      const remove = await asAna('DELETE', `/api/v1/guilds/${server}/roles/${roleId}`);
      expect(remove.status).toBe(400);
      expect(await roleRow(roleId)).toBeDefined();

      const changed = await asAna('PATCH', `/api/v1/guilds/${server}/roles/${roleId}`, {
        permissions: String(Permission.VIEW_CHANNEL),
      });
      expect(changed.status).toBe(200);
      // From the app, what's seen wins: the Discord bits go back to NULL.
      expect(await roleRow(roleId)).toMatchObject({
        permissions: Permission.VIEW_CHANNEL,
        compatPermissions: null,
      });
      // No role panel gives it either.
      const panel = await asAna('POST', `/api/v1/guilds/${server}/role-panels`, {
        channelId: general,
        title: 'Roles',
        options: [{ roleId }],
      });
      expect(panel.status).toBe(403);
      expect(panel.body.code).toBe(ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL);
    });

    it('the server is never handed to a bot (docs/09, the 0.0.25 review)', async () => {
      await valkey.del(`rl:transfer-ownership:${ana.id}`);
      const handed = await asAna('PUT', `/api/v1/guilds/${server}/owner`, {
        userId: lumen.id,
        password: PASSWORD,
      });
      expect(handed.status).toBe(400);
      expect(handed.body.code).toBe(ErrorCode.OWNERSHIP_TRANSFER_NOT_ALLOWED);
      expect(handed.body.details).toMatchObject({ reason: 'bot' });
      const [guild] = await db
        .select({ ownerId: schema.guilds.ownerId })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, BigInt(server)))
        .limit(1);
      expect(guild?.ownerId?.toString()).toBe(ana.id);
    });

    it('Integrations › Bots: whoever has MANAGE_GUILD sees them, beta or not', async () => {
      const list = await asLuis<GuildBot[]>('GET', `/api/v1/guilds/${server}/bots`);
      expect(list.status).toBe(200);
      expect(list.body).toHaveLength(1);
      expect(list.body[0]).toMatchObject({
        applicationId: lumen.id,
        installer: { id: luis.id },
        permissions: String(Permission.VIEW_CHANNEL),
      });
      const member = await asDani('GET', `/api/v1/guilds/${server}/bots`);
      expect(member.status).toBe(403);
      expect((await asCarla('GET', `/api/v1/guilds/${server}/bots`)).status).toBe(404);
      expect((await asDani('DELETE', `/api/v1/guilds/${server}/bots/${lumen.id}`)).status).toBe(
        403,
      );
    });

    it('caps: 25 bots per server (6131) and the bot’s own servers (6132)', async () => {
      // 24 more bots straight in the database, with Lumen 25.
      const fillers: bigint[] = [];
      for (let i = 0; i < MAX_BOTS_PER_GUILD - 1; i++) fillers.push(await rawApplication(dani.id));
      raw.push(...fillers);
      await db
        .insert(schema.applicationInstallations)
        .values(fillers.map((applicationId) => ({ applicationId, guildId: BigInt(server) })));
      const second = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Second',
      });
      const full = await asAna('POST', '/api/v1/oauth2/authorize', {
        clientId: second.body.application.compatId,
        guildId: server,
        permissions: '0',
      });
      expect(full.status).toBe(403);
      expect(full.body.code).toBe(ErrorCode.GUILD_BOT_LIMIT_REACHED);
      expect(full.body.details?.['max']).toBe(MAX_BOTS_PER_GUILD);
      await db
        .delete(schema.applicationInstallations)
        .where(inArray(schema.applicationInstallations.applicationId, fillers));

      // A bot at its limit of servers.
      await db
        .update(schema.applications)
        .set({ guildLimit: 0 })
        .where(eq(schema.applications.id, BigInt(second.body.application.id)));
      const atLimit = await asAna('POST', '/api/v1/oauth2/authorize', {
        clientId: second.body.application.compatId,
        guildId: server,
        permissions: '0',
      });
      expect(atLimit.status).toBe(403);
      expect(atLimit.body.code).toBe(ErrorCode.BOT_GUILD_LIMIT_REACHED);
      await clearLimits();
      expect(
        (
          await asAna('DELETE', `/api/v1/applications/${second.body.application.id}`, {
            name: 'second',
          })
        ).status,
      ).toBe(204);
    });

    it('a DM with a bot: only sharing a server, and as the person’s setting allows', async () => {
      const outsider = await createUser();
      const asOutsider = as(outsider);
      const noServer = await asOutsider('POST', '/api/v1/users/@me/channels', {
        recipientIds: [lumen.id],
      });
      expect(noServer.status).toBe(403);
      expect(noServer.body.code).toBe(ErrorCode.NO_MUTUAL_SERVER);

      const dm = await asDani<{ channelId?: string; id?: string }>(
        'POST',
        '/api/v1/users/@me/channels',
        { recipientIds: [lumen.id] },
      );
      expect(dm.status).toBe(200);

      const friendsOnly = await asDani('POST', '/api/v1/users/@me/channels', {
        recipientIds: [lumen.id, ana.id],
      });
      // Not into a group, ever.
      expect(friendsOnly.status).toBe(400);
      const anotherDm = await createUser();
      await addToBeta(anotherDm);
      const invite = await asAna<{ code: string }>(
        'POST',
        `/api/v1/channels/${general}/invites`,
        {},
      );
      const asAnother = as(anotherDm);
      await asAnother('POST', `/api/v1/invites/${invite.body.code}`);
      await asAnother('PATCH', '/api/v1/users/@me/settings', { directMessagesFrom: 'friends' });
      const closed = await asAnother('POST', '/api/v1/users/@me/channels', {
        recipientIds: [lumen.id],
      });
      expect(closed.status).toBe(403);
      expect(closed.body.code).toBe(ErrorCode.NOT_FRIENDS);

      // No friends nor requests.
      const request = await asAna('POST', '/api/v1/users/@me/relationships', {
        username: (await asAna<Application>('GET', `/api/v1/applications/${lumen.id}`)).body.bot
          .username,
      });
      expect(request.status).toBe(400);
    });

    it('the bot’s profile shows its application, to anyone signed in', async () => {
      const profile = await asDani<PublicApplication>(
        'GET',
        `/api/v1/users/${lumen.id}/application`,
      );
      expect(profile.status).toBe(200);
      expect(profile.body).toMatchObject({
        id: lumen.id,
        compatId: lumen.compatId,
        description: 'Lights up your server.',
      });
      expect((await asDani('GET', `/api/v1/users/${ana.id}/application`)).status).toBe(404);
    });

    it('removing it from Integrations takes it out with its role, audited and announced', async () => {
      const roleId = (await installationRow(lumen.id, server))?.managedRoleId?.toString() ?? '';
      const before = events.length;
      const removed = await asLuis('DELETE', `/api/v1/guilds/${server}/bots/${lumen.id}`);
      expect(removed.status).toBe(204);
      expect(await installationRow(lumen.id, server)).toBeUndefined();
      expect(await memberRow(server, lumen.id)).toBeUndefined();
      expect(await roleRow(roleId)).toBeUndefined();
      expect(await auditRows(server, 'bot_remove', lumen.id)).toHaveLength(1);
      await waitFor(() =>
        events
          .slice(before)
          .find(
            (entry) =>
              entry.event === 'GUILD_MEMBER_REMOVE' &&
              (entry.data as { userId: string }).userId === lumen.id,
          ),
      );
      expect((await asLuis('DELETE', `/api/v1/guilds/${server}/bots/${lumen.id}`)).status).toBe(
        404,
      );
    });

    it('kicking it is removing it: the installation and the role go too', async () => {
      const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
        clientId: lumen.compatId,
        guildId: server,
        permissions: String(DiscordPermission.SEND_MESSAGES),
      });
      expect(installed.status).toBe(201);
      const kicked = await asAna('DELETE', `/api/v1/guilds/${server}/members/${lumen.id}`);
      expect(kicked.status).toBe(204);
      expect(await installationRow(lumen.id, server)).toBeUndefined();
      expect(await roleRow(installed.body.roleId ?? '0')).toBeUndefined();
    });
  });

  describe('the staff panel', () => {
    let admin: User;
    let moderator: User;

    beforeAll(async () => {
      [admin, moderator] = await Promise.all([staffMember('admin'), staffMember('moderator')]);
    });

    it('the beta’s list: only admins, with a note; in it, Carla becomes a developer', async () => {
      expect((await as(moderator, ADMIN)('GET', '/api/admin/v1/bot-developers')).status).toBe(403);
      const added = await as(admin, ADMIN)<AdminBotDeveloper>(
        'POST',
        '/api/admin/v1/bot-developers',
        { userId: carla.id, note: 'Writes the music bot' },
      );
      expect(added.status).toBe(201);
      expect(added.body).toMatchObject({
        user: { id: carla.id },
        note: 'Writes the music bot',
        grantedBy: { id: admin.id },
        termsVersion: null,
      });
      expect(
        (await asCarla<DeveloperStatus>('GET', '/api/v1/users/@me/developer')).body.developer,
      ).toBe(true);
      const page = await as(admin, ADMIN)<{ items: AdminBotDeveloper[] }>(
        'GET',
        '/api/admin/v1/bot-developers',
      );
      expect(page.body.items.some((item) => item.user.id === carla.id)).toBe(true);
      const [logged] = await db
        .select()
        .from(schema.staffAuditLogs)
        .where(
          and(
            eq(schema.staffAuditLogs.targetType, 'user'),
            eq(schema.staffAuditLogs.targetId, BigInt(carla.id)),
          ),
        )
        .orderBy(desc(schema.staffAuditLogs.id))
        .limit(1);
      // Its own action since migration 0072 (U5 logged it as `beta_invite_create`).
      expect(logged?.action).toBe('bot_developer_add');
      expect(logged?.details).toEqual({ note: 'Writes the music bot' });
      // Bots and guests can't be on it.
      expect(
        (await as(admin, ADMIN)('POST', '/api/admin/v1/bot-developers', { userId: lumen.id }))
          .status,
      ).toBe(400);
    });

    it('an application by either id, with its owner and servers; an account’s list', async () => {
      const byCompat = await as(moderator, ADMIN)<AdminApplication>(
        'GET',
        `/api/admin/v1/applications/${lumen.compatId}`,
      );
      expect(byCompat.status).toBe(200);
      expect(byCompat.body).toMatchObject({ id: lumen.id, owner: { id: ana.id } });
      const byId = await as(moderator, ADMIN)<AdminApplication>(
        'GET',
        `/api/admin/v1/applications/${lumen.id}`,
      );
      expect(byId.body.compatId).toBe(lumen.compatId);
      const ofAna = await as(moderator, ADMIN)<AdminApplication[]>(
        'GET',
        `/api/admin/v1/users/${ana.id}/applications`,
      );
      expect(ofAna.body.some((a) => a.id === lumen.id)).toBe(true);
      // Not from the web's origin, and not for anyone outside the staff.
      expect((await asAna('GET', `/api/admin/v1/applications/${lumen.id}`)).status).toBe(403);
      // Viewing one is logged with its own action (migration 0072), pointing at the application.
      const [viewed] = await db
        .select()
        .from(schema.staffAuditLogs)
        .where(
          and(
            eq(schema.staffAuditLogs.staffId, BigInt(moderator.id)),
            eq(schema.staffAuditLogs.targetType, 'application'),
            eq(schema.staffAuditLogs.targetId, BigInt(lumen.id)),
          ),
        )
        .orderBy(desc(schema.staffAuditLogs.id))
        .limit(1);
      expect(viewed?.action).toBe('application_view');
      // The bot's account and its owner's say so in their pages.
      const botPage = await as(moderator, ADMIN)<AdminUserDetail>(
        'GET',
        `/api/admin/v1/users/${lumen.id}`,
      );
      expect(botPage.body.bot).toBe(true);
      const anaPage = await as(moderator, ADMIN)<AdminUserDetail>(
        'GET',
        `/api/admin/v1/users/${ana.id}`,
      );
      expect(anaPage.body).toMatchObject({ botDeveloper: true });
      expect(anaPage.body.bot).toBeUndefined();
      expect(anaPage.body.applicationCount).toBeGreaterThanOrEqual(1);
    });

    it('the panel adds by username too; a bot is never decided about as a person', async () => {
      const byName = await as(admin, ADMIN)<AdminBotDeveloper>(
        'POST',
        '/api/admin/v1/bot-developers',
        { username: `@${dani.username}`, note: 'Testing the form' },
      );
      expect(byName.status).toBe(201);
      expect(byName.body.user.id).toBe(dani.id);
      expect(
        (
          await as(admin, ADMIN)('POST', '/api/admin/v1/bot-developers', {
            username: 'nobody-with-this-name',
          })
        ).status,
      ).toBe(404);
      expect((await as(admin, ADMIN)('POST', '/api/admin/v1/bot-developers', {})).status).toBe(400);
      expect(
        (
          await as(admin, ADMIN)('POST', '/api/admin/v1/bot-developers', {
            userId: dani.id,
            username: dani.username,
          })
        ).status,
      ).toBe(400);
      expect(
        (await as(admin, ADMIN)('DELETE', `/api/admin/v1/bot-developers/${dani.id}`)).status,
      ).toBe(204);

      const warning = await as(moderator, ADMIN)('POST', '/api/admin/v1/sanctions', {
        type: 'warning',
        userId: lumen.id,
        reasonCode: 'spam',
        internalNote: 'A warning to a bot reaches nobody',
      });
      expect(warning.status).toBe(400);
      expect(warning.body.details).toHaveProperty('userId');
    });

    it('suspending cuts the token at once and stops installs; reactivating undoes it', async () => {
      const before = events.length;
      // A decision like any other: without an internal note (10-1000), 400.
      expect(
        (
          await as(moderator, ADMIN)(
            'POST',
            `/api/admin/v1/applications/${lumen.compatId}/suspend`,
            { reasonCode: 'spam', internalNote: 'Mass DMs' },
          )
        ).status,
      ).toBe(400);
      const suspended = await as(moderator, ADMIN)<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${lumen.compatId}/suspend`,
        { reasonCode: 'spam', internalNote: 'Mass DMs to every member of three servers' },
      );
      expect(suspended.status).toBe(200);
      expect(suspended.body.suspension?.reason).toBe('spam');
      expect(suspended.body.suspension?.decisionId).toMatch(/^\d+$/);
      await waitFor(() =>
        events
          .slice(before)
          .find(
            (entry) =>
              entry.channel === 'bot:token-revoked' &&
              (entry.data as { applicationId: string }).applicationId === lumen.id,
          ),
      );
      // The owner sees it in the portal.
      expect(
        (await asAna<Application>('GET', `/api/v1/applications/${lumen.id}`)).body.suspension
          ?.reason,
      ).toBe('spam');
      const install = await asAna('POST', '/api/v1/oauth2/authorize', {
        clientId: lumen.compatId,
        guildId: server,
        permissions: '0',
      });
      expect(install.body.code).toBe(ErrorCode.APPLICATION_SUSPENDED);
      expect(
        (await asAna('GET', `/api/v1/oauth2/authorize?client_id=${lumen.compatId}`)).body.code,
      ).toBe(ErrorCode.APPLICATION_SUSPENDED);
      const reasonless = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/suspend`,
        { reasonCode: 'not-a-code' },
      );
      expect(reasonless.status).toBe(400);
      // Already suspended by the staff: 409, and no second decision.
      const twice = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/suspend`,
        { reasonCode: 'scam', internalNote: 'A second look at the same bot' },
      );
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe(ErrorCode.APPLICATION_SUSPENDED);

      // Reactivating needs a reason (it goes to the log) and lifts the decision.
      expect(
        (await as(moderator, ADMIN)('POST', `/api/admin/v1/applications/${lumen.id}/unsuspend`))
          .status,
      ).toBe(400);
      const back = await as(moderator, ADMIN)<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/unsuspend`,
        { reason: 'Talked to the owner; fixed' },
      );
      expect(back.status).toBe(200);
      expect(back.body.suspension).toBeNull();
      const logged = await db
        .select({ action: schema.staffAuditLogs.action, reason: schema.staffAuditLogs.reason })
        .from(schema.staffAuditLogs)
        .where(
          and(
            eq(schema.staffAuditLogs.targetType, 'application'),
            eq(schema.staffAuditLogs.targetId, BigInt(lumen.id)),
          ),
        )
        .orderBy(desc(schema.staffAuditLogs.id))
        .limit(5);
      expect(logged.map((row) => row.action)).toContain('application_suspend');
      expect(logged[0]).toEqual({
        action: 'application_unsuspend',
        reason: 'Talked to the owner; fixed',
      });
      // Not suspended any more: reactivating again is a 400.
      expect(
        (
          await as(moderator, ADMIN)('POST', `/api/admin/v1/applications/${lumen.id}/unsuspend`, {
            reason: 'Once more',
          })
        ).status,
      ).toBe(400);
    });

    it('suspending tells the owner, the DSA way: the notice, the bell, appealable; lifting it too', async () => {
      await listener.subscribe(`user:${ana.id}`);
      // Ana reads in Spanish: the notice is composed in her language.
      await db
        .update(schema.userSettings)
        .set({ locale: 'es' })
        .where(eq(schema.userSettings.userId, BigInt(ana.id)));
      // The preview, before deciding: what Ana will get, without writing anything.
      const preview = await as(moderator, ADMIN)<{
        recipient: { title: string; locale: string };
        staff: { title: string };
      }>('POST', '/api/admin/v1/sanctions/preview', {
        type: 'application_suspension',
        applicationId: lumen.compatId,
        reasonCode: 'malware',
        statement: 'It posted links to a fake installer.',
      });
      expect(preview.status).toBe(200);
      expect(preview.body.recipient.locale).toBe('es');
      expect(preview.body.recipient.title).toBe(`Hemos suspendido tu aplicación ${lumen.name}`);
      // A person can't be given an application's suspension, nor through the generic route.
      expect(
        (
          await as(moderator, ADMIN)('POST', '/api/admin/v1/sanctions', {
            type: 'application_suspension',
            userId: lumen.id,
            reasonCode: 'malware',
            internalNote: 'Through the wrong route',
          })
        ).status,
      ).toBe(400);
      // A code that doesn't allow it (only for people): 400 with the field.
      const underage = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/suspend`,
        { reasonCode: 'underage', internalNote: 'Not a reason for a bot' },
      );
      expect(underage.status).toBe(400);
      expect(underage.body.details).toHaveProperty('reasonCode');

      const before = events.length;
      const suspended = await as(moderator, ADMIN)<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/suspend`,
        {
          reasonCode: 'malware',
          statement: 'It posted links to a fake installer.',
          internalNote: 'Three reports, checked the links',
        },
      );
      expect(suspended.status).toBe(200);
      const decisionId = suspended.body.suspension?.decisionId ?? '';
      const [decision] = await db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(decisionId)))
        .limit(1);
      expect(decision).toMatchObject({
        type: 'application_suspension',
        userId: BigInt(lumen.id),
        guildId: null,
        noticeRecipientId: BigInt(ana.id),
        reasonCode: 'malware',
        reason: 'It posted links to a fake installer.',
        noticeLocale: 'es',
        source: 'staff_review',
      });
      expect(decision?.facts).toMatchObject({ kind: 'application', application: lumen.name });
      expect(decision?.noticeSentAt).not.toBeNull();
      // Live, by the gateway: the notice, and the bell's row.
      const notice = await waitFor(() =>
        events
          .slice(before)
          .find((entry) => entry.channel === `user:${ana.id}` && entry.event === 'DECISION_NOTICE'),
      );
      expect(notice.data).toMatchObject({
        decision: { id: decisionId, type: 'application_suspension', reasonCode: 'malware' },
      });
      await waitFor(() =>
        events
          .slice(before)
          .find(
            (entry) => entry.channel === `user:${ana.id}` && entry.event === 'NOTIFICATION_CREATE',
          ),
      );
      // Never a full-screen sanction: Ana's account works as usual.
      expect(
        events
          .slice(before)
          .some(
            (entry) => entry.channel === `user:${ana.id}` && entry.event === 'SANCTION_APPLIED',
          ),
      ).toBe(false);
      expect((await asAna('GET', '/api/v1/users/@me')).status).toBe(200);
      const [bell] = await db
        .select()
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, BigInt(ana.id)),
            eq(schema.notifications.sanctionId, BigInt(decisionId)),
          ),
        )
        .limit(1);
      expect(bell).toMatchObject({ type: 'decision' });
      expect(bell?.data).toEqual({ type: 'application_suspension', reasonCode: 'malware' });
      // In Settings › Decisions, in her language, and she can appeal it once.
      const mine = await asAna<{ items: DecisionNotice[] }>('GET', '/api/v1/users/@me/decisions');
      const listed = mine.body.items.find((item) => item.id === decisionId);
      expect(listed?.notice?.title).toBe(`Hemos suspendido tu aplicación ${lumen.name}`);
      expect(listed?.notice?.sections.map((section) => section.key)).toEqual([
        'effects',
        'rule',
        'statement',
        'process',
        'appeal',
        'redress',
        'reference',
      ]);
      expect(
        (
          await asAna('POST', `/api/v1/users/@me/decisions/${decisionId}/appeal`, {
            text: 'The installer link was a false positive, it is our own site.',
          })
        ).status,
      ).toBe(204);
      const [appeal] = await db
        .select()
        .from(schema.reports)
        .where(
          and(
            eq(schema.reports.targetType, 'appeal'),
            eq(schema.reports.sanctionId, BigInt(decisionId)),
          ),
        )
        .limit(1);
      expect(appeal).toBeDefined();
      // The bot's page shows the decision in force.
      const botPage = await as(moderator, ADMIN)<AdminUserDetail>(
        'GET',
        `/api/admin/v1/users/${lumen.id}`,
      );
      expect(botPage.body.sanctions.find((s) => s.id === decisionId)?.inForce).toBe(true);

      // The appeal is upheld the other way: lifting the decision (as the panel does from the
      // decision or the appeal) reactivates the application and tells Ana.
      const lifted = events.length;
      expect(
        (
          await as(moderator, ADMIN)('POST', `/api/admin/v1/sanctions/${decisionId}/revoke`, {
            reason: 'Appeal: their own site',
          })
        ).status,
      ).toBe(204);
      const [row] = await db
        .select()
        .from(schema.applications)
        .where(eq(schema.applications.id, BigInt(lumen.id)))
        .limit(1);
      expect(row?.suspendedAt).toBeNull();
      expect(row?.suspensionReason).toBeNull();
      const told = await waitFor(() =>
        events
          .slice(lifted)
          .find((entry) => entry.channel === `user:${ana.id}` && entry.event === 'DECISION_NOTICE'),
      );
      const revoked = (told.data as { decision: DecisionNotice }).decision;
      expect(revoked.revokedAt).not.toBeNull();
      expect(revoked.notice?.sections[0]?.key).toBe('lifted');
      const [revokeLog] = await db
        .select()
        .from(schema.staffAuditLogs)
        .where(eq(schema.staffAuditLogs.action, 'sanction_revoke'))
        .orderBy(desc(schema.staffAuditLogs.id))
        .limit(1);
      expect(revokeLog).toMatchObject({ targetType: 'application', targetId: BigInt(lumen.id) });
      await db
        .update(schema.userSettings)
        .set({ locale: null })
        .where(eq(schema.userSettings.userId, BigInt(ana.id)));
    });

    it('a restricted reason asks for the confirmations and tells the owner no more than that', async () => {
      const missing = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/suspend`,
        { reasonCode: 'child_sexual_content', internalNote: 'Reported images, kept' },
      );
      expect(missing.status).toBe(400);
      expect(Object.keys(missing.body.details ?? {}).sort()).toEqual([
        'authorityNotice',
        'evidenceConfirmed',
      ]);
      const suspended = await as(moderator, ADMIN)<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/suspend`,
        {
          reasonCode: 'child_sexual_content',
          internalNote: 'Reported images, kept',
          evidenceConfirmed: true,
          authorityNotice: 'sent',
        },
      );
      expect(suspended.status).toBe(200);
      const decisionId = suspended.body.suspension?.decisionId ?? '';
      const mine = await asAna<{ items: DecisionNotice[] }>('GET', '/api/v1/users/@me/decisions');
      const listed = mine.body.items.find((item) => item.id === decisionId);
      expect(listed?.reasonCode).toBeNull();
      expect(listed?.notice?.sections.map((section) => section.key)).not.toContain('facts');
      // Reactivating from the application's page lifts that decision.
      const back = await as(moderator, ADMIN)<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${lumen.id}/unsuspend`,
        { reason: 'Mistaken identity' },
      );
      expect(back.body.suspension).toBeNull();
      const [revoked] = await db
        .select({ revokedAt: schema.platformSanctions.revokedAt })
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(decisionId)))
        .limit(1);
      expect(revoked?.revokedAt).not.toBeNull();
    });

    it('leaving the beta suspends the person’s applications; coming back lifts it', async () => {
      const made = await asCarla<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Carla bot',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(made.status).toBe(201);
      const before = events.length;
      expect(
        (await as(admin, ADMIN)('DELETE', `/api/admin/v1/bot-developers/${carla.id}`)).status,
      ).toBe(204);
      await waitFor(() =>
        events
          .slice(before)
          .find(
            (entry) =>
              entry.channel === 'bot:token-revoked' &&
              (entry.data as { applicationId: string }).applicationId === made.body.application.id,
          ),
      );
      const [row] = await db
        .select()
        .from(schema.applications)
        .where(eq(schema.applications.id, BigInt(made.body.application.id)))
        .limit(1);
      expect(row?.suspensionReason).toBe('beta_removed');
      expect((await asCarla('GET', '/api/v1/applications')).body.code).toBe(
        ErrorCode.NOT_A_BOT_DEVELOPER,
      );
      await as(admin, ADMIN)('POST', '/api/admin/v1/bot-developers', { userId: carla.id });
      const [after] = await db
        .select()
        .from(schema.applications)
        .where(eq(schema.applications.id, BigInt(made.body.application.id)))
        .limit(1);
      expect(after?.suspendedAt).toBeNull();

      // Suspended by the staff, then out of the beta: lifting the decision leaves it suspended
      // for the beta, and only coming back reactivates it.
      const appId = made.body.application.id;
      const suspended = await as(moderator, ADMIN)<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${appId}/suspend`,
        { reasonCode: 'spam', internalNote: 'Spam in three servers, checked' },
      );
      expect(suspended.status).toBe(200);
      await as(admin, ADMIN)('DELETE', `/api/admin/v1/bot-developers/${carla.id}`);
      const reactivated = await as(moderator, ADMIN)<AdminApplication>(
        'POST',
        `/api/admin/v1/applications/${appId}/unsuspend`,
        { reason: 'The spam was someone else' },
      );
      expect(reactivated.body.suspension).toMatchObject({
        reason: 'beta_removed',
        decisionId: null,
      });
      expect(reactivated.body.ownerInBeta).toBe(false);
      // Only joining the beta again lifts it, and reactivating by hand says why it can't.
      const refused = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/applications/${appId}/unsuspend`,
        { reason: 'Try again' },
      );
      expect(refused.status).toBe(400);
      await as(admin, ADMIN)('POST', '/api/admin/v1/bot-developers', { userId: carla.id });
      const back = await as(moderator, ADMIN)<AdminApplication>(
        'GET',
        `/api/admin/v1/applications/${appId}`,
      );
      expect(back.body.suspension).toBeNull();
      expect(back.body.ownerInBeta).toBe(true);
      const [removedLog] = await db
        .select({ action: schema.staffAuditLogs.action })
        .from(schema.staffAuditLogs)
        .where(
          and(
            eq(schema.staffAuditLogs.targetType, 'user'),
            eq(schema.staffAuditLogs.targetId, BigInt(carla.id)),
            eq(schema.staffAuditLogs.action, 'bot_developer_remove'),
          ),
        )
        .limit(1);
      expect(removedLog).toBeDefined();
    });

    it('removing a bot’s avatar or name takes its application’s icon and name down too (docs/09, the 0.0.25 review)', async () => {
      const created = await asLuis<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Picto',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(created.status).toBe(201);
      const picto = created.body.application;
      const requested = await asLuis<{ uploadUrl: string; key: string }>(
        'POST',
        `/api/v1/applications/${picto.id}/icon`,
        { format: 'png', size: PNG.length },
      );
      await fetch(requested.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(PNG),
      });
      const confirmed = await asLuis<Application>('PUT', `/api/v1/applications/${picto.id}/icon`, {
        key: requested.body.key,
      });
      const iconUrl = confirmed.body.iconUrl ?? '';
      expect((await fetch(iconUrl)).status).toBe(200);

      const removed = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/users/${picto.id}/avatar/remove`,
        { reasonCode: 'hate_speech', internalNote: 'An offensive bot icon' },
      );
      expect(removed.status).toBe(201);
      // Gone from storage, from the bot and from its application, wherever it's shown.
      expect((await fetch(iconUrl)).status).toBe(404);
      const shown = await asDani<PublicApplication>('GET', `/api/v1/users/${picto.id}/application`);
      expect(shown.body.iconUrl).toBeNull();
      const [bot] = await db
        .select({ avatarUrl: schema.users.avatarUrl })
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(picto.id)))
        .limit(1);
      expect(bot?.avatarUrl).toBeNull();

      // The name: the bot's display name and its application's go back to its username.
      const renamed = await as(moderator, ADMIN)(
        'POST',
        `/api/admin/v1/users/${picto.id}/display-name/remove`,
        { reasonCode: 'offensive_name', internalNote: 'An offensive bot name' },
      );
      expect(renamed.status).toBe(201);
      const after = await asDani<PublicApplication>('GET', `/api/v1/users/${picto.id}/application`);
      expect(after.body.name).toBe(picto.bot.username);
      const portal = await asLuis<Application>('GET', `/api/v1/applications/${picto.id}`);
      expect(portal.body).toMatchObject({ name: picto.bot.username, iconUrl: null });
    });
  });

  describe('GDPR and deleting', () => {
    it('the export carries the applications and the beta’s terms, never a token', async () => {
      const response = await fetch(`${API}/api/v1/users/@me/export`, {
        headers: { ...WEB, cookie: ana.cookie },
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      const data = JSON.parse(text) as {
        botDeveloper: { termsVersion: string } | null;
        applications: { id: string; name: string }[];
      };
      expect(data.botDeveloper?.termsVersion).toBe(DEVELOPER_TERMS_VERSION);
      expect(data.applications.some((a) => a.id === lumen.id && a.name === 'Lumen Pro')).toBe(true);
      expect(text).not.toContain(lumenToken);
    });

    it('deleting one, typing its name: out of every server, token gone, a "Deleted user"', async () => {
      const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
        clientId: lumen.compatId,
        guildId: server,
        permissions: String(DiscordPermission.SEND_MESSAGES),
      });
      expect(installed.status).toBe(201);
      const wrongName = await asAna('DELETE', `/api/v1/applications/${lumen.id}`, {
        name: 'Lumen',
      });
      expect(wrongName.status).toBe(400);
      expect(
        (await asLuis('DELETE', `/api/v1/applications/${lumen.id}`, { name: 'Lumen Pro' })).status,
      ).toBe(404);

      const before = events.length;
      const deleted = await asAna('DELETE', `/api/v1/applications/${lumen.id}`, {
        name: 'lumen pro',
      });
      expect(deleted.status).toBe(204);
      expect(await installationRow(lumen.id, server)).toBeUndefined();
      expect(await memberRow(server, lumen.id)).toBeUndefined();
      expect(await roleRow(installed.body.roleId ?? '0')).toBeUndefined();
      expect(await auditRows(server, 'bot_remove', lumen.id)).not.toHaveLength(0);
      const tokens = await db
        .select()
        .from(schema.applicationTokens)
        .where(eq(schema.applicationTokens.applicationId, BigInt(lumen.id)))
        .limit(1);
      expect(tokens).toHaveLength(0);
      const [bot] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, BigInt(lumen.id)))
        .limit(1);
      expect(bot?.displayName).toBe('Deleted user');
      expect(bot?.deletedAt).toBeInstanceOf(Date);
      // U15: the description goes, the name stays (for the staff panel).
      const [row] = await db
        .select()
        .from(schema.applications)
        .where(eq(schema.applications.id, BigInt(lumen.id)))
        .limit(1);
      expect(row?.description).toBe('');
      expect(row?.name).toBe('Lumen Pro');
      expect(row?.deletedAt).toBeInstanceOf(Date);
      await waitFor(() =>
        events
          .slice(before)
          .find(
            (entry) =>
              entry.channel === 'bot:token-revoked' &&
              (entry.data as { applicationId: string }).applicationId === lumen.id,
          ),
      );
      expect((await asAna('GET', `/api/v1/applications/${lumen.id}`)).status).toBe(404);
      expect((await asAna('GET', `/api/v1/users/${lumen.id}/application`)).status).toBe(404);
    });

    it('purging an account deletes its applications and its place in the beta', async () => {
      const eve = await createUser();
      await addToBeta(eve);
      const asEve = as(eve);
      const made = await asEve<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Eve bot',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      const installed = await asAna('POST', '/api/v1/oauth2/authorize', {
        clientId: made.body.application.compatId,
        guildId: server,
        permissions: '0',
      });
      expect(installed.status).toBe(201);

      await purgeAccount(BigInt(eve.id));
      const [app] = await db
        .select()
        .from(schema.applications)
        .where(eq(schema.applications.id, BigInt(made.body.application.id)))
        .limit(1);
      expect(app?.deletedAt).toBeInstanceOf(Date);
      expect(await memberRow(server, made.body.application.id)).toBeUndefined();
      const developer = await db
        .select()
        .from(schema.botDevelopers)
        .where(eq(schema.botDevelopers.userId, BigInt(eve.id)))
        .limit(1);
      expect(developer).toHaveLength(0);
    });
  });
});
