import { and, eq, schema } from '@klang/db';
import {
  ErrorCode,
  FREE_ENTITLEMENTS,
  MAX_ROLES_PER_GUILD,
  Permission,
  has,
  type Server,
  type ImportPreview,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { ODD_CODES, startFakeDiscord, type FakeDiscord } from './discord/fake.js';
import { valkey } from './valkey.js';

/**
 * "Import from Discord" against the real API (the one in `.env`), with a fake Discord that
 * this test starts at the address in `DISCORD_API_URL` (that's how it runs in CI). Without
 * that variable pointing at the machine itself, the API would request the real Discord, and
 * it's not tested: we never depend on live Discord.
 *
 * Checks who can, that only codes are accepted (no URLs: SSRF), every way Discord can fail,
 * the cache, the plan caps, and that the created server has its channels, roles and
 * permissions, seen by someone inside with and without a role.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const DISCORD = process.env['DISCORD_API_URL'] ?? '';
const LOCAL = /^http:\/\/127\.0\.0\.1:(\d+)\/api\/v10$/.exec(DISCORD);

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface WithError {
  readonly code?: number;
}

async function createUser(registered = true): Promise<User> {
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
  if (!registered) return { cookie, id: me.id };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `d${suffix}`,
      displayName: 'Importa',
      email: `d${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in emojis.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

const SUPPORT = 'FakeTidewell';
const BOOK_CLUB = 'FakeBookClub';
const unique = (prefix: string): string =>
  `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 32);

describe.skipIf(LOCAL === null)('import from Discord', () => {
  let discord: FakeDiscord;
  let ana: User;
  let byAna: ReturnType<typeof as>;

  beforeAll(async () => {
    discord = await startFakeDiscord({ port: Number(LOCAL?.[1]) });
    // What another run left in the API's cache: here we count what reaches Discord.
    await valkey.del(`discord:template:v1:${SUPPORT}`, `discord:template:v1:${BOOK_CLUB}`);
    ana = await createUser();
    byAna = as(ana);
  });

  afterAll(async () => {
    await discord.close();
  });

  it('an anonymous user can neither look nor create', async () => {
    const anonymous = as(await createUser(false));
    expect((await anonymous('GET', `/api/v1/discord-templates/${BOOK_CLUB}`)).status).toBe(403);
    expect(
      (await anonymous('POST', `/api/v1/discord-templates/${BOOK_CLUB}/guilds`, { name: 'Nuevo' }))
        .status,
    ).toBe(403);
    const noSession = await fetch(`${API}/api/v1/discord-templates/${BOOK_CLUB}`);
    expect(noSession.status).toBe(401);
  });

  it('only accepts a code: no URLs or paths (SSRF)', async () => {
    for (const bad of [
      'abc',
      encodeURIComponent('https://evil.example/x'),
      encodeURIComponent('../../users/@me'),
      encodeURIComponent('169.254.169.254'),
      'a'.repeat(33),
      'abc-def-ghi',
    ]) {
      const response = await byAna('GET', `/api/v1/discord-templates/${bad}`);
      expect(response.status, bad).toBe(400);
      expect(response.body.code).toBe(ErrorCode.INVALID_BODY);
    }
    // None of them reached Discord.
    expect([...discord.requested.keys()]).toEqual([]);
  });

  it('a template that does not exist is 5015, and it is remembered for a minute', async () => {
    const code = unique('NoExiste');
    const first = await byAna('GET', `/api/v1/discord-templates/${code}`);
    expect(first.status).toBe(404);
    expect(first.body.code).toBe(ErrorCode.UNKNOWN_DISCORD_TEMPLATE);
    await byAna('GET', `/api/v1/discord-templates/${code}`);
    expect(discord.requested.get(code)).toBe(1);
  });

  it.each([
    ['takes longer than the deadline', ODD_CODES.slow, 502, ErrorCode.DISCORD_UNAVAILABLE],
    ['rate-limits us (429)', ODD_CODES.rateLimited, 502, ErrorCode.DISCORD_UNAVAILABLE],
    ['goes down (500)', ODD_CODES.down, 502, ErrorCode.DISCORD_UNAVAILABLE],
    ['redirects elsewhere', ODD_CODES.redirect, 502, ErrorCode.DISCORD_UNAVAILABLE],
    ['is not JSON', ODD_CODES.broken, 422, ErrorCode.INVALID_DISCORD_TEMPLATE],
    ['is not a template', ODD_CODES.badShape, 422, ErrorCode.INVALID_DISCORD_TEMPLATE],
    ['goes over 1 MB', ODD_CODES.huge, 422, ErrorCode.INVALID_DISCORD_TEMPLATE],
  ])(
    'if Discord %s, it says so without breaking anything',
    async (_, templateCode, status, code) => {
      // Each case with someone new: the attempts spend the preview's bucket.
      const who = as(await createUser());
      const start = Date.now();
      const response = await who('GET', `/api/v1/discord-templates/${templateCode}`);
      expect(response.status).toBe(status);
      expect(response.body.code).toBe(code);
      // The deadline is 5 s: we never wait for Discord longer than that.
      expect(Date.now() - start).toBeLessThan(7000);
      // And nothing is created with a broken template.
      const created = await who('POST', `/api/v1/discord-templates/${templateCode}/guilds`, {
        name: 'Roto',
      });
      expect(created.status).toBe(status);
    },
    20_000,
  );

  it('the preview says what gets created and what does not', async () => {
    const { status, body } = await byAna<ImportPreview>(
      'GET',
      `/api/v1/discord-templates/${SUPPORT}`,
    );
    expect(status).toBe(200);
    expect(body.name).toBe('Tidewell');
    expect(body.templateName).toBe('Tidewell Support');
    expect(body.roles).toHaveLength(29);
    expect(body.roles[0]?.name).toBe('Founder');
    expect(body.channels).toHaveLength(35);
    expect(body.channels.find((c) => c.name === 'feedback')?.convertedFrom).toBe('forum');
    expect(body.channels.find((c) => c.name === 'admin')?.private).toBe(true);
    expect(body.unsupportedPermissions).toContain('READ_MESSAGE_HISTORY');
    expect(body.limits).toEqual({
      maxChannels: FREE_ENTITLEMENTS.maxChannels,
      maxRoles: MAX_ROLES_PER_GUILD,
    });
    // The verification level it had on Discord (HIGH), to mention it: it is not applied.
    expect(body.discordVerificationLevel).toBe('member_age');
    // Whether or not it was already cached by the previous test: a single request to Discord.
    await byAna('GET', `/api/v1/discord-templates/${SUPPORT}`);
    expect(discord.requested.get(SUPPORT)).toBe(1);
  });

  it('creates the server with its structure, as owner, with its audit log entry', async () => {
    const { status, body } = await byAna<Server & WithError>(
      'POST',
      `/api/v1/discord-templates/${SUPPORT}/guilds`,
      { name: 'Mi Tidewell' },
    );
    expect(status).toBe(201);
    expect(body.name).toBe('Mi Tidewell');
    expect(body.ownerId).toBe(ana.id);
    const guildId = BigInt(body.id);

    const channels = await db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.guildId, guildId))
      .limit(1000);
    expect(channels).toHaveLength(35);
    const forum = channels.find((c) => c.name === 'feedback');
    const parent = channels.find((c) => c.id === forum?.parentId);
    expect(parent?.name).toBe('🔍 Testers');
    expect(channels.find((c) => c.name === 'spam-logs')?.nsfw).toBe(true);
    expect(channels.find((c) => c.name === 'suggestions')?.rateLimitPerUser).toBe(21600);

    const roles = await db
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.guildId, guildId))
      .limit(1000);
    expect(roles).toHaveLength(30);
    expect(roles.filter((r) => r.isEveryone)).toHaveLength(1);
    const founder = roles.find((r) => r.name === 'Founder');
    expect(founder?.position).toBe(29);
    // Its colour, the template's (8463871 = #8125FF).
    expect(founder?.color).toBe(8463871);

    const [guild] = await db
      .select()
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1);
    // The welcome channel is the template's: the `general` in `💬 General` (there are two).
    const chat = channels.find((c) => c.name === '💬 General');
    expect(guild?.systemChannelId).toBe(
      channels.find((c) => c.name === 'general' && c.parentId === chat?.id)?.id,
    );
    expect(guild?.memberCount).toBe(1);
    // Discord's verification level (3, HIGH) is not applied: it is born with no level, so the
    // community that moves over can write as guests; the preview says so. The raid alert,
    // on as in every new server (docs/02, raid protection).
    expect(guild?.verificationLevel).toBe('none');
    expect(guild?.raidAlerts).toBe(true);

    const [entry] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(eq(schema.auditLogs.guildId, guildId), eq(schema.auditLogs.action, 'guild_import')),
      )
      .limit(1);
    expect(entry?.actorId?.toString()).toBe(ana.id);
    expect(entry?.changes).toMatchObject({
      origin: { after: { source: 'discord', template: SUPPORT, channels: 35, roles: 29 } },
    });

    // Whoever imports sees everything, private included.
    expect(body.channels).toHaveLength(35);
  });

  it('permissions hold: whoever joins without a role does not see the private stuff; with the role, they do', async () => {
    const created = await byAna<Server>('POST', `/api/v1/discord-templates/${SUPPORT}/guilds`, {
      name: 'Tidewell con gente',
    });
    const general = created.body.channels.find((c) => c.name === 'general');
    const invite = await byAna<{ code: string }>(
      'POST',
      `/api/v1/channels/${general?.id ?? ''}/invites`,
      {},
    );
    const luis = await createUser();
    const byLuis = as(luis);
    expect((await byLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);

    const noRole = await byLuis<Server>('GET', `/api/v1/guilds/${created.body.id}`);
    const names = noRole.body.channels.map((c) => c.name);
    expect(names).toContain('general');
    expect(names).not.toContain('admin');
    expect(names).not.toContain('staff');
    // In `general` he writes; into Premium's `updates` he doesn't get.
    const inGeneral = noRole.body.channels.find((c) => c.name === 'general');
    expect(has(BigInt(inGeneral?.permissions ?? '0'), Permission.SEND_MESSAGES)).toBe(true);

    // With the staff role he sees the staff stuff.
    const staff = created.body.roles.filter((r) => r.name === 'Staff');
    expect(staff.length).toBeGreaterThan(0);
    for (const role of staff) {
      const assigned = await byAna(
        'PUT',
        `/api/v1/guilds/${created.body.id}/members/${luis.id}/roles/${role.id}`,
      );
      expect(assigned.status).toBe(204);
    }
    const withRole = await byLuis<Server>('GET', `/api/v1/guilds/${created.body.id}`);
    expect(withRole.body.channels.map((c) => c.name)).toContain('staff');
  });

  it('the template’s slowmode is stored and enforced', async () => {
    const code = unique('Lento');
    discord.setTemplate(code, {
      code,
      name: 'Lento',
      serialized_source_guild: {
        name: 'Con modo lento',
        roles: [
          {
            id: 0,
            name: '@everyone',
            permissions: '104324673',
            color: 0,
            hoist: false,
            mentionable: false,
          },
        ],
        channels: [
          {
            id: 1,
            type: 0,
            name: 'despacio',
            position: 0,
            parent_id: null,
            rate_limit_per_user: 30,
            permission_overwrites: [],
          },
        ],
      },
    });
    const created = await byAna<Server>('POST', `/api/v1/discord-templates/${code}/guilds`, {
      name: 'Con modo lento',
    });
    expect(created.status).toBe(201);
    const channel = created.body.channels.find((c) => c.name === 'despacio');
    expect(channel?.rateLimitPerUser).toBe(30);
    const route = `/api/v1/channels/${channel?.id ?? ''}/messages`;

    const invite = await byAna<{ code: string }>(
      'POST',
      `/api/v1/channels/${channel?.id ?? ''}/invites`,
      {},
    );
    const luis = await createUser();
    const byLuis = as(luis);
    expect((await byLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);

    // Luis waits: the second one, 429 with how long he has left.
    expect((await byLuis('POST', route, { content: 'uno' })).status).toBe(201);
    const second = await byLuis<WithError & { details?: { retryAfterSeconds?: number } }>(
      'POST',
      route,
      { content: 'dos' },
    );
    expect(second.status).toBe(429);
    expect(second.body.code).toBe(ErrorCode.SLOWMODE_ACTIVE);
    expect(second.body.details?.retryAfterSeconds).toBeGreaterThan(0);
    expect(second.body.details?.retryAfterSeconds).toBeLessThanOrEqual(30);

    // Ana is the owner: she doesn't wait.
    expect((await byAna('POST', route, { content: 'uno' })).status).toBe(201);
    expect((await byAna('POST', route, { content: 'dos' })).status).toBe(201);
  });

  it('respects the plan caps: creates what fits, in order', async () => {
    const code = unique('Grande');
    discord.setTemplate(code, {
      code,
      name: 'Grande',
      serialized_source_guild: {
        name: 'Servidor grande',
        roles: Array.from({ length: 150 }, (_, i) => ({
          id: i,
          name: i === 0 ? '@everyone' : `rol ${String(i)}`,
          permissions: i === 0 ? '104324673' : '0',
          color: 0,
          hoist: false,
          mentionable: false,
        })),
        channels: Array.from({ length: 260 }, (_, i) => ({
          id: i + 1,
          type: 0,
          name: `canal-${String(i + 1)}`,
          position: i,
          parent_id: null,
          permission_overwrites: [],
        })),
      },
    });

    const preview = await byAna<ImportPreview>('GET', `/api/v1/discord-templates/${code}`);
    expect(preview.body.channels).toHaveLength(FREE_ENTITLEMENTS.maxChannels);
    expect(preview.body.skipped.channels).toHaveLength(260 - FREE_ENTITLEMENTS.maxChannels);
    expect(preview.body.skipped.channels[0]?.name).toBe(
      `canal-${String(FREE_ENTITLEMENTS.maxChannels + 1)}`,
    );
    expect(preview.body.roles).toHaveLength(MAX_ROLES_PER_GUILD - 1);
    expect(preview.body.roles[0]?.name).toBe('rol 149');
    expect(preview.body.skipped.roles).toHaveLength(150 - MAX_ROLES_PER_GUILD);

    const created = await byAna<Server>('POST', `/api/v1/discord-templates/${code}/guilds`, {
      name: 'Grande',
    });
    expect(created.status).toBe(201);
    const id = BigInt(created.body.id);
    const channels = await db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.guildId, id))
      .limit(1000);
    expect(channels).toHaveLength(FREE_ENTITLEMENTS.maxChannels);
    const roles = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.guildId, id))
      .limit(1000);
    expect(roles).toHaveLength(MAX_ROLES_PER_GUILD);
    // And not one more channel is created: the server is at its cap.
    const another = await byAna('POST', `/api/v1/guilds/${created.body.id}/channels`, {
      type: 'text',
      name: 'uno-mas',
    });
    expect(another.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
  });

  it('the name is validated as when creating a server', async () => {
    for (const name of ['', 'x', 'y'.repeat(101)]) {
      const response = await byAna('POST', `/api/v1/discord-templates/${BOOK_CLUB}/guilds`, {
        name,
      });
      expect(response.status, name).toBe(400);
    }
  });

  it('the preview has its per-person limit', async () => {
    const who = as(await createUser());
    let last = 0;
    for (let i = 0; i < 21; i++) {
      last = (await who('GET', `/api/v1/discord-templates/${BOOK_CLUB}`)).status;
    }
    expect(last).toBe(429);
  });
});
