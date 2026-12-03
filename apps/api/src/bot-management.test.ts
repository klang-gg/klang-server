import { AUDIT_UNMAPPED_ACTIONS, MAPPED_AUDIT_ACTIONS } from '@klang/bot-api';
import { and, desc, eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  Permission,
  fromAnyId,
  fromTimestamp,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
} from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Managing a server through `/api/v10` (Klang 0.0.26, U19), against the real API of the `.env`:
 * channels and their overwrites. Every route through the same services as a person's: the
 * permission (`50013`), the hierarchy, the no-escalation rule, `X-Audit-Log-Reason` in the audit
 * log, both ids in and the compatible ones out, Discord's bits kept (`compat_*`), Discord's
 * errors, and the rebuilt views a person's gateway gets (`perms:invalidate`).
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
      username: `g${suffix}`,
      displayName: 'Management tester',
      email: `g${suffix}@example.com`,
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

const MANAGER_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY |
  DiscordPermission.MANAGE_CHANNELS |
  DiscordPermission.MANAGE_ROLES |
  DiscordPermission.CREATE_INSTANT_INVITE |
  DiscordPermission.MANAGE_GUILD |
  DiscordPermission.VIEW_AUDIT_LOG |
  DiscordPermission.MANAGE_THREADS |
  DiscordPermission.CREATE_PUBLIC_THREADS |
  DiscordPermission.SEND_MESSAGES_IN_THREADS;

const BASIC_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY;

interface ApiChannel {
  id: string;
  type: number;
  name: string;
  guild_id: string;
  parent_id?: string | null;
  topic?: string | null;
  position: number;
  rate_limit_per_user?: number;
  user_limit?: number;
  nsfw: boolean;
  permission_overwrites: { id: string; type: number; allow: string; deny: string }[];
}

