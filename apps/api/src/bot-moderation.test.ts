import { and, desc, eq, inArray, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  Permission,
  fromAnyId,
  fromTimestamp,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
  type Message,
} from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Moderation through `/api/v10` (Klang 0.0.25, U19), against the real API of the `.env`: kicking,
 * banning (and the ban list with Discord's paging), lifting bans, timeouts, nicknames, one role
 * and the whole list, and bulk delete. Every route through the same services as a person's: the
 * permission (`50013`), the hierarchy, the owner, the managed role, the no-escalation rule for
 * bots, `X-Audit-Log-Reason` in the audit log, Discord's `10007` and `10026`, both ids, and the
 * 14 days of a bulk delete measured on the compatible ids.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly body: T;
}

const compat = (id: string): string => toCompatId(BigInt(id)).toString();
const internal = (id: unknown): string => String(fromAnyId(BigInt(String(id))));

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
      username: `m${suffix}`,
      displayName: 'Moderation tester',
      email: `m${suffix}@example.com`,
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
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

/** A request as a bot library sends it, with an optional `X-Audit-Log-Reason`. */
async function call<T = Json>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  reason?: string,
): Promise<Answer<T>> {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
      ...(reason === undefined ? {} : { 'x-audit-log-reason': reason }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

const MOD_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY |
  DiscordPermission.KICK_MEMBERS |
  DiscordPermission.BAN_MEMBERS |
  DiscordPermission.MODERATE_MEMBERS |
  DiscordPermission.MANAGE_ROLES |
  DiscordPermission.MANAGE_MESSAGES |
  DiscordPermission.MANAGE_NICKNAMES;

const BASIC_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY;

describe('/api/v10, moderation', () => {
  let ana: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let invite: string;
  let modId: string;
  let mod: string;
  let modRole: string;
  let weak: string;
  let weakId: string;
  let weakRole: string;
  /** No permissions, below the bot. */
  let low: string;
  /** Above the bot. */
  let high: string;
  /** Below the bot, with `MANAGE_GUILD`, which the bot doesn't have. */
  let powerful: string;
  const people: User[] = [];

  async function newMember(): Promise<User> {
    const user = await createUser();
    expect((await as(user)('POST', `/api/v1/invites/${invite}`)).status).toBe(200);
    people.push(user);
    return user;
  }

  async function clearLimits(): Promise<void> {
    const keys = [
      ...(await valkey.keys(`rl:*${modId}*`)),
      ...(await valkey.keys(`rl:*${weakId}*`)),
      ...(await valkey.keys('rl:bot-*')),
      `rl:global:${ana.id}`,
      `rl:message:${general}:${ana.id}`,
    ];
    if (keys.length > 0) await valkey.del(...keys);
  }

  async function lastAudit(action: string, targetId: string) {
    const [row] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.guildId, BigInt(server)),
          eq(schema.auditLogs.action, action as 'member_kick'),
          eq(schema.auditLogs.targetId, BigInt(targetId)),
        ),
      )
      .orderBy(desc(schema.auditLogs.id))
      .limit(1);
    return row;
  }

  async function createBot(name: string, permissions: bigint) {
    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name,
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: permissions.toString(),
    });
    expect(installed.status).toBe(201);
    return {
      id: created.body.application.id,
      token: created.body.token,
      role: installed.body.roleId ?? '',
    };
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
      { name: 'Moderation playground' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    invite = (await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {})).body
      .code;

    const modBot = await createBot('Guard', MOD_PERMISSIONS);
    [modId, mod, modRole] = [modBot.id, modBot.token, modBot.role];
    const weakBot = await createBot('Weakling', BASIC_PERMISSIONS);
    [weakId, weak, weakRole] = [weakBot.id, weakBot.token, weakBot.role];

    const role = async (name: string, permissions = 0n) =>
      (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
          name,
          permissions: permissions.toString(),
        })
      ).body.id;
    low = await role('Low');
    powerful = await role('Powerful', Permission.MANAGE_GUILD);
    high = await role('High');
    // From the bottom: the weak bot, Low, Powerful, the guard, High.
    const reordered = await asAna('PATCH', `/api/v1/guilds/${server}/roles`, {
      items: [
        { id: weakRole, position: 1 },
        { id: low, position: 2 },
        { id: powerful, position: 3 },
        { id: modRole, position: 4 },
        { id: high, position: 5 },
      ],
    });
    expect(reordered.status).toBe(204);
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    await clearLimits();
    await sql.end();
    valkey.disconnect();
  });

  describe('kicking', () => {
    it('with KICK_MEMBERS: 204, the member goes, and the reason (URL-encoded) reaches the audit log', async () => {
      const luis = await newMember();
      const kicked = await call(
        mod,
        'DELETE',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        undefined,
        encodeURIComponent('Spam en #general · ñ'),
      );
      expect(kicked.status).toBe(204);
      const member = await call(mod, 'GET', `/guilds/${compat(server)}/members/${compat(luis.id)}`);
      expect(member.body).toEqual({ code: 10007, message: 'Unknown Member' });
      const audit = await lastAudit('member_kick', luis.id);
      expect(audit?.actorId?.toString()).toBe(modId);
      expect(audit?.changes).toEqual({ reason: { before: null, after: 'Spam en #general · ñ' } });
    });

    it('internal ids work too; without a reason, no reason in the audit log', async () => {
      const luis = await newMember();
      expect((await call(mod, 'DELETE', `/guilds/${server}/members/${luis.id}`)).status).toBe(204);
      expect((await lastAudit('member_kick', luis.id))?.changes).toBeNull();
    });

    it('without KICK_MEMBERS, over the owner, over someone above or itself: 50013', async () => {
      const luis = await newMember();
      const missing = await call(
        weak,
        'DELETE',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
      );
      expect(missing.status).toBe(403);
      expect(missing.body).toMatchObject({ code: 50013 });
      for (const target of [ana.id, modId]) {
        const refused = await call(
          mod,
          'DELETE',
          `/guilds/${compat(server)}/members/${compat(target)}`,
        );
        expect(refused.body, target).toMatchObject({ code: 50013 });
      }
      expect(
        (await asAna('PUT', `/api/v1/guilds/${server}/members/${luis.id}/roles/${high}`)).status,
      ).toBe(204);
      const above = await call(
        mod,
        'DELETE',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
      );
      expect(above.body).toMatchObject({ code: 50013 });
    });

    it('someone not in the server: 10007; a server the bot isn’t in: 10004', async () => {
      const outsider = await createUser();
      const unknown = await call(
        mod,
        'DELETE',
        `/guilds/${compat(server)}/members/${compat(outsider.id)}`,
      );
      expect(unknown.status).toBe(404);
      expect(unknown.body).toEqual({ code: 10007, message: 'Unknown Member' });
      const other = await as(outsider)<{ id: string }>('POST', '/api/v1/guilds', { name: 'Other' });
      const elsewhere = await call(
        mod,
        'DELETE',
        `/guilds/${compat(other.body.id)}/members/${compat(outsider.id)}`,
      );
      expect(elsewhere.body).toMatchObject({ code: 10004 });
    });

    it('kicking another bot takes its installation and managed role away, as removing it', async () => {
      const extra = await createBot('Leaver', BASIC_PERMISSIONS);
      expect(
        (await call(mod, 'DELETE', `/guilds/${compat(server)}/members/${compat(extra.id)}`)).status,
      ).toBe(204);
      const [installation] = await db
        .select()
        .from(schema.applicationInstallations)
        .where(eq(schema.applicationInstallations.applicationId, BigInt(extra.id)))
        .limit(1);
      expect(installation).toBeUndefined();
    });
  });

  describe('bans', () => {
    it('ban, read it, list it and lift it, with the reasons in the audit log and GUILD_BAN_ADD to the bot with the user', async () => {
      const luis = await newMember();
      const subscriber = valkey.duplicate();
      const heard: { event: string; data: Json }[] = [];
      await subscriber.subscribe(`user:${modId}`);
      subscriber.on('message', (_channel: string, raw: string) => {
        heard.push(JSON.parse(raw) as { event: string; data: Json });
      });
      try {
        const banned = await call(
          mod,
          'PUT',
          `/guilds/${compat(server)}/bans/${compat(luis.id)}`,
          { delete_message_seconds: 3600 },
          encodeURIComponent('Raid'),
        );
        expect(banned.status).toBe(204);
        const [row] = await db
          .select()
          .from(schema.bans)
          .where(
            and(eq(schema.bans.guildId, BigInt(server)), eq(schema.bans.userId, BigInt(luis.id))),
          )
          .limit(1);
        expect(row?.reason).toBe('Raid');
        expect(row?.moderatorId?.toString()).toBe(modId);
        expect(row?.expiresAt).toBeNull();
        expect((await lastAudit('member_ban', luis.id))?.changes).toEqual({
          reason: { before: null, after: 'Raid' },
        });

        const one = await call(mod, 'GET', `/guilds/${compat(server)}/bans/${compat(luis.id)}`);
        expect(one.status).toBe(200);
        expect(one.body).toMatchObject({
          reason: 'Raid',
          user: { id: compat(luis.id), discriminator: '0' },
        });

        await expect
          .poll(() => heard.find((m) => m.event === 'GUILD_BAN_ADD'))
          .toMatchObject({ data: { guildId: server, userId: luis.id, user: { id: luis.id } } });

        // The person can't come back while banned.
        expect((await as(luis)('POST', `/api/v1/invites/${invite}`)).status).toBe(403);

        const lifted = await call(
          mod,
          'DELETE',
          `/guilds/${compat(server)}/bans/${compat(luis.id)}`,
          undefined,
          'Second chance',
        );
        expect(lifted.status).toBe(204);
        expect((await lastAudit('member_unban', luis.id))?.changes).toEqual({
          reason: { before: null, after: 'Second chance' },
        });
        await expect
          .poll(() => heard.find((m) => m.event === 'GUILD_BAN_REMOVE'))
          .toMatchObject({ data: { userId: luis.id, user: { id: luis.id } } });

        const again = await call(
          mod,
          'DELETE',
          `/guilds/${compat(server)}/bans/${compat(luis.id)}`,
        );
        expect(again.status).toBe(404);
        expect(again.body).toEqual({ code: 10026, message: 'Unknown Ban' });
        const none = await call(mod, 'GET', `/guilds/${compat(server)}/bans/${compat(luis.id)}`);
        expect(none.body).toEqual({ code: 10026, message: 'Unknown Ban' });
      } finally {
        await subscriber.quit();
      }
    });

    it('the list pages by user id like Discord’s: limit, after and before, ascending', async () => {
      const banned: string[] = [];
      for (let i = 0; i < 4; i++) {
        const user = await newMember();
        expect(
          (await call(mod, 'PUT', `/guilds/${compat(server)}/bans/${compat(user.id)}`)).status,
        ).toBe(204);
        banned.push(compat(user.id));
      }
      banned.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
      const all = await call<{ user: { id: string }; reason: string | null }[]>(
        mod,
        'GET',
        `/guilds/${compat(server)}/bans`,
      );
      expect(all.status).toBe(200);
      const ids = all.body.map((ban) => ban.user.id);
      expect(ids).toEqual([...ids].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)));
      for (const id of banned) expect(ids).toContain(id);

      const firstTwo = await call<{ user: { id: string } }[]>(
        mod,
        'GET',
        `/guilds/${compat(server)}/bans?limit=2&after=${banned[0] ?? ''}`,
      );
      expect(firstTwo.body.map((ban) => ban.user.id)).toEqual(
        ids.filter((id) => BigInt(id) > BigInt(banned[0] ?? '0')).slice(0, 2),
      );
      const below = await call<{ user: { id: string } }[]>(
        mod,
        'GET',
        `/guilds/${compat(server)}/bans?limit=2&before=${banned[3] ?? ''}`,
      );
      const expected = ids.filter((id) => BigInt(id) < BigInt(banned[3] ?? '0')).slice(-2);
      expect(below.body.map((ban) => ban.user.id)).toEqual(expected);
      expect((await call(mod, 'GET', `/guilds/${compat(server)}/bans?limit=0`)).body).toMatchObject(
        {
          code: 50035,
        },
      );
    });

    it('without BAN_MEMBERS (50013), over the owner (50013), someone not inside (10007) and a bad body (50035)', async () => {
      const luis = await newMember();
      expect(
        (await call(weak, 'PUT', `/guilds/${compat(server)}/bans/${compat(luis.id)}`)).body,
      ).toMatchObject({ code: 50013 });
      expect((await call(weak, 'GET', `/guilds/${compat(server)}/bans`)).body).toMatchObject({
        code: 50013,
      });
      expect(
        (await call(weak, 'DELETE', `/guilds/${compat(server)}/bans/${compat(luis.id)}`)).body,
      ).toMatchObject({ code: 50013 });
      expect(
        (await call(mod, 'PUT', `/guilds/${compat(server)}/bans/${compat(ana.id)}`)).body,
      ).toMatchObject({ code: 50013 });
      const outsider = await createUser();
      expect(
        (await call(mod, 'PUT', `/guilds/${compat(server)}/bans/${compat(outsider.id)}`)).body,
      ).toEqual({
        code: 10007,
        message: 'Unknown Member',
      });
      const tooLong = await call(mod, 'PUT', `/guilds/${compat(server)}/bans/${compat(luis.id)}`, {
        delete_message_seconds: 700_000,
      });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body).toMatchObject({ code: 50035, errors: { delete_message_seconds: {} } });
    });
  });

  describe('changing a member', () => {
    it('a timeout until a date, the reason, the member back; lifting it with null', async () => {
      const luis = await newMember();
      const until = new Date(Date.now() + 10 * 60_000).toISOString();
      const timed = await call(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        { communication_disabled_until: until },
        'Calm down',
      );
      expect(timed.status).toBe(200);
      expect(timed.body).toMatchObject({ user: { id: compat(luis.id) } });
      expect(Date.parse(String(timed.body['communication_disabled_until']))).toBe(
        Date.parse(until),
      );
      const audit = await lastAudit('member_timeout', luis.id);
      expect(audit?.actorId?.toString()).toBe(modId);
      expect(audit?.changes).toMatchObject({ reason: { before: null, after: 'Calm down' } });
      // Timed out, they can't write.
      const sent = await as(luis)('POST', `/api/v1/channels/${general}/messages`, {
        content: 'hey',
      });
      expect(sent.status).toBe(403);

      const lifted = await call(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        {
          communication_disabled_until: null,
        },
      );
      expect(lifted.status).toBe(200);
      expect(lifted.body['communication_disabled_until']).toBeNull();
    });

    it('more than 28 days is 50035; the owner or without MODERATE_MEMBERS, 50013; voice, 50035', async () => {
      const luis = await newMember();
      const far = new Date(Date.now() + 29 * 86_400_000).toISOString();
      const tooFar = await call(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        {
          communication_disabled_until: far,
        },
      );
      expect(tooFar.body).toMatchObject({
        code: 50035,
        errors: { communication_disabled_until: {} },
      });
      const soon = new Date(Date.now() + 60_000).toISOString();
      expect(
        (
          await call(mod, 'PATCH', `/guilds/${compat(server)}/members/${compat(ana.id)}`, {
            communication_disabled_until: soon,
          })
        ).body,
      ).toMatchObject({ code: 50013 });
      expect(
        (
          await call(weak, 'PATCH', `/guilds/${compat(server)}/members/${compat(luis.id)}`, {
            communication_disabled_until: soon,
          })
        ).body,
      ).toMatchObject({ code: 50013 });
      expect(
        (
          await call(mod, 'PATCH', `/guilds/${compat(server)}/members/${compat(luis.id)}`, {
            mute: true,
          })
        ).body,
      ).toMatchObject({ code: 50035, errors: { mute: {} } });
      expect(
        (
          await call(mod, 'PATCH', `/guilds/${compat(server)}/members/${compat(luis.id)}`, {
            channel_id: null,
          })
        ).body,
      ).toMatchObject({ code: 50035, errors: { channel_id: {} } });
    });

    it('the nickname: someone’s with MANAGE_NICKNAMES, its own at @me', async () => {
      const luis = await newMember();
      const named = await call(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        {
          nick: 'Luisito',
        },
      );
      expect(named.status).toBe(200);
      expect(named.body['nick']).toBe('Luisito');
      const own = await call(mod, 'PATCH', `/guilds/${compat(server)}/members/@me`, {
        nick: 'Guardia',
      });
      expect(own.status).toBe(200);
      expect(own.body).toMatchObject({ nick: 'Guardia', user: { id: compat(modId) } });
      const cleared = await call(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        { nick: '' },
      );
      expect(cleared.body['nick']).toBeNull();
      expect(
        (
          await call(weak, 'PATCH', `/guilds/${compat(server)}/members/${compat(luis.id)}`, {
            nick: 'x',
          })
        ).body,
      ).toMatchObject({ code: 50013 });
    });

    it('the whole list of roles: added and taken in one go, each checked; @everyone left out', async () => {
      const luis = await newMember();
      const set = await call<{ roles: string[] }>(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        { roles: [compat(low), compat(server)] },
        'Welcome',
      );
      expect(set.status).toBe(200);
      expect(set.body.roles).toEqual([compat(low)]);
      expect((await lastAudit('member_role_update', luis.id))?.changes).toEqual({
        role: { before: null, after: low },
        reason: { before: null, after: 'Welcome' },
      });
      const above = await call(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        {
          roles: [compat(low), compat(high)],
        },
      );
      expect(above.body).toMatchObject({ code: 50013 });
      const emptied = await call<{ roles: string[] }>(
        mod,
        'PATCH',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
        {
          roles: [],
        },
      );
      expect(emptied.body.roles).toEqual([]);
    });
  });

  describe('one role', () => {
    it('give and take a role below the bot: 204, the reason in the audit log', async () => {
      const luis = await newMember();
      const given = await call(
        mod,
        'PUT',
        `/guilds/${compat(server)}/members/${compat(luis.id)}/roles/${compat(low)}`,
        undefined,
        'Auto role',
      );
      expect(given.status).toBe(204);
      const member = await call<{ roles: string[] }>(
        mod,
        'GET',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
      );
      expect(member.body.roles).toEqual([compat(low)]);
      expect((await lastAudit('member_role_update', luis.id))?.changes).toEqual({
        role: { before: null, after: low },
        reason: { before: null, after: 'Auto role' },
      });
      expect(
        (
          await call(
            mod,
            'DELETE',
            `/guilds/${compat(server)}/members/${compat(luis.id)}/roles/${compat(low)}`,
          )
        ).status,
      ).toBe(204);
      const after = await call<{ roles: string[] }>(
        mod,
        'GET',
        `/guilds/${compat(server)}/members/${compat(luis.id)}`,
      );
      expect(after.body.roles).toEqual([]);
    });

    it('a role above the bot, without MANAGE_ROLES, or with a permission the bot lacks: 50013', async () => {
      const luis = await newMember();
      const path = (role: string) =>
        `/guilds/${compat(server)}/members/${compat(luis.id)}/roles/${compat(role)}`;
      expect((await call(mod, 'PUT', path(high))).body).toMatchObject({ code: 50013 });
      expect((await call(weak, 'PUT', path(low))).body).toMatchObject({ code: 50013 });
      // No escalation: Powerful is below the bot but carries MANAGE_GUILD, which the bot hasn't.
      const escalation = await call(mod, 'PUT', path(powerful));
      expect(escalation.status).toBe(403);
      expect(escalation.body).toMatchObject({ code: 50013 });
      const [row] = await db
        .select()
        .from(schema.memberRoles)
        .where(
          and(
            eq(schema.memberRoles.userId, BigInt(luis.id)),
            eq(schema.memberRoles.roleId, BigInt(powerful)),
          ),
        )
        .limit(1);
      expect(row).toBeUndefined();
      // Taking it away isn't escalating.
      expect(
        (await asAna('PUT', `/api/v1/guilds/${server}/members/${luis.id}/roles/${powerful}`))
          .status,
      ).toBe(204);
      expect((await call(mod, 'DELETE', path(powerful))).status).toBe(204);
    });

    it('a managed role is nobody else’s (50035); an unknown role, 10011; someone not inside, 10007', async () => {
      const luis = await newMember();
      const managed = await call(
        mod,
        'PUT',
        `/guilds/${compat(server)}/members/${compat(luis.id)}/roles/${compat(weakRole)}`,
      );
      expect(managed.status).toBe(400);
      expect(managed.body).toMatchObject({ code: 50035 });
      const unknown = await call(
        mod,
        'PUT',
        `/guilds/${compat(server)}/members/${compat(luis.id)}/roles/${compat(general)}`,
      );
      expect(unknown.body).toMatchObject({ code: 10011 });
      const outsider = await createUser();
      const notInside = await call(
        mod,
        'PUT',
        `/guilds/${compat(server)}/members/${compat(outsider.id)}/roles/${compat(low)}`,
      );
      expect(notInside.body).toEqual({ code: 10007, message: 'Unknown Member' });
      // The bot's own managed role can't be taken from it either.
      const own = await call(
        mod,
        'DELETE',
        `/guilds/${compat(server)}/members/${compat(modId)}/roles/${compat(modRole)}`,
      );
      expect(own.body).toMatchObject({ code: 50035 });
    });
  });

  describe('bulk delete', () => {
    async function post(who: User, content: string): Promise<string> {
      const sent = await as(who)<Message>('POST', `/api/v1/channels/${general}/messages`, {
        content,
      });
      expect(sent.status).toBe(201);
      return sent.body.id;
    }

    it('2-100 ids: tombstones in one go, one MESSAGE_DELETE_BULK, and what isn’t there is skipped', async () => {
      const luis = await newMember();
      const ids = [await post(luis, 'one'), await post(luis, 'two'), await post(ana, 'three')];
      const subscriber = valkey.duplicate();
      const heard: { event: string; data: Json }[] = [];
      await subscriber.subscribe(`guild:${server}`);
      subscriber.on('message', (_channel: string, raw: string) => {
        heard.push(JSON.parse(raw) as { event: string; data: Json });
      });
      try {
        const deleted = await call(
          mod,
          'POST',
          `/channels/${compat(general)}/messages/bulk-delete`,
          {
            // Compatible and internal ids, a repeated one and one that isn't a message here.
            messages: [compat(ids[0] ?? ''), ids[1], compat(ids[1] ?? ''), compat(server)],
          },
        );
        expect(deleted.status).toBe(204);
        await expect
          .poll(() => heard.find((m) => m.event === 'MESSAGE_DELETE_BULK'))
          .toMatchObject({ data: { ids: [ids[0], ids[1]], channelId: general, guildId: server } });
      } finally {
        await subscriber.quit();
      }
      const rows = await db
        .select({
          id: schema.messages.id,
          deletedAt: schema.messages.deletedAt,
          content: schema.messages.content,
        })
        .from(schema.messages)
        .where(
          inArray(
            schema.messages.id,
            ids.map((id) => BigInt(id)),
          ),
        )
        .limit(3);
      const byId = new Map(rows.map((row) => [row.id.toString(), row]));
      expect(byId.get(ids[0] ?? '')?.deletedAt).not.toBeNull();
      expect(byId.get(ids[0] ?? '')?.content).toBe('');
      expect(byId.get(ids[1] ?? '')?.deletedAt).not.toBeNull();
      expect(byId.get(ids[2] ?? '')?.deletedAt).toBeNull();
      const page = await call<{ id: string }[]>(
        mod,
        'GET',
        `/channels/${compat(general)}/messages?limit=10`,
      );
      expect(page.body.map((m) => internal(m.id))).not.toContain(ids[0]);
      // Already deleted: nothing to do, still 204.
      expect(
        (
          await call(mod, 'POST', `/channels/${compat(general)}/messages/bulk-delete`, {
            messages: [compat(ids[0] ?? ''), compat(ids[1] ?? '')],
          })
        ).status,
      ).toBe(204);
    });

    it('fewer than 2 or more than 100: 50035; one older than 14 days by its compatible id: 50034', async () => {
      const id = await post(ana, 'recent');
      const one = await call(mod, 'POST', `/channels/${compat(general)}/messages/bulk-delete`, {
        messages: [compat(id)],
      });
      expect(one.body).toMatchObject({ code: 50035, errors: { messages: {} } });
      const many = Array.from({ length: 101 }, (_, i) =>
        compat((BigInt(id) - BigInt(i + 1)).toString()),
      );
      expect(
        (
          await call(mod, 'POST', `/channels/${compat(general)}/messages/bulk-delete`, {
            messages: many,
          })
        ).body,
      ).toMatchObject({ code: 50035 });
      // An id of 15 days ago on the timeline a bot sees (Discord's epoch, the compatible id).
      const old = toCompatId(fromTimestamp(Date.now() - 15 * 86_400_000)).toString();
      const tooOld = await call(mod, 'POST', `/channels/${compat(general)}/messages/bulk-delete`, {
        messages: [compat(id), old],
      });
      expect(tooOld.status).toBe(400);
      expect(tooOld.body).toMatchObject({ code: 50034 });
      // Thirteen days ago is fine.
      const recent = toCompatId(fromTimestamp(Date.now() - 13 * 86_400_000)).toString();
      expect(
        (
          await call(mod, 'POST', `/channels/${compat(general)}/messages/bulk-delete`, {
            messages: [compat(id), recent],
          })
        ).status,
      ).toBe(204);
    });

    it('without MANAGE_MESSAGES in the channel: 50013, and nothing is deleted', async () => {
      const ids = [await post(ana, 'keep one'), await post(ana, 'keep two')];
      const refused = await call(
        weak,
        'POST',
        `/channels/${compat(general)}/messages/bulk-delete`,
        {
          messages: ids.map(compat),
        },
      );
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 50013 });
      const rows = await db
        .select({ deletedAt: schema.messages.deletedAt })
        .from(schema.messages)
        .where(
          inArray(
            schema.messages.id,
            ids.map((id) => BigInt(id)),
          ),
        )
        .limit(2);
      expect(rows.every((row) => row.deletedAt === null)).toBe(true);
    });
  });
});
