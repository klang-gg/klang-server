import { eq, schema } from '@klang/db';
import type { PublicProfile, PublicUser } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * That a profile change reaches whoever sees it (docs/03, `USER_PROFILE_UPDATE`), against the
 * real API (the one in `.env`): to her servers and her friends, with only what is visible
 * —neither the email nor the status—, and to herself, whole, through her `USER_UPDATE`.
 *
 * Needs the infrastructure and the API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface PublishedEvent {
  readonly channel: string;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

async function createUser(name: string): Promise<User> {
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
  const username = `p${suffix}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: name,
      email: `${username}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  const me = (await claim.json()) as PublicUser;
  return { cookie, id: me.id, username };
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in banners.test
async function request<T>(user: User, method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

describe('the profile, to whoever sees it', () => {
  let ana: User;
  let luis: User;
  let guild: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: PublishedEvent[] = [];

  /** Waits for an event that meets the condition to arrive (the API publishes them, not this). */
  async function waitFor(condition: (event: PublishedEvent) => boolean): Promise<PublishedEvent> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const found = events.find(condition);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error('The expected event has not arrived.');
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser('Ana'), createUser('Luis')]);
    const created = await request<{ id: string }>(ana, 'POST', '/api/v1/guilds', {
      name: 'De Ana',
    });
    guild = created.body.id;
    // Luis sends Ana a friend request: she is on his list even if they share no server.
    const friendRequest = await request(luis, 'POST', '/api/v1/users/@me/relationships', {
      username: ana.username,
    });
    expect(friendRequest.status).toBeLessThan(300);

    listener.on('message', (channel: string, message: string) => {
      events.push({ channel, ...(JSON.parse(message) as Omit<PublishedEvent, 'channel'>) });
    });
    await listener.subscribe(`guild:${guild}`, `user:${ana.id}`, `user:${luis.id}`);
  }, 30_000);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  it('goes to her servers and her friends, without email or status', async () => {
    // Invisible: what travels to the others must not give it away.
    await db
      .update(schema.users)
      .set({ status: 'invisible' })
      .where(eq(schema.users.id, BigInt(ana.id)));

    const change = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      displayName: 'Ana Nueva',
      bio: 'Hola',
    });
    expect(change.status).toBe(200);

    const isTheChange = (channel: string) => (event: PublishedEvent) =>
      event.channel === channel &&
      event.event === 'USER_PROFILE_UPDATE' &&
      event.data['displayName'] === 'Ana Nueva';

    const inTheGuild = await waitFor(isTheChange(`guild:${guild}`));
    const toLuis = await waitFor(isTheChange(`user:${luis.id}`));

    for (const event of [inTheGuild, toLuis]) {
      const profile = event.data as unknown as PublicProfile;
      expect(profile).toMatchObject({ id: ana.id, displayName: 'Ana Nueva', bio: 'Hola' });
      expect(Object.keys(profile)).not.toContain('email');
      expect(Object.keys(profile)).not.toContain('status');
      expect(JSON.stringify(profile)).not.toContain('@ejemplo.com');
    }

    // To her, her whole USER_UPDATE: with her email and her chosen status.
    const hers = await waitFor(
      (event) =>
        event.channel === `user:${ana.id}` &&
        event.event === 'USER_UPDATE' &&
        event.data['displayName'] === 'Ana Nueva',
    );
    expect(hers.data['email']).toBe(`${ana.username}@ejemplo.com`);
    expect(hers.data['status']).toBe('invisible');
  });

  it('with nothing to change, nobody is told anything', async () => {
    events.length = 0;
    const empty = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {});
    expect(empty.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events.filter((event) => event.event === 'USER_PROFILE_UPDATE')).toHaveLength(0);
  });
});
