import { and, eq, schema } from '@klang/db';
import { ErrorCode, AUTOMOD_MAX_RULES, Permission, type Message } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * AutoMod against the real API (the one in `.env`): who configures the rules (only
 * `MANAGE_GUILD`, only in servers), that it blocks on send and on edit with its `4020`, that
 * it alerts in its channel and logs it in the audit log, the exemptions (owner, role, channel
 * and category), the server's own invites, and that a rule change shows up in the next
 * message (the cache is invalidated).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}
interface ApiResponse<T> {
  readonly status: number;
  readonly body: T;
}
interface WithError {
  readonly code?: number;
  readonly details?: { readonly automod?: Record<string, unknown> };
}
interface Rule {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly config: Record<string, unknown>;
}

async function createUser(): Promise<User> {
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `am${suffix}`,
      displayName: 'AutoMod',
      email: `am${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  const me = (await claim.json()) as { id: string };
  return { cookie, id: me.id, username: `am${suffix}` };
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
    return {
      status: response.status,
      body: (text === '' ? null : JSON.parse(text)) as T,
    } satisfies ApiResponse<T>;
  };
}

/** Without waiting for the send and edit limits: the tests send many in a row. */
async function clearRateLimits(): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await valkey.scan(cursor, 'MATCH', 'rl:message*', 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await valkey.del(...keys);
  } while (cursor !== '0');
}

/** What happens in the background (the alert, the audit log) takes a bit: wait until it's there. */
async function until<T>(read: () => Promise<T | null | undefined>, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('It did not arrive in time.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('AutoMod', () => {
  let ana: User;
  let luis: User;
  let carla: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let byCarla: ReturnType<typeof as>;
  let guild: string;
  let general: string;
  let alerts: string;
  let quiet: string;
  let category: string;
  let inCategory: string;
  let ownInvite: string;
  let foreignInvite: string;
  let exemptRole: string;
  const rules: string[] = [];

  const send = (who: ReturnType<typeof as>, channel: string, content: string) =>
    who<Message & WithError>('POST', `/api/v1/channels/${channel}/messages`, { content });
  const createRule = (body: Record<string, unknown>) =>
    byAna<Rule & WithError>('POST', `/api/v1/guilds/${guild}/automod/rules`, body);

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    byAna = as(ana);
    byLuis = as(luis);
    byCarla = as(carla);

    const created = await byAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'AutoMod' },
    );
    guild = created.body.id;
    general = created.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const channel = async (name: string, type = 'text', parentId?: string) =>
      (
        await byAna<{ id: string }>('POST', `/api/v1/guilds/${guild}/channels`, {
          name,
          type,
          ...(parentId === undefined ? {} : { parentId }),
        })
      ).body.id;
    alerts = await channel('alertas');
    quiet = await channel('tranquilo');
    category = await channel('Exentos', 'category');
    inCategory = await channel('dentro', 'text', category);

    ownInvite = (await byAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {}))
      .body.code;
    for (const who of [byLuis, byCarla]) {
      expect((await who('POST', `/api/v1/invites/${ownInvite}`)).status).toBe(200);
    }

    // An invite from another server (Luis's), for the invites rule.
    const other = await byLuis<{ channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Otro' },
    );
    const otherChannel = other.body.channels.find((c) => c.type === 'text')?.id ?? '';
    foreignInvite = (
      await byLuis<{ code: string }>('POST', `/api/v1/channels/${otherChannel}/invites`, {})
    ).body.code;

    exemptRole = (
      await byAna<{ id: string }>('POST', `/api/v1/guilds/${guild}/roles`, { name: 'Exento' })
    ).body.id;
    expect(
      (await byAna('PUT', `/api/v1/guilds/${guild}/members/${carla.id}/roles/${exemptRole}`))
        .status,
    ).toBe(204);
  });

  afterAll(async () => {
    await db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(guild)));
  });

  describe('who configures', () => {
    it('without MANAGE_GUILD, 403; without being inside, 404', async () => {
      const luisSees = await byLuis('GET', `/api/v1/guilds/${guild}/automod/rules`);
      expect(luisSees.status).toBe(403);
      const luisCreates = await byLuis('POST', `/api/v1/guilds/${guild}/automod/rules`, {
        name: 'x',
        type: 'invites',
        config: {},
        actions: [{ type: 'block' }],
      });
      expect(luisCreates.status).toBe(403);
      const outsider = await createUser();
      expect((await as(outsider)('GET', `/api/v1/guilds/${guild}/automod/rules`)).status).toBe(404);
    });

    it('with MANAGE_GUILD through a role, yes', async () => {
      const manager = (
        await byAna<{ id: string }>('POST', `/api/v1/guilds/${guild}/roles`, {
          name: 'Gestor',
          permissions: Permission.MANAGE_GUILD.toString(),
        })
      ).body.id;
      await byAna('PUT', `/api/v1/guilds/${guild}/members/${luis.id}/roles/${manager}`);
      expect((await byLuis('GET', `/api/v1/guilds/${guild}/automod/rules`)).status).toBe(200);
      await byAna('DELETE', `/api/v1/guilds/${guild}/roles/${manager}`);
      expect((await byLuis('GET', `/api/v1/guilds/${guild}/automod/rules`)).status).toBe(403);
    });

    it('a group has no AutoMod (404), even though its owner has MANAGE_GUILD', async () => {
      await byAna('POST', '/api/v1/users/@me/relationships', { username: luis.username });
      await byLuis('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
      const group = await byAna<{ guildId: string }>('POST', '/api/v1/users/@me/channels', {
        recipientIds: [luis.id],
        name: 'Grupo',
      });
      expect(group.status).toBe(200);
      const rule = await byAna('POST', `/api/v1/guilds/${group.body.guildId}/automod/rules`, {
        name: 'x',
        type: 'invites',
        config: {},
        actions: [{ type: 'block' }],
      });
      expect(rule.status).toBe(404);
    });

    it('validates the rule, and the channels and roles have to belong to the server', async () => {
      expect((await createRule({ name: 'x', type: 'keyword', config: {} })).status).toBe(400);
      const foreignAlert = await createRule({
        name: 'x',
        type: 'invites',
        config: {},
        actions: [{ type: 'alert', channelId: '1' }],
      });
      expect(foreignAlert.status).toBe(400);
      const alertInCategory = await createRule({
        name: 'x',
        type: 'invites',
        config: {},
        actions: [{ type: 'alert', channelId: category }],
      });
      expect(alertInCategory.status).toBe(400);
      const foreignRole = await createRule({
        name: 'x',
        type: 'invites',
        config: {},
        actions: [{ type: 'block' }],
        exemptRoleIds: ['123'],
      });
      expect(foreignRole.status).toBe(400);
    });
  });

  describe('keywords', () => {
    beforeAll(async () => {
      const created = await createRule({
        name: 'Palabrotas',
        type: 'keyword',
        config: { keywords: ['tonto', 'feo*'], allow: ['feofeo'] },
        actions: [{ type: 'block' }, { type: 'alert', channelId: alerts }],
        exemptChannelIds: [quiet, category],
        exemptRoleIds: [exemptRole],
      });
      expect(created.status).toBe(201);
      rules.push(created.body.id);
      await clearRateLimits();
    });

    it('blocks on send, with the 4020 and the rule, without saying the word', async () => {
      const blocked = await send(byLuis, general, 'eres TÓNTO');
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe(ErrorCode.AUTOMOD_BLOCKED);
      expect(blocked.body.details?.automod).toEqual({
        ruleId: rules[0],
        ruleName: 'Palabrotas',
        ruleType: 'keyword',
      });
      expect(JSON.stringify(blocked.body)).not.toContain('tonto');

      // Nothing has been written to the channel.
      const [written] = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.channelId, BigInt(general)),
            eq(schema.messages.content, 'eres TÓNTO'),
          ),
        )
        .limit(1);
      expect(written).toBeUndefined();
    });

    it('alerts in the alerts channel and logs it in the audit log', async () => {
      const alert = await until(async () => {
        const list = await byAna<Message[]>('GET', `/api/v1/channels/${alerts}/messages`);
        return list.body.find((m) => m.type === 'automod_alert' && m.content === 'eres TÓNTO');
      });
      expect(alert.author?.id).toBe(luis.id);
      expect(alert.mentionUserIds).toEqual([]);
      expect(alert.automod).toEqual({
        ruleId: rules[0],
        ruleName: 'Palabrotas',
        ruleType: 'keyword',
        channelId: general,
        blocked: true,
        match: 'tonto',
      });

      const entry = await until(async () => {
        const rows = await byAna<
          { action: string; actor: { id: string } | null; targetId: string }[]
        >('GET', `/api/v1/guilds/${guild}/audit-logs`);
        return rows.body.find((f) => f.action === 'automod_block');
      });
      expect(entry.actor?.id).toBe(luis.id);
      expect(entry.targetId).toBe(general);

      // The alert can't be deleted or edited by whoever triggered it (its "author"), but a moderator can.
      expect(
        (await byLuis('DELETE', `/api/v1/channels/${alerts}/messages/${alert.id}`)).status,
      ).toBe(403);
      expect(
        (
          await byLuis('PATCH', `/api/v1/channels/${alerts}/messages/${alert.id}`, {
            content: 'x',
          })
        ).status,
      ).toBe(404);
    });

    it('what doesn’t match goes through, and so do the allowed exceptions', async () => {
      await clearRateLimits();
      expect((await send(byLuis, general, 'tontorrón no es tonto?')).status).toBe(403);
      expect((await send(byLuis, general, 'un tontorrón')).status).toBe(201);
      expect((await send(byLuis, general, 'feofeo')).status).toBe(201);
      expect((await send(byLuis, general, 'qué feote')).status).toBe(403);
    });

    it('the owner, an exempt role, an exempt channel and an exempt category go through', async () => {
      await clearRateLimits();
      expect((await send(byAna, general, 'tonto')).status).toBe(201);
      expect((await send(byCarla, general, 'tonto')).status).toBe(201);
      expect((await send(byLuis, quiet, 'tonto')).status).toBe(201);
      expect((await send(byLuis, inCategory, 'tonto')).status).toBe(201);
    });

    it('blocks on edit, and the message stays as it was', async () => {
      await clearRateLimits();
      const good = await send(byLuis, general, 'hola, buenas');
      expect(good.status).toBe(201);
      const edited = await byLuis('PATCH', `/api/v1/channels/${general}/messages/${good.body.id}`, {
        content: 'hola, tonto',
      });
      expect(edited.status).toBe(403);
      expect(edited.body.code).toBe(ErrorCode.AUTOMOD_BLOCKED);
      const [row] = await db
        .select({ content: schema.messages.content })
        .from(schema.messages)
        .where(eq(schema.messages.id, BigInt(good.body.id)))
        .limit(1);
      expect(row?.content).toBe('hola, buenas');
    });

    it('turning it off, changing it or deleting it shows up in the next message', async () => {
      await clearRateLimits();
      const route = `/api/v1/guilds/${guild}/automod/rules/${rules[0] ?? ''}`;
      expect((await byAna<Rule>('PATCH', route, { enabled: false })).body.enabled).toBe(false);
      expect((await send(byLuis, general, 'tonto')).status).toBe(201);
      await byAna('PATCH', route, { enabled: true });
      expect((await send(byLuis, general, 'tonto')).status).toBe(403);

      // The whole rule: it's no longer `tonto` but `bobo`. The type doesn't change.
      const changed = await byAna<Rule>('PATCH', route, {
        name: 'Palabrotas',
        type: 'keyword',
        config: { keywords: ['bobo'] },
        actions: [{ type: 'block' }],
      });
      expect(changed.status).toBe(200);
      expect((await send(byLuis, general, 'tonto')).status).toBe(201);
      expect((await send(byLuis, general, 'bobo')).status).toBe(403);
      expect(
        (
          await byAna('PATCH', route, {
            name: 'x',
            type: 'links',
            config: {},
            actions: [{ type: 'block' }],
          })
        ).status,
      ).toBe(400);

      await clearRateLimits();
      expect((await byAna('DELETE', route)).status).toBe(204);
      expect((await send(byLuis, general, 'bobo')).status).toBe(201);
      expect((await byAna('DELETE', route)).status).toBe(404);
      rules.shift();
    });
  });

  describe('links, invites and mentions', () => {
    beforeAll(async () => {
      for (const rule of [
        {
          name: 'Enlaces',
          type: 'links',
          config: { allowedDomains: ['youtube.com'] },
          actions: [{ type: 'block' }],
        },
        { name: 'Invitaciones', type: 'invites', config: {}, actions: [{ type: 'block' }] },
        {
          name: 'Menciones',
          type: 'mention_spam',
          config: { maxMentions: 2 },
          actions: [{ type: 'block' }],
        },
      ]) {
        const created = await createRule(rule);
        expect(created.status).toBe(201);
        rules.push(created.body.id);
      }
      await clearRateLimits();
    });

    it('links: the allowed ones go through, the rest don’t', async () => {
      expect((await send(byLuis, general, 'https://www.youtube.com/watch?v=x')).status).toBe(201);
      const outside = await send(byLuis, general, 'mira https://youtube.com@malo.com/x');
      expect(outside.status).toBe(403);
      expect(outside.body.details?.automod?.['ruleType']).toBe('links');
    });

    it('invites: this server’s goes through; another’s and Discord’s don’t', async () => {
      await clearRateLimits();
      const own = `${WEB.origin}/invite/${ownInvite}`;
      const foreign = `${WEB.origin}/invite/${foreignInvite}`;
      expect((await send(byLuis, general, `ven: ${own}`)).status).toBe(201);
      const other = await send(byLuis, general, `ven: ${foreign}`);
      expect(other.status).toBe(403);
      expect(other.body.details?.automod?.['ruleType']).toBe('invites');
      expect((await send(byLuis, general, 'discord.gg/abcdef')).status).toBe(403);
    });

    it('mentions: more than the maximum, blocked, with the maximum in the details', async () => {
      await clearRateLimits();
      expect((await send(byLuis, general, `<@${ana.id}> <@${carla.id}>`)).status).toBe(201);
      const many = await send(byLuis, general, `<@${ana.id}> <@${carla.id}> @everyone`);
      expect(many.status).toBe(403);
      expect(many.body.details?.automod).toMatchObject({
        ruleType: 'mention_spam',
        maxMentions: 2,
      });
    });

    it('a rule that only alerts lets the message through and alerts', async () => {
      await clearRateLimits();
      const alertOnly = await createRule({
        name: 'Solo avisa',
        type: 'keyword',
        config: { keywords: ['ojo'] },
        actions: [{ type: 'alert', channelId: alerts }],
      });
      rules.push(alertOnly.body.id);
      const sent = await send(byLuis, general, 'ojo con esto');
      expect(sent.status).toBe(201);
      const alert = await until(async () => {
        const list = await byAna<Message[]>('GET', `/api/v1/channels/${alerts}/messages`);
        return list.body.find((m) => m.type === 'automod_alert' && m.content === 'ojo con esto');
      });
      expect(alert.automod?.blocked).toBe(false);
    });
  });

  describe('timeout (the timeout action)', () => {
    let dani: User;
    let byDani: ReturnType<typeof as>;

    beforeAll(async () => {
      dani = await createUser();
      byDani = as(dani);
      expect((await byDani('POST', `/api/v1/invites/${ownInvite}`)).status).toBe(200);
    });

    it('validates the duration: from 1 s to 28 days', async () => {
      const tooLong = await createRule({
        name: 'Demasiado',
        type: 'keyword',
        config: { keywords: ['x'] },
        actions: [{ type: 'timeout', durationSeconds: 28 * 86_400 + 1 }],
      });
      expect(tooLong.status).toBe(400);
      const zero = await createRule({
        name: 'Nada',
        type: 'keyword',
        config: { keywords: ['x'] },
        actions: [{ type: 'timeout', durationSeconds: 0 }],
      });
      expect(zero.status).toBe(400);
    });

    it('blocks, times out the sender and logs it with the rule in the audit log', async () => {
      await clearRateLimits();
      const rule = await createRule({
        name: 'Castigo',
        type: 'keyword',
        config: { keywords: ['castigo'] },
        actions: [{ type: 'block' }, { type: 'timeout', durationSeconds: 60 }],
      });
      expect(rule.status).toBe(201);
      rules.push(rule.body.id);

      const before = Date.now();
      const blocked = await send(byDani, general, 'esto es un castigo');
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe(ErrorCode.AUTOMOD_BLOCKED);

      // It happens in the background: wait until the column is set.
      const timedOutUntil = await until(async () => {
        const [row] = await db
          .select({ until: schema.guildMembers.communicationDisabledUntil })
          .from(schema.guildMembers)
          .where(
            and(
              eq(schema.guildMembers.guildId, BigInt(guild)),
              eq(schema.guildMembers.userId, BigInt(dani.id)),
            ),
          )
          .limit(1);
        return row?.until;
      });
      expect(timedOutUntil.getTime()).toBeGreaterThanOrEqual(before + 59_000);
      expect(timedOutUntil.getTime()).toBeLessThanOrEqual(Date.now() + 61_000);

      // Timed out: they can no longer write anything, not even what AutoMod would let through.
      await clearRateLimits();
      const after = await send(byDani, general, 'hola');
      expect(after.status).toBe(403);
      expect(after.body.code).toBe(ErrorCode.MEMBER_TIMED_OUT);

      const entry = await until(async () => {
        const [row] = await db
          .select({ actorId: schema.auditLogs.actorId, changes: schema.auditLogs.changes })
          .from(schema.auditLogs)
          .where(
            and(
              eq(schema.auditLogs.guildId, BigInt(guild)),
              eq(schema.auditLogs.action, 'member_timeout'),
              eq(schema.auditLogs.targetId, BigInt(dani.id)),
            ),
          )
          .limit(1);
        return row;
      });
      expect(entry.actorId?.toString()).toBe(dani.id);
      expect(entry.changes).toMatchObject({
        rule: { before: null, after: { id: rule.body.id, name: 'Castigo', type: 'keyword' } },
      });
    });
  });

  it(`no more than ${String(AUTOMOD_MAX_RULES)} rules per server`, async () => {
    await sql`delete from automod_rules where guild_id = ${guild}`;
    for (let i = 0; i < AUTOMOD_MAX_RULES; i++) {
      const created = await createRule({
        name: `Regla ${String(i)}`,
        type: 'invites',
        config: {},
        actions: [{ type: 'block' }],
      });
      expect(created.status).toBe(201);
    }
    const oneMore = await createRule({
      name: 'Una más',
      type: 'invites',
      config: {},
      actions: [{ type: 'block' }],
    });
    expect(oneMore.status).toBe(400);
    expect(oneMore.body.code).toBe(ErrorCode.AUTOMOD_RULE_LIMIT_REACHED);
    const list = await byAna<Rule[]>('GET', `/api/v1/guilds/${guild}/automod/rules`);
    expect(list.body).toHaveLength(AUTOMOD_MAX_RULES);
  });
});
