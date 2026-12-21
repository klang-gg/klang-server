import { eq, schema } from '@klang/db';
import {
  ErrorCode,
  MAX_ID,
  toCompatId,
  type AdminPage,
  type AdminServerDetail,
  type AdminServerRow,
  type AdminUserDetail,
  type AdminUserRow,
} from '@klang/shared';
import { beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';

/**
 * The staff panel's ids (Klang 0.0.32, U10): the app's "Copy ID" copies the compatible id
 * (docs/12, 11.1), so every id of `/api/admin/v1` takes it as well as the internal one, and the
 * People and Servers searches find by either. What can't be an id is nobody's: 404 or nothing.
 *
 * Against the real API (the one in `.env`), with staff granted in the database with 2FA and a
 * session that passed it, as in staff-panel.test.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface WithError {
  readonly code?: number;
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `i${suffix}`,
      displayName: 'Person',
      email: `i${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

function as(user: User, origin: { origin: string }) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the shape of the response, as in staff-panel.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...origin,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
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

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

describe('the staff panel takes both ids', () => {
  let panel: ReturnType<typeof as>;
  let person: User;
  let guildId: string;
  /** A compatible id that no account has: an internal id from the future, moved. */
  let nobody: string;

  beforeAll(async () => {
    const [admin, someone] = await Promise.all([staffMember('admin'), createUser()]);
    panel = as(admin, ADMIN);
    person = someone;
    const created = await as(person, WEB)<{ id: string }>('POST', '/api/v1/guilds', {
      name: 'Copied ids',
    });
    if (created.status !== 201) {
      throw new Error(`Could not create the server (HTTP ${String(created.status)}).`);
    }
    guildId = created.body.id;
    nobody = compat((BigInt(person.id) + (1n << 40n)).toString());
  });

  it('finds a person in People by the internal id and by the compatible one', async () => {
    for (const q of [person.id, compat(person.id), ` ${compat(person.id)} `]) {
      const found = await panel<AdminPage<AdminUserRow>>(
        'GET',
        `/api/admin/v1/users?q=${encodeURIComponent(q)}`,
      );
      expect(found.status).toBe(200);
      expect(found.body.items.map((u) => u.id)).toEqual([person.id]);
    }
  });

  it('finds a server in Servers by the internal id and by the compatible one', async () => {
    for (const q of [guildId, compat(guildId)]) {
      const found = await panel<AdminPage<AdminServerRow>>('GET', `/api/admin/v1/guilds?q=${q}`);
      expect(found.status).toBe(200);
      expect(found.body.items.map((g) => g.id)).toEqual([guildId]);
    }
  });

  it('finds nobody with a number that is nobody’s, and with one that can’t be an id', async () => {
    const oversized = (MAX_ID + 1n).toString();
    for (const q of [nobody, oversized, '99999999999999999999999', '-5']) {
      for (const list of ['users', 'guilds']) {
        const found = await panel<AdminPage<{ id: string }>>(
          'GET',
          `/api/admin/v1/${list}?q=${encodeURIComponent(q)}`,
        );
        expect(found.status).toBe(200);
        expect(found.body.items.map((row) => row.id)).not.toContain(person.id);
        expect(found.body.items.map((row) => row.id)).not.toContain(guildId);
      }
    }
  });

  it('opens a person and a server by the compatible id, answering with the internal one', async () => {
    const user = await panel<AdminUserDetail>('GET', `/api/admin/v1/users/${compat(person.id)}`);
    expect(user.status).toBe(200);
    expect(user.body.id).toBe(person.id);

    const guild = await panel<AdminServerDetail>('GET', `/api/admin/v1/guilds/${compat(guildId)}`);
    expect(guild.status).toBe(200);
    expect(guild.body.id).toBe(guildId);

    // And the internal one, as before.
    expect((await panel('GET', `/api/admin/v1/users/${person.id}`)).status).toBe(200);
    expect((await panel('GET', `/api/admin/v1/guilds/${guildId}`)).status).toBe(200);
  });

  it('answers each route’s 404 for an id that is nobody’s or can’t be one', async () => {
    for (const id of [nobody, (MAX_ID + 1n).toString(), '99999999999999999999999', '-5', 'abc']) {
      const user = await panel('GET', `/api/admin/v1/users/${encodeURIComponent(id)}`);
      expect(user.status).toBe(404);
      expect(user.body.code).toBe(ErrorCode.UNKNOWN_USER);
      const guild = await panel('GET', `/api/admin/v1/guilds/${encodeURIComponent(id)}`);
      expect(guild.status).toBe(404);
      expect(guild.body.code).toBe(ErrorCode.UNKNOWN_GUILD);
    }
  });

  it('takes the compatible id in a body: adding someone to the bots beta', async () => {
    const added = await panel<{ user: { id: string } }>('POST', '/api/admin/v1/bot-developers', {
      userId: compat(person.id),
    });
    expect(added.status).toBe(201);
    expect(added.body.user.id).toBe(person.id);
    // And out of it by the compatible id too, in the path.
    expect(
      (await panel('DELETE', `/api/admin/v1/bot-developers/${compat(person.id)}`)).status,
    ).toBe(204);
    const missing = await panel('POST', '/api/admin/v1/bot-developers', { userId: nobody });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe(ErrorCode.UNKNOWN_USER);
  });
});