describe('/api/v10, managing a server', () => {
  let ana: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let invite: string;
  let managerId: string;
  let manager: string;
  let managerRole: string;
  let weak: string;
  let weakId: string;
  /** Below the manager bot. */
  let low: string;
  /** Above the manager bot. */
  let high: string;
  const people: User[] = [];

  async function newMember(): Promise<User> {
    const user = await createUser();
    expect((await as(user)('POST', `/api/v1/invites/${invite}`)).status).toBe(200);
    people.push(user);
    return user;
  }

  async function clearLimits(): Promise<void> {
    const keys = [
      ...(await valkey.keys(`rl:*${managerId}*`)),
      ...(await valkey.keys(`rl:*${weakId}*`)),
      ...(await valkey.keys(`rl:*${server}*`)),
      ...(await valkey.keys('rl:bot-*')),
      `rl:global:${ana.id}`,
    ];
    if (keys.length > 0) await valkey.del(...keys);
  }

  async function lastAudit(action: string, targetId?: string) {
    const [row] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.guildId, BigInt(server)),
          eq(schema.auditLogs.action, action as 'channel_create'),
          targetId === undefined ? undefined : eq(schema.auditLogs.targetId, BigInt(targetId)),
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

  /** Listens to `perms:invalidate`, which makes every gateway rebuild the server's views. */
  async function listenInvalidations(): Promise<{ heard: Json[]; stop: () => Promise<void> }> {
    const subscriber = valkey.duplicate();
    const heard: Json[] = [];
    await subscriber.subscribe('perms:invalidate');
    subscriber.on('message', (_channel: string, raw: string) => {
      heard.push(JSON.parse(raw) as Json);
    });
    return {
      heard,
      stop: async () => {
        await subscriber.quit();
      },
    };
  }

  /** The channels Ana's view of the server has (what her gateway rebuilds). */
  async function anaSees(): Promise<string[]> {
    const view = await asAna<{ channels: { id: string }[] }>('GET', `/api/v1/guilds/${server}`);
    return view.body.channels.map((channel) => channel.id);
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
      { name: 'Management playground' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    invite = (await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {})).body
      .code;

    const managerBot = await createBot('Steward', MANAGER_PERMISSIONS);
    [managerId, manager, managerRole] = [managerBot.id, managerBot.token, managerBot.role];
    const weakBot = await createBot('Bystander', BASIC_PERMISSIONS);
    [weakId, weak] = [weakBot.id, weakBot.token];

    const role = async (name: string, permissions = 0n) =>
      (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
          name,
          permissions: permissions.toString(),
        })
      ).body.id;
    low = await role('Low');
    high = await role('High');
    // From the bottom: the weak bot's, Low, the manager's, High.
    const reordered = await asAna('PATCH', `/api/v1/guilds/${server}/roles`, {
      items: [
        { id: weakBot.role, position: 1 },
        { id: low, position: 2 },
        { id: managerRole, position: 3 },
        { id: high, position: 4 },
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

  describe('channels', () => {
    it('creates a text channel: 201 in Discord’s shape, the reason in the audit log, and people’s views rebuilt', async () => {
      const listening = await listenInvalidations();
      let created: Answer<ApiChannel>;
      try {
        created = await call<ApiChannel>(
          manager,
          'POST',
          `/guilds/${compat(server)}/channels`,
          { name: 'Bot Corner', topic: 'Made by a bot', rate_limit_per_user: 5, nsfw: false },
          encodeURIComponent('Setting up · ñ'),
        );
        expect(created.status).toBe(201);
        await expect
          .poll(() => listening.heard.some((notice) => notice['guildId'] === server))
          .toBe(true);
      } finally {
        await listening.stop();
      }
      expect(created.body).toMatchObject({
        type: 0,
        name: 'bot-corner',
        topic: 'Made by a bot',
        guild_id: compat(server),
        rate_limit_per_user: 5,
        parent_id: null,
      });
      const id = internal(created.body.id);
      expect(compat(id)).toBe(created.body.id);
      expect(await anaSees()).toContain(id);
      const audit = await lastAudit('channel_create', id);
      expect(audit?.actorId?.toString()).toBe(managerId);
      expect(audit?.changes).toEqual({ reason: { before: null, after: 'Setting up · ñ' } });
    });

    it('voice and categories, with a user limit and a parent; types Klang lacks are a 50035', async () => {
      const category = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'Bots',
        type: 4,
      });
      expect(category.status).toBe(201);
      expect(category.body).toMatchObject({ type: 4, name: 'Bots', parent_id: null });
      const voice = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'Lounge',
        type: 2,
        user_limit: 4,
        bitrate: 96_000,
        parent_id: category.body.id,
      });
      expect(voice.status).toBe(201);
      expect(voice.body).toMatchObject({
        type: 2,
        name: 'Lounge',
        user_limit: 4,
        parent_id: category.body.id,
      });

      for (const type of [5, 13, 15]) {
        const refused = await call(manager, 'POST', `/guilds/${server}/channels`, {
          name: 'nope',
          type,
        });
        expect(refused.status, String(type)).toBe(400);
        expect(refused.body).toMatchObject({ code: 50035, errors: { type: {} } });
      }
      const nameless = await call(manager, 'POST', `/guilds/${server}/channels`, {});
      expect(nameless.body).toMatchObject({ code: 50035, errors: { name: {} } });
    });

    it('a private channel with its overwrites, written with it: people without the role don’t see it', async () => {
      const luis = await newMember();
      const created = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'staff',
        permission_overwrites: [
          // @everyone, by the guild's id; and a role with a bit Klang doesn't have (TTS).
          { id: compat(server), type: 0, deny: DiscordPermission.VIEW_CHANNEL.toString() },
          {
            id: compat(low),
            type: 0,
            allow: (
              DiscordPermission.VIEW_CHANNEL | DiscordPermission.SEND_TTS_MESSAGES
            ).toString(),
          },
        ],
      });
      expect(created.status).toBe(201);
      const id = created.body.id;
      // The bot itself has no role that sees it any more, as in Discord: `10003`.
      const hidden = await call(manager, 'GET', `/channels/${id}`);
      expect(hidden.body).toMatchObject({ code: 10003 });
      const everyone = created.body.permission_overwrites.find((ow) => ow.id === compat(server));
      expect(everyone).toEqual({
        id: compat(server),
        type: 0,
        allow: '0',
        deny: DiscordPermission.VIEW_CHANNEL.toString(),
      });
      // What it wrote, it reads back the same: the TTS bit is kept in `compat_allow`.
      const lowOverwrite = created.body.permission_overwrites.find((ow) => ow.id === compat(low));
      expect(lowOverwrite?.allow).toBe(
        (DiscordPermission.VIEW_CHANNEL | DiscordPermission.SEND_TTS_MESSAGES).toString(),
      );
      const view = await as(luis)<{ channels: { id: string }[] }>(
        'GET',
        `/api/v1/guilds/${server}`,
      );
      expect(view.body.channels.map((c) => compat(c.id))).not.toContain(id);
    });

    it('overwrites on creation follow the person’s rules: MANAGE_ROLES, no escalation, the hierarchy', async () => {
      const escalating = await call(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'escalate',
        permission_overwrites: [
          { id: compat(low), type: 0, allow: DiscordPermission.ADMINISTRATOR.toString() },
        ],
      });
      expect(escalating.status).toBe(403);
      expect(escalating.body).toMatchObject({ code: 50013 });
      const above = await call(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'above',
        permission_overwrites: [
          { id: compat(high), type: 0, deny: DiscordPermission.SEND_MESSAGES.toString() },
        ],
      });
      expect(above.body).toMatchObject({ code: 50013 });
      // None of them was created half-way.
      const list = await call<ApiChannel[]>(manager, 'GET', `/guilds/${server}/channels`);
      expect(list.body.map((c) => c.name)).not.toContain('escalate');
      expect(list.body.map((c) => c.name)).not.toContain('above');
    });

    it('without MANAGE_CHANNELS: 50013; a server it isn’t in: 10004', async () => {
      const refused = await call(weak, 'POST', `/guilds/${server}/channels`, { name: 'x' });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 50013 });
      const outsider = await createUser();
      const other = await as(outsider)<{ id: string }>('POST', '/api/v1/guilds', { name: 'Other' });
      const elsewhere = await call(manager, 'POST', `/guilds/${other.body.id}/channels`, {
        name: 'x',
      });
      expect(elsewhere.status).toBe(404);
      expect(elsewhere.body).toMatchObject({ code: 10004 });
    });

    it('PATCH: name, topic, slowmode and position, with the reason; a type change is a 50035', async () => {
      const created = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'to-edit',
      });
      const id = created.body.id;
      const edited = await call<ApiChannel>(
        manager,
        'PATCH',
        `/channels/${id}`,
        { name: 'Edited Name', topic: 'New topic', rate_limit_per_user: 30, position: 0 },
        'Tidy up',
      );
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({
        id,
        name: 'edited-name',
        topic: 'New topic',
        rate_limit_per_user: 30,
        position: 0,
      });
      const internalId = internal(id);
      const audit = await lastAudit('channel_update', internalId);
      expect(audit?.changes).toMatchObject({
        reason: { before: null, after: 'Tidy up' },
        fields: { before: null, after: { name: 'Edited Name', topic: 'New topic' } },
      });

      const converted = await call(manager, 'PATCH', `/channels/${id}`, { type: 2 });
      expect(converted.status).toBe(400);
      expect(converted.body).toMatchObject({ code: 50035, errors: { type: {} } });
      const weakly = await call(weak, 'PATCH', `/channels/${id}`, { name: 'nope' });
      expect(weakly.body).toMatchObject({ code: 50013 });
    });

    it('PATCH with permission_overwrites replaces them all, checked whole first', async () => {
      const created = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'replaced',
        permission_overwrites: [
          { id: compat(low), type: 0, deny: DiscordPermission.SEND_MESSAGES.toString() },
        ],
      });
      const id = created.body.id;
      const replaced = await call<ApiChannel>(manager, 'PATCH', `/channels/${id}`, {
        permission_overwrites: [
          { id: server, type: 'role', deny: DiscordPermission.ADD_REACTIONS.toString() },
        ],
      });
      expect(replaced.status).toBe(200);
      expect(replaced.body.permission_overwrites).toEqual([
        {
          id: compat(server),
          type: 0,
          allow: '0',
          deny: DiscordPermission.ADD_REACTIONS.toString(),
        },
      ]);
      // One for a role above it: nothing changes.
      const refused = await call(manager, 'PATCH', `/channels/${id}`, {
        name: 'renamed-anyway',
        permission_overwrites: [
          { id: compat(high), type: 0, deny: DiscordPermission.ADD_REACTIONS.toString() },
        ],
      });
      expect(refused.body).toMatchObject({ code: 50013 });
      const after = await call<ApiChannel>(manager, 'GET', `/channels/${id}`);
      expect(after.body.name).toBe('replaced');
      expect(after.body.permission_overwrites).toHaveLength(1);
    });

    it('PUT and DELETE one overwrite, a member’s too; deleting one that isn’t there is 10009', async () => {
      const luis = await newMember();
      const created = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'one-by-one',
      });
      const id = created.body.id;
      const bits = (
        DiscordPermission.SEND_MESSAGES | DiscordPermission.USE_EXTERNAL_STICKERS
      ).toString();
      const put = await call(
        manager,
        'PUT',
        `/channels/${id}/permissions/${compat(low)}`,
        { type: 0, allow: bits },
        'Low may talk',
      );
      expect(put.status).toBe(204);
      expect((await lastAudit('overwrite_update', internal(id)))?.changes).toMatchObject({
        reason: { before: null, after: 'Low may talk' },
        overwrite: { before: null, after: { targetId: low } },
      });
      const member = await call(manager, 'PUT', `/channels/${id}/permissions/${compat(luis.id)}`, {
        type: 1,
        deny: DiscordPermission.ADD_REACTIONS.toString(),
      });
      expect(member.status).toBe(204);
      const read = await call<ApiChannel>(manager, 'GET', `/channels/${id}`);
      expect(read.body.permission_overwrites).toEqual(
        expect.arrayContaining([
          { id: compat(low), type: 0, allow: bits, deny: '0' },
          {
            id: compat(luis.id),
            type: 1,
            allow: '0',
            deny: DiscordPermission.ADD_REACTIONS.toString(),
          },
        ]),
      );
      const [stored] = await db
        .select()
        .from(schema.channelOverwrites)
        .where(eq(schema.channelOverwrites.targetId, BigInt(low)))
        .orderBy(desc(schema.channelOverwrites.channelId))
        .limit(1);
      expect(stored?.allow).toBe(Permission.SEND_MESSAGES);
      expect(stored?.compatAllow).toBe(DiscordPermission.USE_EXTERNAL_STICKERS);

      expect(
        (await call(manager, 'DELETE', `/channels/${id}/permissions/${compat(low)}`)).status,
      ).toBe(204);
      const again = await call(manager, 'DELETE', `/channels/${id}/permissions/${compat(low)}`);
      expect(again.status).toBe(404);
      expect(again.body).toEqual({ code: 10009, message: 'Unknown Overwrite' });

      const escalation = await call(manager, 'PUT', `/channels/${id}/permissions/${low}`, {
        type: 0,
        allow: DiscordPermission.MANAGE_WEBHOOKS.toString(),
      });
      expect(escalation.body).toMatchObject({ code: 50013 });
      const badType = await call(manager, 'PUT', `/channels/${id}/permissions/${low}`, {
        type: 3,
      });
      expect(badType.body).toMatchObject({ code: 50035, errors: { type: {} } });
      const weakly = await call(weak, 'PUT', `/channels/${id}/permissions/${low}`, {
        type: 0,
      });
      expect(weakly.body).toMatchObject({ code: 50013 });
    });

    it('rewriting an overwrite asks only for what changes: a deny it lost through it stays', async () => {
      const created = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'no-reactions',
        permission_overwrites: [
          { id: server, type: 0, deny: DiscordPermission.ADD_REACTIONS.toString() },
        ],
      });
      const id = created.body.id;
      // The bot lost ADD_REACTIONS here (it's in @everyone); adding a deny of a bit it has works.
      const kept = await call(manager, 'PUT', `/channels/${id}/permissions/${server}`, {
        type: 0,
        deny: (DiscordPermission.ADD_REACTIONS | DiscordPermission.ATTACH_FILES).toString(),
      });
      expect(kept.status).toBe(204);
      // Moving it to the allow is granting it anew: refused.
      const granted = await call(manager, 'PUT', `/channels/${id}/permissions/${server}`, {
        type: 0,
        allow: DiscordPermission.ADD_REACTIONS.toString(),
      });
      expect(granted.body).toMatchObject({ code: 50013 });
      const read = await call<ApiChannel>(manager, 'GET', `/channels/${id}`);
      expect(read.body.permission_overwrites[0]?.deny).toBe(
        (DiscordPermission.ADD_REACTIONS | DiscordPermission.ATTACH_FILES).toString(),
      );
    });

    it('PATCH /guilds/{id}/channels: positions and categories; lock_permissions drops the channel’s own', async () => {
      const category = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'Sorted',
        type: 4,
      });
      const child = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'child',
        permission_overwrites: [
          { id: compat(low), type: 0, deny: DiscordPermission.SEND_MESSAGES.toString() },
        ],
      });
      const moved = await call(
        manager,
        'PATCH',
        `/guilds/${compat(server)}/channels`,
        [
          { id: child.body.id, position: 2, parent_id: category.body.id, lock_permissions: true },
          { id: category.body.id, position: 1 },
        ],
        'Sorting',
      );
      expect(moved.status).toBe(204);
      const after = await call<ApiChannel>(manager, 'GET', `/channels/${child.body.id}`);
      expect(after.body).toMatchObject({ parent_id: category.body.id, position: 2 });
      expect(after.body.permission_overwrites).toEqual([]);

      const weakly = await call(weak, 'PATCH', `/guilds/${server}/channels`, [
        { id: child.body.id, position: 3 },
      ]);
      expect(weakly.body).toMatchObject({ code: 50013 });
      const unknown = await call(manager, 'PATCH', `/guilds/${server}/channels`, [
        { id: compat(server), position: 3 },
      ]);
      expect(unknown.body).toMatchObject({ code: 10003 });
    });

    it('DELETE: 200 with the channel as it was, the reason in the audit log, then 10003', async () => {
      const created = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'doomed',
      });
      const id = created.body.id;
      expect((await call(weak, 'DELETE', `/channels/${id}`)).body).toMatchObject({
        code: 50013,
      });
      const deleted = await call<ApiChannel>(
        manager,
        'DELETE',
        `/channels/${id}`,
        undefined,
        'Gone',
      );
      expect(deleted.status).toBe(200);
      expect(deleted.body).toMatchObject({ id, name: 'doomed', type: 0 });
      const internalId = internal(id);
      expect((await lastAudit('channel_delete', internalId))?.changes).toEqual({
        reason: { before: null, after: 'Gone' },
      });
      const gone = await call(manager, 'GET', `/channels/${id}`);
      expect(gone.body).toMatchObject({ code: 10003 });
      expect(await anaSees()).not.toContain(internalId);
    });
  });

  describe('roles', () => {
    interface ApiRole {
      id: string;
      name: string;
      color: number;
      permissions: string;
      position: number;
      hoist: boolean;
      mentionable: boolean;
      managed: boolean;
    }

    async function roles(): Promise<ApiRole[]> {
      return (await call<ApiRole[]>(manager, 'GET', `/guilds/${server}/roles`)).body;
    }

    it('creates one at the bottom: Discord’s shape, `new role` by default, its bits read back the same', async () => {
      const listening = await listenInvalidations();
      const bits = (
        DiscordPermission.SEND_MESSAGES | DiscordPermission.SEND_TTS_MESSAGES
      ).toString();
      let created: Answer<ApiRole>;
      try {
        created = await call<ApiRole>(
          manager,
          'POST',
          `/guilds/${compat(server)}/roles`,
          { permissions: bits, color: 0x3366ff, hoist: true },
          'Helpers',
        );
        expect(created.status).toBe(200);
        await expect
          .poll(() => listening.heard.some((notice) => notice['guildId'] === server))
          .toBe(true);
      } finally {
        await listening.stop();
      }
      expect(created.body).toMatchObject({
        name: 'new role',
        color: 0x3366ff,
        hoist: true,
        mentionable: false,
        managed: false,
        permissions: bits,
        position: 1,
      });
      const id = internal(created.body.id);
      expect(compat(id)).toBe(created.body.id);
      const [stored] = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.id, BigInt(id)))
        .limit(1);
      expect(stored?.permissions).toBe(Permission.SEND_MESSAGES);
      expect(stored?.compatPermissions).toBe(DiscordPermission.SEND_TTS_MESSAGES);
      const audit = await lastAudit('role_create', id);
      expect(audit?.actorId?.toString()).toBe(managerId);
      expect(audit?.changes).toEqual({ reason: { before: null, after: 'Helpers' } });
    });

    it('nothing the bot doesn’t have, and not without MANAGE_ROLES: 50013', async () => {
      const escalating = await call(manager, 'POST', `/guilds/${server}/roles`, {
        name: 'Admins',
        permissions: DiscordPermission.ADMINISTRATOR.toString(),
      });
      expect(escalating.status).toBe(403);
      expect(escalating.body).toMatchObject({ code: 50013 });
      const weakly = await call(weak, 'POST', `/guilds/${server}/roles`, { name: 'x' });
      expect(weakly.body).toMatchObject({ code: 50013 });
      const badBody = await call(manager, 'POST', `/guilds/${server}/roles`, {
        name: 'x',
        icon: 'data:image/png;base64,AAAA',
      });
      expect(badBody.body).toMatchObject({ code: 50035, errors: { icon: {} } });
    });

    it('PATCH below it: 200 and the audit row; above it, its own or another bot’s managed role: 50013', async () => {
      const created = await call<ApiRole>(manager, 'POST', `/guilds/${server}/roles`, {
        name: 'Editable',
      });
      const edited = await call<ApiRole>(
        manager,
        'PATCH',
        `/guilds/${server}/roles/${created.body.id}`,
        { name: 'Edited', mentionable: true, colors: { primary_color: 0x00ff00 } },
        'Rename',
      );
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({
        id: created.body.id,
        name: 'Edited',
        mentionable: true,
        color: 0x00ff00,
      });
      expect((await lastAudit('role_update', internal(created.body.id)))?.changes).toEqual({
        reason: { before: null, after: 'Rename' },
        fields: { before: null, after: { name: 'Edited', color: 0x00ff00, mentionable: true } },
      });
      for (const target of [high, managerRole]) {
        const refused = await call(manager, 'PATCH', `/guilds/${server}/roles/${compat(target)}`, {
          name: 'Mine now',
        });
        expect(refused.body, target).toMatchObject({ code: 50013 });
      }
      const weakRole = (await roles()).find((role) => role.managed && role.name !== 'Steward');
      expect(weakRole).toBeDefined();
      const managed = await call(
        manager,
        'PATCH',
        `/guilds/${server}/roles/${weakRole?.id ?? ''}`,
        {
          hoist: true,
        },
      );
      expect(managed.body).toMatchObject({ code: 50013 });
      const unknown = await call(manager, 'PATCH', `/guilds/${server}/roles/${compat(general)}`, {
        name: 'x',
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body).toMatchObject({ code: 10011 });
    });

    it('@everyone by the guild’s id: its permissions change, its name doesn’t (50035)', async () => {
      const everyone = (await roles()).find((role) => role.id === compat(server));
      expect(everyone).toBeDefined();
      const renamed = await call(manager, 'PATCH', `/guilds/${server}/roles/${compat(server)}`, {
        name: 'all',
      });
      expect(renamed.status).toBe(400);
      expect(renamed.body).toMatchObject({ code: 50035 });
      const same = await call<ApiRole>(
        manager,
        'PATCH',
        `/guilds/${server}/roles/${compat(server)}`,
        { permissions: everyone?.permissions },
      );
      expect(same.status).toBe(200);
      expect(same.body.permissions).toBe(everyone?.permissions);
    });

    it('DELETE below it: 204 and the reason; @everyone 50013, unknown 10011, without the permission 50013', async () => {
      const created = await call<ApiRole>(manager, 'POST', `/guilds/${server}/roles`, {
        name: 'Doomed',
      });
      const weakly = await call(weak, 'DELETE', `/guilds/${server}/roles/${created.body.id}`);
      expect(weakly.body).toMatchObject({ code: 50013 });
      const deleted = await call(
        manager,
        'DELETE',
        `/guilds/${server}/roles/${created.body.id}`,
        undefined,
        'Unused',
      );
      expect(deleted.status).toBe(204);
      expect((await lastAudit('role_delete', internal(created.body.id)))?.changes).toEqual({
        reason: { before: null, after: 'Unused' },
      });
      expect((await roles()).map((role) => role.id)).not.toContain(created.body.id);
      const again = await call(manager, 'DELETE', `/guilds/${server}/roles/${created.body.id}`);
      expect(again.body).toMatchObject({ code: 10011 });
      const everyone = await call(manager, 'DELETE', `/guilds/${server}/roles/${compat(server)}`);
      expect(everyone.body).toMatchObject({ code: 50013 });
    });

    it('PATCH positions as libraries send them (every role by index): only what moves, below the bot', async () => {
      const a = await call<ApiRole>(manager, 'POST', `/guilds/${server}/roles`, { name: 'A' });
      const b = await call<ApiRole>(manager, 'POST', `/guilds/${server}/roles`, { name: 'B' });
      // B was born at the bottom, A right above it. Swap them, sending the whole list.
      const sorted = (await roles()).sort((x, y) => x.position - y.position);
      const order = sorted.map((role) => role.id);
      const ia = order.indexOf(a.body.id);
      const ib = order.indexOf(b.body.id);
      order[ia] = b.body.id;
      order[ib] = a.body.id;
      const moved = await call<ApiRole[]>(
        manager,
        'PATCH',
        `/guilds/${compat(server)}/roles`,
        order.map((id, index) => ({ id, position: index })),
        'Swap',
      );
      expect(moved.status).toBe(200);
      const after = moved.body.map((role) => role.id);
      expect(after.indexOf(a.body.id)).toBeLessThan(after.indexOf(b.body.id));
      expect(after.indexOf(compat(high))).toBe(after.length - 1);

      // Above itself: refused, and nothing moves.
      const top = moved.body.length - 1;
      const refused = await call(manager, 'PATCH', `/guilds/${server}/roles`, [
        { id: a.body.id, position: top },
      ]);
      expect(refused.body).toMatchObject({ code: 50013 });
      const weakly = await call(weak, 'PATCH', `/guilds/${server}/roles`, [
        { id: a.body.id, position: 2 },
      ]);
      expect(weakly.body).toMatchObject({ code: 50013 });
    });
  });

  describe('invites', () => {
    interface ApiInvite {
      code: string;
      guild: { id: string; name: string };
      channel: { id: string; type: number } | null;
      inviter?: { id: string };
      max_age?: number;
      max_uses?: number;
      uses?: number;
      temporary?: boolean;
      approximate_member_count?: number;
      approximate_presence_count?: number;
    }

    /** A channel where only the manager's role can invite (an overwrite set by Ana). */
    let closed: string;

    beforeAll(async () => {
      const created = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'invites-only',
      });
      closed = created.body.id;
      for (const [targetId, body] of [
        [server, { targetType: 'role', allow: '0', deny: Permission.CREATE_INVITE.toString() }],
        [
          managerRole,
          { targetType: 'role', allow: Permission.CREATE_INVITE.toString(), deny: '0' },
        ],
      ] as const) {
        const everyoneRole = (
          await asAna<{ id: string; isEveryone: boolean }[]>(
            'GET',
            `/api/v1/guilds/${server}/roles`,
          )
        ).body.find((role) => role.isEveryone)?.id;
        const target = targetId === server ? (everyoneRole ?? '') : targetId;
        const set = await asAna('PUT', `/api/v1/channels/${closed}/permissions/${target}`, body);
        expect(set.status).toBe(204);
      }
    });

    it('creates one: Discord’s shape and default (a day), the reason in the audit log', async () => {
      const created = await call<ApiInvite>(
        manager,
        'POST',
        `/channels/${compat(closed)}/invites`,
        {},
        'For the newsletter',
      );
      expect(created.status).toBe(200);
      expect(created.body).toMatchObject({
        guild: { id: compat(server), name: 'Management playground' },
        channel: { id: compat(closed), type: 0, name: 'invites-only' },
        inviter: { id: compat(managerId) },
        max_age: 86_400,
        max_uses: 0,
        uses: 0,
        temporary: false,
      });
      const [row] = await db
        .select()
        .from(schema.invites)
        .where(eq(schema.invites.code, created.body.code))
        .limit(1);
      expect(row?.inviterId?.toString()).toBe(managerId);
      expect((await lastAudit('invite_create'))?.changes).toEqual({
        reason: { before: null, after: 'For the newsletter' },
        // Which invite (0.0.26): bots read it as INVITE_CREATE with its code.
        invite: {
          before: null,
          after: { code: created.body.code, channelId: closed, maxUses: 0, maxAgeSeconds: 86_400 },
        },
      });
      const forever = await call<ApiInvite>(manager, 'POST', `/channels/${closed}/invites`, {
        max_age: 0,
        max_uses: 5,
      });
      expect(forever.body).toMatchObject({ max_age: 0, max_uses: 5 });
    });

    it('without CREATE_INVITE in the channel: 50013; a temporary or targeted one: 50035', async () => {
      const refused = await call(weak, 'POST', `/channels/${closed}/invites`, {});
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 50013 });
      const temporary = await call(manager, 'POST', `/channels/${closed}/invites`, {
        temporary: true,
      });
      expect(temporary.body).toMatchObject({ code: 50035, errors: { temporary: {} } });
      const targeted = await call(manager, 'POST', `/channels/${closed}/invites`, {
        target_type: 1,
      });
      expect(targeted.body).toMatchObject({ code: 50035, errors: { target_type: {} } });
      const tooLong = await call(manager, 'POST', `/channels/${closed}/invites`, {
        max_age: 604_801,
      });
      expect(tooLong.body).toMatchObject({ code: 50035, errors: { max_age: {} } });
    });

    it('a channel’s list (MANAGE_CHANNELS) and the server’s (MANAGE_GUILD), with their metadata', async () => {
      const created = await call<ApiInvite>(manager, 'POST', `/channels/${closed}/invites`, {});
      const ofChannel = await call<ApiInvite[]>(
        manager,
        'GET',
        `/channels/${compat(closed)}/invites`,
      );
      expect(ofChannel.status).toBe(200);
      expect(ofChannel.body.map((invite) => invite.code)).toContain(created.body.code);
      expect(ofChannel.body.every((invite) => invite.channel?.id === compat(closed))).toBe(true);
      const ofGuild = await call<ApiInvite[]>(manager, 'GET', `/guilds/${compat(server)}/invites`);
      expect(ofGuild.body.map((invite) => invite.code)).toEqual(
        expect.arrayContaining([created.body.code, invite]),
      );
      expect(ofGuild.body.find((one) => one.code === created.body.code)).toMatchObject({
        uses: 0,
        max_age: 86_400,
      });
      for (const path of [`/channels/${closed}/invites`, `/guilds/${server}/invites`]) {
        const refused = await call(weak, 'GET', path);
        expect(refused.body, path).toMatchObject({ code: 50013 });
      }
    });

    it('GET /invites/{code}: anyone with it, without metadata, with counts on request; a dead one is 10006', async () => {
      const read = await call<ApiInvite>(weak, 'GET', `/invites/${invite}?with_counts=true`);
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({
        code: invite,
        guild: { id: compat(server) },
        channel: { id: compat(general), type: 0 },
        inviter: { id: compat(ana.id) },
      });
      expect(read.body.approximate_member_count).toBeGreaterThan(0);
      expect(read.body).not.toHaveProperty('uses');
      const plain = await call<ApiInvite>(weak, 'GET', `/invites/${invite}`);
      expect(plain.body).not.toHaveProperty('approximate_member_count');
      for (const code of ['zzzzzzzz', 'not a code!']) {
        const unknown = await call(weak, 'GET', `/invites/${encodeURIComponent(code)}`);
        expect(unknown.status, code).toBe(404);
        expect(unknown.body).toMatchObject({ code: 10006 });
      }
    });

    it('DELETE: its creator or MANAGE_GUILD; answers the invite, with the reason in the audit log', async () => {
      const mine = await call<ApiInvite>(weak, 'POST', `/channels/${general}/invites`, {});
      expect(mine.status).toBe(200);
      const theirs = await call<ApiInvite>(manager, 'POST', `/channels/${general}/invites`, {});
      const refused = await call(weak, 'DELETE', `/invites/${theirs.body.code}`);
      expect(refused.body).toMatchObject({ code: 50013 });
      const own = await call<ApiInvite>(weak, 'DELETE', `/invites/${mine.body.code}`);
      expect(own.status).toBe(200);
      expect(own.body).toMatchObject({ code: mine.body.code, inviter: { id: compat(weakId) } });
      const revoked = await call<ApiInvite>(
        manager,
        'DELETE',
        `/invites/${theirs.body.code}`,
        undefined,
        'Leaked',
      );
      expect(revoked.status).toBe(200);
      expect((await lastAudit('invite_delete'))?.changes).toMatchObject({
        reason: { before: null, after: 'Leaked' },
        invite: { before: { code: theirs.body.code, channelId: general }, after: null },
      });
      const gone = await call(manager, 'GET', `/invites/${theirs.body.code}`);
      expect(gone.body).toMatchObject({ code: 10006 });
      const again = await call(manager, 'DELETE', `/invites/${theirs.body.code}`);
      expect(again.body).toMatchObject({ code: 10006 });
    });
  });

  describe('the audit log', () => {
    interface Entry {
      id: string;
      user_id: string | null;
      target_id: string | null;
      action_type: number;
      reason?: string;
      changes?: { key: string; old_value?: unknown; new_value?: unknown }[];
      options?: Record<string, string>;
    }
    interface AuditLog {
      audit_log_entries: Entry[];
      users: { id: string; bot?: boolean }[];
      integrations: unknown[];
      webhooks: unknown[];
      threads: unknown[];
    }

    async function log(query = ''): Promise<AuditLog> {
      const read = await call<AuditLog>(
        manager,
        'GET',
        `/guilds/${compat(server)}/audit-logs${query}`,
      );
      expect(read.status, query).toBe(200);
      return read.body;
    }

    it('Discord’s entries, newest first, with the reason, the actor among the users and the empty lists', async () => {
      const created = await call<ApiChannel>(
        manager,
        'POST',
        `/guilds/${server}/channels`,
        { name: 'audited' },
        'Logged',
      );
      const renamed = await call<ApiChannel>(manager, 'PATCH', `/channels/${created.body.id}`, {
        name: 'audited-2',
        rate_limit_per_user: 15,
      });
      expect(renamed.status).toBe(200);
      const body = await log('?limit=5');
      expect(body).toMatchObject({ integrations: [], webhooks: [], threads: [] });
      const [update, create] = body.audit_log_entries;
      expect(update).toMatchObject({
        action_type: 11,
        user_id: compat(managerId),
        target_id: created.body.id,
        changes: [
          { key: 'name', new_value: 'audited-2' },
          { key: 'rate_limit_per_user', new_value: 15 },
        ],
      });
      expect(create).toMatchObject({
        action_type: 10,
        user_id: compat(managerId),
        target_id: created.body.id,
        reason: 'Logged',
      });
      expect(BigInt(update?.id ?? '0')).toBeGreaterThan(BigInt(create?.id ?? '0'));
      expect(body.users.map((user) => user.id)).toContain(compat(managerId));
    });

    it('overwrites as 14 and 15 with their target, roles with Discord’s bits, a member’s roles as $add', async () => {
      const channel = await call<ApiChannel>(manager, 'POST', `/guilds/${server}/channels`, {
        name: 'audited-overwrites',
      });
      const allow = (DiscordPermission.SEND_MESSAGES | DiscordPermission.EMBED_LINKS).toString();
      await call(manager, 'PUT', `/channels/${channel.body.id}/permissions/${compat(low)}`, {
        type: 0,
        allow,
      });
      await call(manager, 'DELETE', `/channels/${channel.body.id}/permissions/${compat(low)}`);
      const removed = (await log('?action_type=15&limit=1')).audit_log_entries[0];
      expect(removed).toMatchObject({
        action_type: 15,
        target_id: channel.body.id,
        options: { id: compat(low), type: '0', role_name: 'Low' },
      });
      const set = (await log('?action_type=14&limit=1')).audit_log_entries[0];
      expect(set?.options).toMatchObject({ id: compat(low), type: '0' });
      expect(set?.changes).toEqual([
        // What Klang keeps of it: its own bits, translated, with the ones synthesized from them
        // (the compatible ones a bot wrote stay on the overwrite, not in the log).
        {
          key: 'allow',
          new_value: (
            DiscordPermission.SEND_MESSAGES |
            DiscordPermission.EMBED_LINKS |
            DiscordPermission.SEND_POLLS
          ).toString(),
        },
        { key: 'deny', new_value: '0' },
      ]);

      const role = await call<{ id: string }>(manager, 'POST', `/guilds/${server}/roles`, {
        name: 'Audited',
      });
      await call(manager, 'PATCH', `/guilds/${server}/roles/${role.body.id}`, {
        permissions: DiscordPermission.MANAGE_THREADS.toString(),
      });
      const roleUpdate = (await log('?action_type=31&limit=1')).audit_log_entries[0];
      expect(roleUpdate).toMatchObject({
        target_id: role.body.id,
        // Translated, with USE_EXTERNAL_EMOJIS synthesized (any role with a permission has it).
        changes: [
          {
            key: 'permissions',
            new_value: (
              DiscordPermission.MANAGE_THREADS | DiscordPermission.USE_EXTERNAL_EMOJIS
            ).toString(),
          },
        ],
      });

      const luis = await newMember();
      await call(
        manager,
        'PUT',
        `/guilds/${server}/members/${compat(luis.id)}/roles/${role.body.id}`,
      );
      const given = (await log(`?action_type=25&limit=1`)).audit_log_entries[0];
      expect(given).toMatchObject({
        target_id: compat(luis.id),
        changes: [{ key: '$add', new_value: [{ id: role.body.id, name: 'Audited' }] }],
      });
    });

    it('user_id, before and after page it; an action Klang never writes is an empty page', async () => {
      const byAna = await log(`?user_id=${compat(ana.id)}&limit=100`);
      expect(byAna.audit_log_entries.length).toBeGreaterThan(0);
      expect(byAna.audit_log_entries.every((entry) => entry.user_id === compat(ana.id))).toBe(true);

      const page = (await log('?limit=3')).audit_log_entries;
      expect(page).toHaveLength(3);
      const older = (await log(`?limit=2&before=${page[0]?.id ?? ''}`)).audit_log_entries;
      expect(older.map((entry) => entry.id)).toEqual(page.slice(1).map((entry) => entry.id));
      const newer = (await log(`?limit=2&after=${page[2]?.id ?? ''}`)).audit_log_entries;
      expect(newer.map((entry) => entry.id)).toEqual(page.slice(0, 2).map((entry) => entry.id));

      expect((await log('?action_type=83')).audit_log_entries).toEqual([]);
      const known = new Set([
        1, 10, 11, 12, 14, 15, 20, 22, 23, 24, 25, 26, 27, 28, 30, 31, 32, 40, 42, 50, 51, 52, 60,
        61, 62, 90, 91, 92, 111, 112, 140, 141, 142,
      ]);
      const all = (await log('?limit=100')).audit_log_entries;
      expect(all.every((entry) => known.has(entry.action_type))).toBe(true);
    });

    it('every action Klang writes is either read as Discord’s or listed as without a pair', () => {
      const known = new Set<string>([...MAPPED_AUDIT_ACTIONS, ...AUDIT_UNMAPPED_ACTIONS]);
      expect(schema.auditAction.enumValues.filter((action) => !known.has(action))).toEqual([]);
    });

    it('without VIEW_AUDIT_LOG: 50013; a bad query: 50035; the app still reads every row', async () => {
      const refused = await call(weak, 'GET', `/guilds/${server}/audit-logs`);
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 50013 });
      const bad = await call(manager, 'GET', `/guilds/${server}/audit-logs?limit=500`);
      expect(bad.body).toMatchObject({ code: 50035, errors: { limit: {} } });
      const app = await asAna<{ action: string; changes: unknown }[]>(
        'GET',
        `/api/v1/guilds/${server}/audit-logs?limit=100`,
      );
      expect(app.status).toBe(200);
      expect(app.body.some((row) => row.action === 'channel_create')).toBe(true);
    });
  });

  describe('threads', () => {
    interface ApiThread {
      id: string;
      type: number;
      name: string;
      parent_id: string;
      owner_id: string;
      thread_metadata: { archived: boolean; locked: boolean };
    }

    async function post(content: string): Promise<string> {
      const sent = await call<{ id: string }>(manager, 'POST', `/channels/${general}/messages`, {
        content,
      });
      expect(sent.status).toBe(200);
      return sent.body.id;
    }

    async function listenGuild(): Promise<{ heard: Json[]; stop: () => Promise<void> }> {
      const subscriber = valkey.duplicate();
      const heard: Json[] = [];
      await subscriber.subscribe(`guild:${server}`);
      subscriber.on('message', (_channel: string, raw: string) => {
        heard.push(JSON.parse(raw) as Json);
      });
      return {
        heard,
        stop: async () => {
          await subscriber.quit();
        },
      };
    }

    it('from a message: 201, the message’s id, THREAD_CREATE for people; twice is 160004', async () => {
      const messageId = await post('Shall we talk about it?');
      const listening = await listenGuild();
      let started: Answer<ApiThread>;
      try {
        started = await call<ApiThread>(
          manager,
          'POST',
          `/channels/${compat(general)}/messages/${messageId}/threads`,
          { name: '  Talk   about it ', auto_archive_duration: 1440 },
        );
        expect(started.status).toBe(201);
        await expect
          .poll(() => listening.heard.find((event) => event['event'] === 'THREAD_CREATE'))
          .toMatchObject({ data: { id: internal(messageId), name: 'Talk about it' } });
      } finally {
        await listening.stop();
      }
      expect(started.body).toMatchObject({
        id: messageId,
        type: 11,
        name: 'Talk about it',
        parent_id: compat(general),
        owner_id: compat(managerId),
        thread_metadata: { archived: false, locked: false },
      });
      const twice = await call(
        manager,
        'POST',
        `/channels/${general}/messages/${messageId}/threads`,
        {
          name: 'again',
        },
      );
      expect(twice.status).toBe(400);
      expect(twice.body).toMatchObject({ code: 160004 });
    });

    it('on its own: public only; private, forum posts and a slowmode of its own are a 50035', async () => {
      const started = await call<ApiThread>(manager, 'POST', `/channels/${general}/threads`, {
        name: 'Saturday tournament',
        type: 11,
      });
      expect(started.status).toBe(201);
      expect(started.body).toMatchObject({ type: 11, name: 'Saturday tournament' });
      for (const [body, field] of [
        [{ name: 'x', type: 12 }, 'type'],
        [{ name: 'x', message: { content: 'hi' } }, 'message'],
        [{ name: 'x', rate_limit_per_user: 10 }, 'rate_limit_per_user'],
      ] as const) {
        const refused = await call(manager, 'POST', `/channels/${general}/threads`, body);
        expect(refused.body, field).toMatchObject({ code: 50035, errors: { [field]: {} } });
      }
    });

    it('without CREATE_THREADS in the channel: 50013, like a person', async () => {
      const channel = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'no-threads',
      });
      const everyone = (
        await asAna<{ id: string; isEveryone: boolean }[]>('GET', `/api/v1/guilds/${server}/roles`)
      ).body.find((role) => role.isEveryone)?.id;
      const denied = await asAna(
        'PUT',
        `/api/v1/channels/${channel.body.id}/permissions/${everyone ?? ''}`,
        { targetType: 'role', allow: '0', deny: Permission.CREATE_THREADS.toString() },
      );
      expect(denied.status).toBe(204);
      const refused = await call(weak, 'POST', `/channels/${channel.body.id}/threads`, {
        name: 'nope',
      });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 50013 });
    });

    it('joining and leaving (Klang’s follow), and who follows: 10007 when not, 50001 without GUILD_MEMBERS', async () => {
      const started = await call<ApiThread>(weak, 'POST', `/channels/${general}/threads`, {
        name: 'Followed',
      });
      const id = started.body.id;
      expect((await call(manager, 'PUT', `/channels/${id}/thread-members/@me`)).status).toBe(204);
      // As discord.js sends it (`%40me`), and by its own id; someone else: 50013.
      expect((await call(manager, 'PUT', `/channels/${id}/thread-members/%40me`)).status).toBe(204);
      expect(
        (await call(manager, 'PUT', `/channels/${id}/thread-members/${compat(managerId)}`)).status,
      ).toBe(204);
      const other = await call(manager, 'PUT', `/channels/${id}/thread-members/${compat(weakId)}`);
      expect(other.body).toMatchObject({ code: 50013 });
      const member = await call(
        manager,
        'GET',
        `/channels/${id}/thread-members/${compat(managerId)}`,
      );
      expect(member.status).toBe(200);
      expect(member.body).toMatchObject({ id, user_id: compat(managerId), flags: 0 });
      expect((await call(manager, 'DELETE', `/channels/${id}/thread-members/@me`)).status).toBe(
        204,
      );
      const gone = await call(
        manager,
        'GET',
        `/channels/${id}/thread-members/${compat(managerId)}`,
      );
      expect(gone.status).toBe(404);
      expect(gone.body).toMatchObject({ code: 10007 });
      const list = await call(manager, 'GET', `/channels/${id}/thread-members`);
      expect(list.status).toBe(403);
      expect(list.body).toMatchObject({ code: 50001 });
    });

    it('the server’s active threads it sees, with its own memberships', async () => {
      const started = await call<ApiThread>(manager, 'POST', `/channels/${general}/threads`, {
        name: 'Active one',
      });
      const active = await call<{ threads: ApiThread[]; members: { id: string }[] }>(
        manager,
        'GET',
        `/guilds/${compat(server)}/threads/active`,
      );
      expect(active.status).toBe(200);
      expect(active.body.threads.map((thread) => thread.id)).toContain(started.body.id);
      // Who starts a thread follows it.
      expect(active.body.members.map((member) => member.id)).toContain(started.body.id);
    });

    it('PATCH: name and lock with the reason; `archived` accepted; a channel’s field is a 50035', async () => {
      const started = await call<ApiThread>(weak, 'POST', `/channels/${general}/threads`, {
        name: 'To lock',
      });
      const id = started.body.id;
      const notMine = await call(weak, 'PATCH', `/channels/${id}`, { locked: true });
      expect(notMine.body).toMatchObject({ code: 50013 });
      const edited = await call<ApiThread>(
        manager,
        'PATCH',
        `/channels/${id}`,
        { name: 'Locked now', locked: true, archived: true },
        'Closed',
      );
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({
        id,
        name: 'Locked now',
        thread_metadata: { locked: true, archived: false },
      });
      expect((await lastAudit('thread_update', internal(id)))?.changes).toMatchObject({
        reason: { before: null, after: 'Closed' },
        locked: { before: false, after: true },
      });
      const topic = await call(manager, 'PATCH', `/channels/${id}`, { topic: 'x' });
      expect(topic.body).toMatchObject({ code: 50035, errors: { topic: {} } });
    });

    it('archived (inactive) public threads, newest first, before an instant', async () => {
      const started = await call<ApiThread>(manager, 'POST', `/channels/${general}/threads`, {
        name: 'Gone quiet',
      });
      // Eight days without messages.
      await db
        .update(schema.channels)
        .set({ lastMessageId: fromTimestamp(Date.now() - 8 * 86_400_000) })
        .where(eq(schema.channels.id, BigInt(internal(started.body.id))));
      const archived = await call<{ threads: ApiThread[]; has_more: boolean; members: unknown[] }>(
        manager,
        'GET',
        `/channels/${compat(general)}/threads/archived/public?limit=10`,
      );
      expect(archived.status).toBe(200);
      const thread = archived.body.threads.find((one) => one.id === started.body.id);
      expect(thread?.thread_metadata.archived).toBe(true);
      expect(archived.body.has_more).toBe(false);
      const older = await call<{ threads: unknown[] }>(
        manager,
        'GET',
        `/channels/${general}/threads/archived/public?before=2025-06-01T00:00:00Z`,
      );
      expect(older.body.threads).toEqual([]);
      const ancient = await call<{ threads: unknown[] }>(
        manager,
        'GET',
        `/channels/${general}/threads/archived/public?before=2020-01-01T00:00:00Z`,
      );
      expect(ancient.body.threads).toEqual([]);
    });

    it('DELETE a thread: MANAGE_THREADS, 200 with it, the reason in the audit log', async () => {
      const started = await call<ApiThread>(weak, 'POST', `/channels/${general}/threads`, {
        name: 'Doomed thread',
      });
      const id = started.body.id;
      expect((await call(weak, 'DELETE', `/channels/${id}`)).body).toMatchObject({ code: 50013 });
      const deleted = await call<ApiThread>(
        manager,
        'DELETE',
        `/channels/${id}`,
        undefined,
        'Spam',
      );
      expect(deleted.status).toBe(200);
      expect(deleted.body).toMatchObject({ id, type: 11, name: 'Doomed thread' });
      expect((await lastAudit('thread_delete', internal(id)))?.changes).toMatchObject({
        reason: { before: null, after: 'Spam' },
      });
      expect((await call(manager, 'GET', `/channels/${id}`)).body).toMatchObject({ code: 10003 });
    });
  });
});
