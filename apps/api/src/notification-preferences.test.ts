import { GatewayEvent } from '@klang/protocol';
import { DEFAULT_NOTIFICATION_PREFERENCES } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { sql } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * Settings › Notifications (docs/02, `notification_preferences`) against the real API:
 * whoever hasn't touched anything has the defaults, a change merges its keys with the ones
 * there were, what isn't valid is rejected and every change reaches all your sessions.
 *
 * Needs the infrastructure up (Postgres and Valkey).
 */
let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.47`;

type Preferences = typeof DEFAULT_NOTIFICATION_PREFERENCES;

async function request(
  cookie: string | null,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  body?: unknown,
) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function anonymous(): Promise<{ cookie: string; id: string; username: string }> {
  const signup = await request(null, 'POST', '/api/auth/sign-in/anonymous', {});
  expect(signup.statusCode).toBe(200);
  const header = signup.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  const cookie = list.map((value) => value.split(';')[0]).join('; ');
  const me = await request(cookie, 'GET', '/api/v1/users/@me');
  const { id, username } = me.json<{ id: string; username: string }>();
  return { cookie, id, username };
}

async function preferences(cookie: string): Promise<Preferences> {
  const settings = await request(cookie, 'GET', '/api/v1/users/@me/settings');
  return settings.json<{ notificationPreferences: Preferences }>().notificationPreferences;
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
  await sql.end();
  valkey.disconnect();
});

describe('desktop notifications', () => {
  it('a new account has all of them at their defaults', async () => {
    const { cookie } = await anonymous();
    expect(await preferences(cookie)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });

  it('a change touches only its keys and adds up with the previous ones', async () => {
    const { cookie } = await anonymous();
    const first = await request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { desktopGroups: false },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<{ notificationPreferences: Preferences }>().notificationPreferences).toEqual({
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      desktopGroups: false,
    });

    await request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: {
        desktopDirectMessagesFrom: 'friends',
        desktopCallsBringToFront: false,
      },
    });
    expect(await preferences(cookie)).toEqual({
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      desktopGroups: false,
      desktopDirectMessagesFrom: 'friends',
      desktopCallsBringToFront: false,
    });
  });

  it('two changes at the same time do not overwrite each other', async () => {
    const { cookie } = await anonymous();
    await Promise.all([
      request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
        notificationPreferences: { desktopSound: false },
      }),
      request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
        notificationPreferences: { desktopCalls: false },
      }),
    ]);
    expect(await preferences(cookie)).toMatchObject({ desktopSound: false, desktopCalls: false });
  });

  it('what is not valid is rejected and changes nothing; what does not exist is not stored', async () => {
    const { cookie, id } = await anonymous();
    for (const bad of [
      { desktopEnabled: 'no' },
      { desktopDirectMessagesFrom: 'mutual_servers' },
      { desktopCalls: null },
      'todo',
      [true],
    ]) {
      const response = await request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
        notificationPreferences: bad,
      });
      expect(response.statusCode, JSON.stringify(bad)).toBe(400);
    }
    await request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { inventada: true, desktopMentions: false },
    });
    const [row] = await sql<{ prefs: Record<string, unknown> }[]>`
      SELECT notification_preferences AS prefs FROM user_settings
      WHERE user_id = ${id}`;
    expect(row?.prefs).not.toHaveProperty('inventada');
    expect(await preferences(cookie)).toEqual({
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      desktopMentions: false,
    });
  });

  it('a change is told to all your sessions, with the whole preferences', async () => {
    const { cookie, id } = await anonymous();
    const publish = vi.spyOn(valkey, 'publish');
    await request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { desktopFriendRequests: false },
    });
    const notice = publish.mock.calls
      .filter(([channel]) => String(channel).includes(id))
      .map(([, message]) => JSON.parse(String(message)) as { event: string; data: unknown })
      .find(({ event }) => event === GatewayEvent.USER_SETTINGS_UPDATE);
    publish.mockRestore();
    expect(notice?.data).toMatchObject({
      userId: id,
      notificationPreferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        desktopFriendRequests: false,
      },
    });
  });
});

/** The ones in your bell, by type (wait a bit: some are created after responding). */
async function bell(cookie: string): Promise<string[]> {
  const list = await request(cookie, 'GET', '/api/v1/users/@me/notifications');
  return list.json<{ type: string }[]>().map((n) => n.type);
}

const aWhile = () => new Promise((resolve) => setTimeout(resolve, 400));

describe('the bell respects what you turn off (the API does not create them)', () => {
  it('without friend requests, the request reaches Friends but not the bell', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    await request(luis.cookie, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { bellFriendRequests: false },
    });
    const friendRequest = await request(ana.cookie, 'POST', '/api/v1/users/@me/relationships', {
      username: luis.username,
    });
    expect(friendRequest.statusCode).toBeLessThan(300);
    await aWhile();
    expect(await bell(luis.cookie)).toEqual([]);
    const relationships = await request(luis.cookie, 'GET', '/api/v1/users/@me/relationships');
    expect(relationships.json<{ type: string }[]>().map((r) => r.type)).toEqual([
      'pending_incoming',
    ]);

    // Ana does have "Accepted friend requests" on: when Luis accepts, it reaches her.
    await request(luis.cookie, 'PUT', `/api/v1/users/@me/relationships/${ana.id}`, {
      type: 'friend',
    });
    await aWhile();
    expect(await bell(ana.cookie)).toEqual(['friend_accept']);
  });

  it('without "Accepted friend requests", accepting your request does not come in; without mentions, mentioning you does not either', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    await request(ana.cookie, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { bellFriendAccepts: false, bellMentions: false },
    });
    await request(ana.cookie, 'POST', '/api/v1/users/@me/relationships', {
      username: luis.username,
    });
    await request(luis.cookie, 'PUT', `/api/v1/users/@me/relationships/${ana.id}`, {
      type: 'friend',
    });
    const dm = await request(luis.cookie, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [ana.id],
    });
    const { channelId } = dm.json<{ channelId: string }>();
    const sent = await request(luis.cookie, 'POST', `/api/v1/channels/${channelId}/messages`, {
      content: `Hola <@${ana.id}>`,
    });
    expect(sent.statusCode).toBeLessThan(300);
    await aWhile();
    expect(await bell(ana.cookie)).toEqual([]);

    // Turned on again, the next mention does come in.
    await request(ana.cookie, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { bellMentions: true },
    });
    await request(luis.cookie, 'POST', `/api/v1/channels/${channelId}/messages`, {
      content: `Otra vez <@${ana.id}>`,
    });
    await aWhile();
    expect(await bell(ana.cookie)).toEqual(['mention']);
  });
});
