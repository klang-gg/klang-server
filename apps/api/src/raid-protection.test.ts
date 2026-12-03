import { eq, inArray, schema } from '@klang/db';
import { ErrorCode, Permission, recentJoinsKey } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Raid protection (docs/02, raid protection; docs/04, verification level),
 * against the real API (the one in `.env`): the verification level when writing, the
 * minimum account age to join by invite and through Discovery, pausing joins, the
 * automatic alert that pauses them and notifies, who changes all this, and that the owner
 * and the moderators aren't locked out.
 *
 * What the clock doesn't let us test in a moment (an account from an hour ago, a server
 * from two days ago) is set by hand in the database, **before** the API looks at it for
 * the first time. Only what's created here is deleted: the servers (their members and
 * invites go with them in cascade).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface ApiResult {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

const createdServers: bigint[] = [];

async function createUser(registered = false): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  if (registered) {
    const username = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username,
        displayName: 'Raids',
        email: `${username}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!registration.ok) {
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
    }
  }
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResult> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

interface Server {
  id: string;
  channels: { id: string; type: string }[];
  verificationLevel: string;
  raidAlerts: boolean;
  joinsPause: { until: string | null; automatic: boolean } | null;
}

/** Changes by hand what the clock doesn't let us test: an account's age. */
async function accountFrom(user: User, ms: number): Promise<void> {
  await db
    .update(schema.users)
    .set({ createdAt: new Date(Date.now() - ms) })
    .where(eq(schema.users.id, BigInt(user.id)));
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A server of Ana's (registered, from a year ago) and its invite. */
async function setup() {
  const ana = await createUser(true);
  await accountFrom(ana, 365 * DAY);
  const asAna = actingAs(ana);
  const server = (await asAna('POST', '/api/v1/guilds', { name: 'Contra raids' }))
    .body as unknown as Server;
  createdServers.push(BigInt(server.id));
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const code = String(
    (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
  );
  return { ana, asAna, server, general, code };
}

/** Someone who joins through the invite, with whatever account is given. */
async function joins(code: string, user?: User): Promise<User> {
  const person = user ?? (await createUser());
  const inside = await actingAs(person)('POST', `/api/v1/invites/${code}`);
  expect(inside.status).toBe(200);
  return person;
}

const level = (m: Awaited<ReturnType<typeof setup>>, verificationLevel: string) =>
  m.asAna('PATCH', `/api/v1/guilds/${m.server.id}`, { verificationLevel });

const write = (person: User, channel: string, content = 'hola') =>
  actingAs(person)('POST', `/api/v1/channels/${channel}/messages`, { content });

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

afterAll(async () => {
  if (createdServers.length > 0) {
    await db.delete(schema.guilds).where(inArray(schema.guilds.id, createdServers));
    for (const id of createdServers) await valkey.del(recentJoinsKey(id.toString()));
  }
  await sql.end();
  valkey.disconnect();
});

describe('the verification level', () => {
  it('a new server is born without a level, without a minimum, without a pause and with the alert on', async () => {
    const m = await setup();
    expect(m.server.verificationLevel).toBe('none');
    expect(m.server.raidAlerts).toBe(true);
    expect(m.server.joinsPause).toBeNull();
  });

  it('"registered": a guest can\'t write, react or be "typing", and is told what\'s missing', async () => {
    const m = await setup();
    const luis = await joins(m.code);
    // First he writes: without a level, he can (and the access cache fills up).
    const before = await write(luis, m.general);
    expect(before.status).toBe(201);
    const message = String(before.body?.['id']);

    expect((await level(m, 'registered')).status).toBe(200);

    // The change drops the cache: the next one already knows.
    const now = await write(luis, m.general);
    expect(now.status).toBe(403);
    expect(now.body?.['code']).toBe(ErrorCode.VERIFICATION_REQUIRED);
    expect(now.body?.['details']).toMatchObject({
      verification: { level: 'registered', requirement: 'registered', until: null },
    });

    const reaction = await actingAs(luis)(
      'PUT',
      `/api/v1/channels/${m.general}/messages/${message}/reactions/${encodeURIComponent('👍')}/@me`,
    );
    expect(reaction.status).toBe(403);
    expect(reaction.body?.['code']).toBe(ErrorCode.VERIFICATION_REQUIRED);

    const typing = await actingAs(luis)('POST', `/api/v1/channels/${m.general}/typing`);
    expect(typing.status).toBe(403);
    expect(typing.body?.['code']).toBe(ErrorCode.VERIFICATION_REQUIRED);

    // Nor requesting an attachment upload: it would take up storage without being able to send it.
    const attachment = await actingAs(luis)('POST', `/api/v1/channels/${m.general}/attachments`, {
      filename: 'raid.png',
      contentType: 'image/png',
      sizeBytes: 1024,
    });
    expect(attachment.status).toBe(403);
    expect(attachment.body?.['code']).toBe(ErrorCode.VERIFICATION_REQUIRED);

    // Reading still works: it limits writing, not joining or reading.
    expect((await actingAs(luis)('GET', `/api/v1/channels/${m.general}/messages`)).status).toBe(
      200,
    );
    // The owner always writes.
    expect((await write(m.ana, m.general)).status).toBe(201);
  });

  it('"email": a registered account without a verified email, no; with it verified, yes', async () => {
    const m = await setup();
    const unverified = await joins(m.code, await createUser(true));
    const verified = await createUser(true);
    await db
      .update(schema.users)
      .set({ emailVerified: true })
      .where(eq(schema.users.id, BigInt(verified.id)));
    await joins(m.code, verified);
    expect((await level(m, 'email')).status).toBe(200);

    const fails = await write(unverified, m.general);
    expect(fails.status).toBe(403);
    expect((fails.body?.['details'] as { verification: unknown }).verification).toMatchObject({
      level: 'email',
      requirement: 'email',
      until: null,
    });
    expect((await write(verified, m.general)).status).toBe(201);
  });

  it('"account older than 10 min": a new account waits, and is told until when', async () => {
    const m = await setup();
    const fresh = await createUser(true);
    await db
      .update(schema.users)
      .set({ emailVerified: true })
      .where(eq(schema.users.id, BigInt(fresh.id)));
    const old = await createUser(true);
    await db
      .update(schema.users)
      .set({ emailVerified: true, createdAt: new Date(Date.now() - HOUR) })
      .where(eq(schema.users.id, BigInt(old.id)));
    await joins(m.code, fresh);
    await joins(m.code, old);
    expect((await level(m, 'account_age')).status).toBe(200);

    const fails = await write(fresh, m.general);
    expect(fails.status).toBe(403);
    const { verification } = fails.body?.['details'] as {
      verification: { requirement: string; until: string };
    };
    expect(verification.requirement).toBe('account_age');
    const remaining = Date.parse(verification.until) - Date.now();
    expect(remaining).toBeGreaterThan(8 * 60_000);
    expect(remaining).toBeLessThanOrEqual(10 * 60_000);

    expect((await write(old, m.general)).status).toBe(201);
  });

  it('"member for more than 10 min": whoever just joined waits; whoever has been there a while, doesn\'t', async () => {
    const m = await setup();
    const newcomer = await createUser(true);
    const veteran = await createUser(true);
    for (const person of [newcomer, veteran]) {
      await db
        .update(schema.users)
        .set({ emailVerified: true, createdAt: new Date(Date.now() - DAY) })
        .where(eq(schema.users.id, BigInt(person.id)));
      await joins(m.code, person);
    }
    await db
      .update(schema.guildMembers)
      .set({ joinedAt: new Date(Date.now() - HOUR) })
      .where(eq(schema.guildMembers.userId, BigInt(veteran.id)));
    expect((await level(m, 'member_age')).status).toBe(200);

    const fails = await write(newcomer, m.general);
    expect(fails.status).toBe(403);
    expect(
      (fails.body?.['details'] as { verification: { requirement: string } }).verification
        .requirement,
    ).toBe('member_age');
    expect((await write(veteran, m.general)).status).toBe(201);
  });

  it("the owner and whoever has a role (moderation or any other) aren't locked out", async () => {
    const m = await setup();
    const mod = await joins(m.code);
    const withRole = await joins(m.code);
    const modRole = (
      await m.asAna('POST', `/api/v1/guilds/${m.server.id}/roles`, {
        name: 'Mods',
        permissions: (Permission.MANAGE_MESSAGES | Permission.KICK_MEMBERS).toString(),
      })
    ).body?.['id'];
    const anyRole = (
      await m.asAna('POST', `/api/v1/guilds/${m.server.id}/roles`, { name: 'Miembros' })
    ).body?.['id'];
    await m.asAna(
      'PUT',
      `/api/v1/guilds/${m.server.id}/members/${mod.id}/roles/${String(modRole)}`,
    );
    await m.asAna(
      'PUT',
      `/api/v1/guilds/${m.server.id}/members/${withRole.id}/roles/${String(anyRole)}`,
    );
    const noRole = await joins(m.code);
    expect((await level(m, 'member_age')).status).toBe(200);

    expect((await write(m.ana, m.general)).status).toBe(201);
    expect((await write(mod, m.general)).status).toBe(201);
    expect((await write(withRole, m.general)).status).toBe(201);
    expect((await write(noRole, m.general)).status).toBe(403);
  });

  it('only MANAGE_GUILD changes it, and it goes into the audit log with the previous value', async () => {
    const m = await setup();
    const luis = await joins(m.code);
    const attempt = await actingAs(luis)('PATCH', `/api/v1/guilds/${m.server.id}`, {
      verificationLevel: 'none',
    });
    expect(attempt.status).toBe(403);

    // With a role that grants MANAGE_GUILD, yes.
    const manager = (
      await m.asAna('POST', `/api/v1/guilds/${m.server.id}/roles`, {
        name: 'Gestión',
        permissions: Permission.MANAGE_GUILD.toString(),
      })
    ).body?.['id'];
    await m.asAna(
      'PUT',
      `/api/v1/guilds/${m.server.id}/members/${luis.id}/roles/${String(manager)}`,
    );
    const change = await actingAs(luis)('PATCH', `/api/v1/guilds/${m.server.id}`, {
      verificationLevel: 'email',
      minAccountAgeSeconds: 3600,
      raidAlerts: false,
    });
    expect(change.status).toBe(200);
    expect(change.body).toMatchObject({
      verificationLevel: 'email',
      minAccountAgeSeconds: 3600,
      raidAlerts: false,
    });

    // What isn't in the menu doesn't work.
    expect(
      (await m.asAna('PATCH', `/api/v1/guilds/${m.server.id}`, { minAccountAgeSeconds: 120 }))
        .status,
    ).toBe(400);
    expect(
      (await m.asAna('PATCH', `/api/v1/guilds/${m.server.id}`, { verificationLevel: 'phone' }))
        .status,
    ).toBe(400);

    const auditLog = (await m.asAna('GET', `/api/v1/guilds/${m.server.id}/audit-logs`))
      .body as unknown as { action: string; actor: { id: string } | null; changes: unknown }[];
    const safety = auditLog.find((e) => e.action === 'guild_safety_update');
    expect(safety?.actor?.id).toBe(luis.id);
    expect(safety?.changes).toMatchObject({
      verificationLevel: { before: 'none', after: 'email' },
      minAccountAgeSeconds: { before: 0, after: 3600 },
      raidAlerts: { before: true, after: false },
    });
  });

  it('a "mutual servers only" DM doesn\'t open through a server whose level you don\'t meet', async () => {
    const m = await setup();
    const marta = await joins(m.code, await createUser(true));
    await actingAs(marta)('PATCH', '/api/v1/users/@me/settings', {
      directMessagesFrom: 'mutual_servers',
    });
    const guest = await joins(m.code);
    expect((await level(m, 'registered')).status).toBe(200);

    const closed = await actingAs(guest)('POST', '/api/v1/users/@me/channels', {
      recipientIds: [marta.id],
    });
    expect(closed.status).toBe(403);
    expect(closed.body?.['code']).toBe(ErrorCode.NO_MUTUAL_SERVER);

    // Without a level, the mutual server counts again.
    expect((await level(m, 'none')).status).toBe(200);
    expect(
      (await actingAs(guest)('POST', '/api/v1/users/@me/channels', { recipientIds: [marta.id] }))
        .status,
    ).toBe(200);
  });
});

describe('the minimum account age to join', () => {
  it("by invite: a new account doesn't get in and is told when it can; an old one, yes", async () => {
    const m = await setup();
    expect(
      (await m.asAna('PATCH', `/api/v1/guilds/${m.server.id}`, { minAccountAgeSeconds: 3600 }))
        .status,
    ).toBe(200);

    const fresh = await createUser();
    const rejected = await actingAs(fresh)('POST', `/api/v1/invites/${m.code}`);
    expect(rejected.status).toBe(403);
    expect(rejected.body?.['code']).toBe(ErrorCode.ACCOUNT_TOO_NEW);
    const details = rejected.body?.['details'] as { minAccountAgeSeconds: number; until: string };
    expect(details.minAccountAgeSeconds).toBe(3600);
    expect(Date.parse(details.until) - Date.now()).toBeGreaterThan(55 * 60_000);

    // The invite view says so before clicking.
    const view = await actingAs(fresh)('GET', `/api/v1/invites/${m.code}`);
    expect(view.body?.['minAccountAgeSeconds']).toBe(3600);

    // An anonymous account that registers counts from when it was created: the one from two
    // hours ago gets in.
    const old = await createUser();
    await accountFrom(old, 2 * HOUR);
    expect((await actingAs(old)('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
  });

  it('through Discovery, the same', async () => {
    const m = await setup();
    // So that it shows up in Discovery without gathering ten accounts: featured by the staff.
    await db
      .update(schema.guilds)
      .set({
        discoverable: true,
        discoveryDescription: 'Un servidor para probar los raids.',
        discoveryCategory: 'community',
        discoveryFeaturedAt: new Date(),
        minAccountAgeSeconds: 86_400,
      })
      .where(eq(schema.guilds.id, BigInt(m.server.id)));

    const fresh = await createUser();
    const rejected = await actingAs(fresh)('PUT', `/api/v1/guilds/${m.server.id}/members/@me`);
    expect(rejected.status).toBe(403);
    expect(rejected.body?.['code']).toBe(ErrorCode.ACCOUNT_TOO_NEW);

    await accountFrom(fresh, 2 * DAY);
    expect((await actingAs(fresh)('PUT', `/api/v1/guilds/${m.server.id}/members/@me`)).status).toBe(
      200,
    );
  });

  it("whoever is already inside isn't affected: using the invite again isn't joining", async () => {
    const m = await setup();
    const luis = await joins(m.code);
    await m.asAna('PATCH', `/api/v1/guilds/${m.server.id}`, { minAccountAgeSeconds: 604_800 });
    expect((await actingAs(luis)('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
    expect((await write(luis, m.general)).status).toBe(201);
  });
});

describe('pausing joins', () => {
  it('nobody new gets in while it lasts; the invite stays and works on resuming', async () => {
    const m = await setup();
    const pause = await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/join-pause`, {
      durationSeconds: 3600,
    });
    expect(pause.status).toBe(200);
    const active = pause.body?.['joinsPause'] as { until: string; automatic: boolean };
    expect(active.automatic).toBe(false);
    expect(Date.parse(active.until) - Date.now()).toBeGreaterThan(59 * 60_000);

    const luis = await createUser();
    const view = await actingAs(luis)('GET', `/api/v1/invites/${m.code}`);
    expect(view.status).toBe(200);
    expect(view.body?.['joinsPaused']).toEqual({ until: active.until });

    const rejected = await actingAs(luis)('POST', `/api/v1/invites/${m.code}`);
    expect(rejected.status).toBe(403);
    expect(rejected.body?.['code']).toBe(ErrorCode.JOINS_PAUSED);
    expect(rejected.body?.['details']).toMatchObject({ until: active.until });

    const resumed = await m.asAna('DELETE', `/api/v1/guilds/${m.server.id}/join-pause`);
    expect(resumed.status).toBe(200);
    expect(resumed.body?.['joinsPause']).toBeNull();
    expect((await actingAs(luis)('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
  });

  it('until resumed: without a time, also for the public page', async () => {
    const m = await setup();
    await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/join-pause`, { durationSeconds: null });
    const publicPage = await fetch(`${API}/api/v1/public/invites/${m.code}`, { headers: ORIGIN });
    expect(((await publicPage.json()) as Record<string, unknown>)['joinsPaused']).toEqual({
      until: null,
    });
    const rejected = await actingAs(await createUser())('POST', `/api/v1/invites/${m.code}`);
    expect(rejected.body).toMatchObject({ code: ErrorCode.JOINS_PAUSED, details: { until: null } });
  });

  it('only with MANAGE_GUILD, only the menu durations, and into the audit log', async () => {
    const m = await setup();
    const luis = await joins(m.code);
    expect(
      (
        await actingAs(luis)('PUT', `/api/v1/guilds/${m.server.id}/join-pause`, {
          durationSeconds: 3600,
        })
      ).status,
    ).toBe(403);
    expect(
      (await actingAs(luis)('DELETE', `/api/v1/guilds/${m.server.id}/join-pause`)).status,
    ).toBe(403);
    expect(
      (
        await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/join-pause`, {
          durationSeconds: 60,
        })
      ).status,
    ).toBe(400);

    await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/join-pause`, { durationSeconds: 21_600 });
    await m.asAna('DELETE', `/api/v1/guilds/${m.server.id}/join-pause`);
    const auditLog = (await m.asAna('GET', `/api/v1/guilds/${m.server.id}/audit-logs`))
      .body as unknown as { action: string; actor: { id: string } | null; changes: unknown }[];
    expect(auditLog.map((e) => e.action).slice(0, 2)).toEqual([
      'guild_joins_resume',
      'guild_joins_pause',
    ]);
    const pause = auditLog.find((e) => e.action === 'guild_joins_pause');
    expect(pause?.actor?.id).toBe(m.ana.id);
    expect((pause?.changes as { until: { before: unknown } }).until.before).toBeNull();
  });
});

describe('the automatic raid alert', () => {
  /** A server from two days ago (outside the 24 h grace period) with the alert as given. */
  async function oldServer(alert = true) {
    const m = await setup();
    await db
      .update(schema.guilds)
      .set({ createdAt: new Date(Date.now() - 2 * DAY), raidAlerts: alert })
      .where(eq(schema.guilds.id, BigInt(m.server.id)));
    return m;
  }

  /** Until the API (in the background) writes the pause, or gives up. */
  async function pauseInTheDatabase(guildId: string) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const [row] = await db
        .select({
          until: schema.guilds.joinsPausedUntil,
          byAlert: schema.guilds.joinsPausedByAlert,
        })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, BigInt(guildId)))
        .limit(1);
      if (row?.until) return row;
      await wait(100);
    }
    return null;
  }

  it('15 joins in a minute pause joins for an hour, log it and notify whoever manages', async () => {
    const m = await oldServer();
    // What's published on the server's channel, to see the notice (the gateway filters it
    // afterwards by MANAGE_GUILD).
    const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
    const notices: { event: string; data: Record<string, unknown> }[] = [];
    listener.on('message', (_channel: string, raw: string) => {
      notices.push(JSON.parse(raw) as { event: string; data: Record<string, unknown> });
    });
    await listener.subscribe(`guild:${m.server.id}`);

    try {
      const people = await Promise.all(Array.from({ length: 15 }, () => createUser()));
      for (const person of people) await joins(m.code, person);

      const pause = await pauseInTheDatabase(m.server.id);
      expect(pause?.byAlert).toBe(true);
      const remaining = (pause?.until?.getTime() ?? 0) - Date.now();
      expect(remaining).toBeGreaterThan(58 * 60_000);
      expect(remaining).toBeLessThanOrEqual(60 * 60_000);

      // The next one doesn't get in.
      const rejected = await actingAs(await createUser())('POST', `/api/v1/invites/${m.code}`);
      expect(rejected.body?.['code']).toBe(ErrorCode.JOINS_PAUSED);

      // In the audit log, without an actor: the system did it.
      const auditLog = (await m.asAna('GET', `/api/v1/guilds/${m.server.id}/audit-logs`))
        .body as unknown as { action: string; actor: unknown; changes: unknown }[];
      const alert = auditLog.find((e) => e.action === 'guild_raid_alert');
      expect(alert?.actor).toBeNull();
      expect(alert?.changes).toMatchObject({
        joins: { before: null, after: 15 },
        window: { before: null, after: 60 },
      });

      // The state, to everyone with GUILD_UPDATE; the notice, with GUILD_RAID_ALERT.
      for (let attempt = 0; attempt < 20 && notices.length === 0; attempt++) await wait(50);
      await wait(200);
      const update = notices.find(
        (a) => a.event === 'GUILD_UPDATE' && a.data['joinsPause'] !== null,
      );
      expect(update?.data['joinsPause']).toMatchObject({ automatic: true });
      const notice = notices.find((a) => a.event === 'GUILD_RAID_ALERT');
      expect(notice?.data).toMatchObject({ guildId: m.server.id, joins: 15, windowSeconds: 60 });

      // Whoever manages resumes it, and people get in again.
      expect((await m.asAna('DELETE', `/api/v1/guilds/${m.server.id}/join-pause`)).status).toBe(
        200,
      );
      expect((await actingAs(await createUser())('POST', `/api/v1/invites/${m.code}`)).status).toBe(
        200,
      );
    } finally {
      listener.disconnect();
    }
  }, 30_000);

  it("fewer than 15 don't trigger it, nor when it's off, nor in the server's first 24 h", async () => {
    const few = await oldServer();
    for (let i = 0; i < 14; i++) await joins(few.code);

    const off = await oldServer(false);
    for (let i = 0; i < 16; i++) await joins(off.code);

    // Just created: that's when a community moving over joins all at once.
    const fresh = await setup();
    for (let i = 0; i < 16; i++) await joins(fresh.code);

    await wait(800);
    const rows = await db
      .select({ until: schema.guilds.joinsPausedUntil })
      .from(schema.guilds)
      .where(
        inArray(schema.guilds.id, [
          BigInt(few.server.id),
          BigInt(off.server.id),
          BigInt(fresh.server.id),
        ]),
      );
    expect(rows.map((f) => f.until)).toEqual([null, null, null]);
  }, 60_000);
});
