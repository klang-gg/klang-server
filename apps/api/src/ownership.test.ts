import { and, desc, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode } from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * Transferring a server's ownership (docs/02, ownership transfer), against the real API
 * (the one in `.env`): only the owner, to a registered member, with the password (and the 2FA
 * code); the audit log, `GUILD_UPDATE` with the new `ownerId` and the permission invalidation
 * on both channel names; what each one can do afterwards; and the account deletion that it
 * unblocks.
 *
 * Only touches what these tests create: their people and their servers.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'una-contraseña-larga';

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}
interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function anonymous(): Promise<User> {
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
  const me = (await (
    await fetch(`${API}/api/v1/users/@me`, { headers: { ...WEB, cookie } })
  ).json()) as { id: string; username: string };
  return { cookie, id: me.id, username: me.username };
}

async function registered(): Promise<User> {
  const guest = await anonymous();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const username = `own${suffix}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie: guest.cookie },
    body: JSON.stringify({
      username,
      displayName: 'Dueña',
      email: `${username}@ejemplo.com`,
      password: PASSWORD,
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  return { ...guest, username };
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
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
      body: (text === '' ? null : JSON.parse(text)) as ApiResponse['body'],
    };
  };
}

/** What's published on some Valkey channels: the server's and the invalidations. */
async function listen(channels: readonly string[]) {
  const listener = valkey.duplicate();
  const received: { channel: string; message: string }[] = [];
  listener.on('message', (channel: string, message: string) => {
    received.push({ channel, message });
  });
  await listener.subscribe(...channels);
  return { received, close: () => listener.quit() };
}

async function until<T>(read: () => Promise<T | null | undefined> | T | null | undefined) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('It did not arrive in time.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function clearRateLimits(): Promise<void> {
  for (const pattern of [
    'rl:guild-create*',
    'rl:invite*',
    'rl:transfer-ownership*',
    'rl:delete-account*',
  ]) {
    let cursor = '0';
    do {
      const [next, keys] = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await valkey.del(...keys);
    } while (cursor !== '0');
  }
}

/** A server of `owner`'s with `members` inside, and its text channel. */
async function serverWith(owner: User, members: readonly User[]) {
  const created = await as(owner)('POST', '/api/v1/guilds', { name: 'Propiedad' });
  expect(created.status).toBe(201);
  const body = created.body as { id: string; channels: { id: string; type: string }[] };
  const channel = body.channels.find((c) => c.type === 'text')?.id ?? '';
  const { code } = (await as(owner)('POST', `/api/v1/channels/${channel}/invites`, {})).body as {
    code: string;
  };
  for (const member of members) {
    expect((await as(member)('POST', `/api/v1/invites/${code}`)).status).toBeLessThan(300);
  }
  return { id: body.id, channel };
}

async function ownerOf(guildId: string): Promise<string | null> {
  const [row] = await db
    .select({ ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, BigInt(guildId)))
    .limit(1);
  return row?.ownerId?.toString() ?? null;
}

describe('transferring a server’s ownership', () => {
  let ana: User;
  let bea: User;
  let carla: User;
  let guest: User;
  let outsider: User;
  const cleanup: { owner: User; guildId: string }[] = [];

  beforeAll(async () => {
    [ana, bea, carla, guest, outsider] = await Promise.all([
      registered(),
      registered(),
      registered(),
      anonymous(),
      registered(),
    ]);
  }, 30_000);

  beforeEach(async () => {
    await clearRateLimits();
  });

  afterAll(async () => {
    for (const { owner, guildId } of cleanup) {
      const current = await ownerOf(guildId);
      const by = [ana, bea, carla].find((user) => user.id === current) ?? owner;
      await as(by)('DELETE', `/api/v1/guilds/${guildId}`);
    }
  });

  it('hands it over: Postgres, the audit log, GUILD_UPDATE and the invalidations', async () => {
    const server = await serverWith(ana, [bea, carla]);
    cleanup.push({ owner: ana, guildId: server.id });
    const listening = await listen([
      `guild:${server.id}`,
      'perms:invalidate',
      'perms:invalidar',
      'access:invalidate',
    ]);
    try {
      const done = await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
        userId: bea.id,
        password: PASSWORD,
      });
      expect(done.status).toBe(200);
      expect(done.body?.['ownerId']).toBe(bea.id);
      expect(await ownerOf(server.id)).toBe(bea.id);

      // Everyone in the server learns it, with what's the same for everyone.
      const update = await until(() =>
        listening.received.find(
          (r) =>
            r.channel === `guild:${server.id}` &&
            (JSON.parse(r.message) as { event: string }).event === GatewayEvent.GUILD_UPDATE,
        ),
      );
      expect((JSON.parse(update.message) as { data: { ownerId: string } }).data.ownerId).toBe(
        bea.id,
      );
      // And the gateways rebuild everyone's view.
      const notice = await until(() =>
        listening.received.find(
          (r) =>
            r.channel === 'perms:invalidate' &&
            (JSON.parse(r.message) as { guildId?: string }).guildId === server.id,
        ),
      );
      expect(JSON.parse(notice.message)).toEqual({ guildId: server.id });
      await until(() => listening.received.find((r) => r.channel === 'access:invalidate'));
      // Only by its English name since 0.0.21 (`perms:invalidar` up to 0.0.20).
      expect(listening.received.filter((r) => r.channel === 'perms:invalidar')).toEqual([]);
    } finally {
      await listening.close();
    }

    // One line in the audit log: who, to whom and from whom to whom.
    const [line] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.guildId, BigInt(server.id)),
          eq(schema.auditLogs.action, 'guild_owner_transfer'),
        ),
      )
      .orderBy(desc(schema.auditLogs.id))
      .limit(1);
    expect(line?.actorId?.toString()).toBe(ana.id);
    expect(line?.targetId?.toString()).toBe(bea.id);
    expect(line?.changes).toMatchObject({ ownerId: { before: ana.id, after: bea.id } });
    // And the new owner sees it in Server settings › Audit log.
    const log = await as(bea)('GET', `/api/v1/guilds/${server.id}/audit-logs`);
    expect(log.status).toBe(200);
    const entries = log.body as unknown as { action: string; targetId: string }[];
    expect(entries[0]).toMatchObject({ action: 'guild_owner_transfer', targetId: bea.id });
  });

  it('afterwards, the new owner can do what only an owner does and the old one no longer', async () => {
    const server = await serverWith(ana, [bea]);
    cleanup.push({ owner: ana, guildId: server.id });
    expect(
      (
        await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
          userId: bea.id,
          password: PASSWORD,
        })
      ).status,
    ).toBe(200);

    // The old one keeps their roles (none here): without them, no MANAGE_GUILD.
    expect((await as(ana)('PATCH', `/api/v1/guilds/${server.id}`, { name: 'Mío' })).status).toBe(
      403,
    );
    expect((await as(bea)('PATCH', `/api/v1/guilds/${server.id}`, { name: 'Mío' })).status).toBe(
      200,
    );
    // Transferring again or deleting it: only the new owner.
    expect(
      (
        await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
          userId: ana.id,
          password: PASSWORD,
        })
      ).status,
    ).toBe(403);
    expect((await as(ana)('DELETE', `/api/v1/guilds/${server.id}`)).status).toBe(403);
    // The owner can't leave their server; the old one, now, can (and comes back to it fine).
    expect((await as(bea)('DELETE', `/api/v1/guilds/${server.id}/members/@me`)).status).toBe(403);
    expect((await as(ana)('DELETE', `/api/v1/guilds/${server.id}/members/@me`)).status).toBe(204);
  });

  it('wrong password, or 2FA without its code: nothing changes', async () => {
    const server = await serverWith(ana, [bea]);
    cleanup.push({ owner: ana, guildId: server.id });

    const wrong = await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
      userId: bea.id,
      password: 'no-es-la-mía',
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body?.['code']).toBe(ErrorCode.INVALID_CREDENTIALS);

    // With two-step verification, the code is asked for (and a bad one doesn't go through).
    await db
      .update(schema.users)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.users.id, BigInt(ana.id)));
    try {
      const withoutCode = await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
        userId: bea.id,
        password: PASSWORD,
      });
      expect(withoutCode.status).toBe(403);
      expect(withoutCode.body?.['code']).toBe(ErrorCode.INVALID_TWO_FACTOR_CODE);
      const badCode = await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
        userId: bea.id,
        password: PASSWORD,
        code: '000000',
      });
      expect(badCode.body?.['code']).toBe(ErrorCode.INVALID_TWO_FACTOR_CODE);
    } finally {
      await db
        .update(schema.users)
        .set({ twoFactorEnabled: false })
        .where(eq(schema.users.id, BigInt(ana.id)));
    }
    expect(await ownerOf(server.id)).toBe(ana.id);
  });

  it('only to a registered member: not outside, not a guest, not yourself', async () => {
    const server = await serverWith(ana, [bea, guest]);
    cleanup.push({ owner: ana, guildId: server.id });
    const attempt = (userId: string) =>
      as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, { userId, password: PASSWORD });

    for (const [userId, reason] of [
      [outsider.id, 'not_member'],
      [guest.id, 'anonymous'],
      [ana.id, 'self'],
      ['123456789', 'not_member'],
    ] as const) {
      const refused = await attempt(userId);
      expect(refused.status).toBe(400);
      expect(refused.body?.['code']).toBe(ErrorCode.OWNERSHIP_TRANSFER_NOT_ALLOWED);
      expect(refused.body?.['details']).toMatchObject({ reason, userId });
    }
    expect(await ownerOf(server.id)).toBe(ana.id);
  });

  it('only the owner asks, only in a server, and the body is closed', async () => {
    const server = await serverWith(ana, [bea, carla]);
    cleanup.push({ owner: ana, guildId: server.id });
    // A member, even if they guess the owner's password.
    expect(
      (
        await as(bea)('PUT', `/api/v1/guilds/${server.id}/owner`, {
          userId: carla.id,
          password: PASSWORD,
        })
      ).status,
    ).toBe(403);
    // Someone outside: as if it didn't exist.
    expect(
      (
        await as(outsider)('PUT', `/api/v1/guilds/${server.id}/owner`, {
          userId: outsider.id,
          password: PASSWORD,
        })
      ).status,
    ).toBe(404);
    // Anything else in the body, or a bad id, at the edge.
    expect(
      (
        await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
          userId: bea.id,
          password: PASSWORD,
          tier: 2,
        })
      ).status,
    ).toBe(400);
    expect(
      (await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, { userId: bea.id })).status,
    ).toBe(400);

    // A group is a guild too (docs/02), but it isn't transferred from here.
    await as(ana)('POST', '/api/v1/users/@me/relationships', { username: bea.username });
    await as(bea)('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    await as(ana)('POST', '/api/v1/users/@me/relationships', { username: carla.username });
    await as(carla)('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    const group = await as(ana)('POST', '/api/v1/users/@me/channels', {
      recipientIds: [bea.id, carla.id],
    });
    expect(group.status).toBeLessThan(300);
    const groupId = String(group.body?.['guildId']);
    expect(
      (
        await as(ana)('PUT', `/api/v1/guilds/${groupId}/owner`, {
          userId: bea.id,
          password: PASSWORD,
        })
      ).status,
    ).toBe(404);
    expect(await ownerOf(server.id)).toBe(ana.id);
  });

  it('has its own rate limit: each attempt is a guess at the password', async () => {
    const server = await serverWith(ana, [bea]);
    cleanup.push({ owner: ana, guildId: server.id });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (
          await as(ana)('PUT', `/api/v1/guilds/${server.id}/owner`, {
            userId: bea.id,
            password: 'otra-mal',
          })
        ).status,
      );
    }
    expect(statuses.slice(0, 5)).toEqual([403, 403, 403, 403, 403]);
    expect(statuses[5]).toBe(429);
  });

  it('deleting the account: blocked while owning a server with people, possible once transferred', async () => {
    const dora = await registered();
    const server = await serverWith(dora, [bea]);
    cleanup.push({ owner: bea, guildId: server.id });

    const blocked = await as(dora)('POST', '/api/v1/users/@me/deletion', { password: PASSWORD });
    expect(blocked.status).toBe(409);
    expect(blocked.body?.['code']).toBe(ErrorCode.ACCOUNT_OWNS_SERVERS);
    expect(blocked.body?.['details']).toMatchObject({
      servers: [{ id: server.id, name: 'Propiedad', memberCount: 2 }],
    });

    expect(
      (
        await as(dora)('PUT', `/api/v1/guilds/${server.id}/owner`, {
          userId: bea.id,
          password: PASSWORD,
        })
      ).status,
    ).toBe(200);
    const deletion = await as(dora)('POST', '/api/v1/users/@me/deletion', { password: PASSWORD });
    expect(deletion.status).toBe(200);
    expect(typeof deletion.body?.['scheduledFor']).toBe('string');
    // The server stays, with its new owner, when the account goes.
    expect(await ownerOf(server.id)).toBe(bea.id);
  });
});
