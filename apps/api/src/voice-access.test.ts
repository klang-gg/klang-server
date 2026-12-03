import { and, eq, schema } from '@klang/db';
import {
  CALL_KEYS,
  Permission,
  VOICE_KEYS,
  type Call,
  type PublicUser,
  type VoiceState,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * Losing the right to be in a voice channel takes you out of it (0.0.22, docs/05): removed
 * from a group, blocked in a DM, or a server channel's overwrite taking `CONNECT` away. And a
 * leave only reaches whoever sees the channel (`visibleIn`, docs/03), and a moderator's
 * server mute is stored in `guild_members` until they lift it.
 *
 * Against the real API (the one in the `.env`). Who is in voice is written to Valkey as the
 * gateway would; what goes out is read by listening on Valkey. Nothing these tests didn't
 * create is touched.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

interface Published {
  readonly channel: string;
  readonly event: string;
  readonly data: Record<string, unknown>;
  readonly visibleIn?: string;
}

async function createUser(name: string): Promise<User> {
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
  const username = `va${suffix}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: name,
      email: `${username}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await registration.json()) as PublicUser;
  return { cookie, id: me.id, username };
}

async function request(
  user: User,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResponse> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    // The limits of docs/01 are not what is being tested here.
    if (response.status === 429 && attempt < 15) {
      await new Promise((done) => setTimeout(done, 1_000));
      continue;
    }
    return {
      status: response.status,
      body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
    };
  }
}

async function becomeFriends(a: User, b: User): Promise<void> {
  await request(a, 'POST', '/api/v1/users/@me/relationships', { username: b.username });
  const accepted = await request(b, 'PUT', `/api/v1/users/@me/relationships/${a.id}`, {
    type: 'friend',
  });
  expect(accepted.status).toBeLessThan(300);
}

/** Puts someone in a voice channel, as the gateway does. */
async function joinVoice(guildId: string, channelId: string, user: User): Promise<void> {
  const state = {
    guildId,
    channelId,
    userId: user.id,
    sessionId: `voice-access-${user.id}`,
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream: false,
    mute: false,
    deaf: false,
    user: { id: user.id, username: user.username, displayName: user.username },
    channelSince: new Date().toISOString(),
  } as unknown as VoiceState;
  await valkey.hset(VOICE_KEYS.guild(guildId), user.id, JSON.stringify(state));
  await valkey.set(VOICE_KEYS.user(user.id), guildId);
}

async function voiceStateIn(guildId: string, userId: string): Promise<VoiceState | null> {
  const raw = await valkey.hget(VOICE_KEYS.guild(guildId), userId);
  return raw === null ? null : (JSON.parse(raw) as VoiceState);
}

/** What gets published on Valkey, in order. */
class Listener {
  readonly events: Published[] = [];
  private readonly valkey = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');

  constructor() {
    this.valkey.on('message', (channel: string, message: string) => {
      this.events.push({ channel, ...(JSON.parse(message) as Omit<Published, 'channel'>) });
    });
  }

  async listen(...channels: string[]): Promise<void> {
    await this.valkey.subscribe(...channels);
  }

  async waitFor(match: (event: Published) => boolean, description: string): Promise<Published> {
    for (let attempt = 0; attempt < 60; attempt++) {
      const found = this.events.find(match);
      if (found) return found;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`${description} did not go out: ${JSON.stringify(this.events)}`);
  }

  close(): void {
    this.valkey.disconnect();
  }
}

const listener = new Listener();
const cleanup: (() => Promise<unknown>)[] = [];

let ana: User;
let luis: User;
let marta: User;

beforeAll(async () => {
  [ana, luis, marta] = await Promise.all([
    createUser('Ana'),
    createUser('Luis'),
    createUser('Marta'),
  ]);
  await becomeFriends(ana, luis);
  await becomeFriends(ana, marta);
}, 60_000);

afterAll(async () => {
  listener.close();
  for (const step of cleanup) await step();
});

describe('removed from a group during its call', () => {
  it('leaves the call: no voice state, a leave scoped to the channel, and the call ends', async () => {
    const group = await request(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id, marta.id],
      name: 'Con llamada',
    });
    expect(group.status).toBe(200);
    const guildId = group.body?.['guildId'] as string;
    const channelId = group.body?.['channelId'] as string;
    cleanup.push(() => valkey.del(VOICE_KEYS.guild(guildId), CALL_KEYS.call(channelId)));
    await listener.listen(`guild:${guildId}`);

    // Only Luis is in the call, which was started (the API does that with the first token).
    await joinVoice(guildId, channelId, luis);
    const call: Call = {
      guildId,
      channelId,
      messageId: '1',
      startedBy: luis.id,
      startedAt: new Date().toISOString(),
      ringing: [],
    };
    await valkey.set(CALL_KEYS.call(channelId), JSON.stringify(call), 'EX', 600);
    await valkey.sadd(CALL_KEYS.participants(channelId), luis.id);

    const removed = await request(
      ana,
      'DELETE',
      `/api/v1/channels/${channelId}/recipients/${luis.id}`,
    );
    expect(removed.status).toBe(204);

    expect(await voiceStateIn(guildId, luis.id)).toBeNull();
    expect(await valkey.get(VOICE_KEYS.user(luis.id))).toBeNull();
    const leave = await listener.waitFor(
      (e) => e.event === 'VOICE_STATE_UPDATE' && e.data['userId'] === luis.id,
      'Luis’s leave',
    );
    expect(leave.data['channelId']).toBeNull();
    // Only whoever sees the channel gets it (the gateway filters by `visibleIn`).
    expect(leave.visibleIn).toBe(channelId);
    // He was the last one: the call is over.
    const ended = await listener.waitFor((e) => e.event === 'CALL_DELETE', 'the CALL_DELETE');
    expect(ended.data['channelId']).toBe(channelId);
    expect(await valkey.get(CALL_KEYS.call(channelId))).toBeNull();
  });
});

describe('blocked in a DM during its call', () => {
  it('both leave the call: a block takes CONNECT away in the DM', async () => {
    const dm = await request(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [marta.id],
    });
    expect(dm.status).toBe(200);
    const guildId = dm.body?.['guildId'] as string;
    const channelId = dm.body?.['channelId'] as string;
    cleanup.push(() => valkey.del(VOICE_KEYS.guild(guildId)));
    cleanup.push(() => request(marta, 'DELETE', `/api/v1/users/@me/relationships/${ana.id}`));

    await joinVoice(guildId, channelId, ana);
    await joinVoice(guildId, channelId, marta);

    const blocked = await request(marta, 'PUT', `/api/v1/users/@me/relationships/${ana.id}`, {
      type: 'blocked',
    });
    expect(blocked.status).toBe(204);

    expect(await voiceStateIn(guildId, ana.id)).toBeNull();
    expect(await voiceStateIn(guildId, marta.id)).toBeNull();
  });
});

describe('a server channel that stops letting someone in', () => {
  let server: string;
  let lounge: string;
  let everyone: string;

  beforeAll(async () => {
    const created = await request(ana, 'POST', '/api/v1/guilds', { name: 'Con voz' });
    server = String(created.body?.['id']);
    const channels = created.body?.['channels'] as { id: string }[];
    const roles = created.body?.['roles'] as { id: string; isEveryone: boolean }[];
    everyone = roles.find((role) => role.isEveryone)?.id ?? '';
    cleanup.push(() => valkey.del(VOICE_KEYS.guild(server)));
    cleanup.push(() => db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(server))));
    lounge = String(
      (
        await request(ana, 'POST', `/api/v1/guilds/${server}/channels`, {
          type: 'voice',
          name: 'Charla',
        })
      ).body?.['id'],
    );
    const invite = await request(
      ana,
      'POST',
      `/api/v1/channels/${channels[0]?.id ?? ''}/invites`,
      {},
    );
    expect(
      (await request(luis, 'POST', `/api/v1/invites/${String(invite.body?.['code'])}`)).status,
    ).toBe(200);
  }, 30_000);

  it('losing CONNECT through an overwrite takes them out of voice; whoever keeps it stays', async () => {
    await joinVoice(server, lounge, ana);
    await joinVoice(server, lounge, luis);

    const closed = await request(ana, 'PUT', `/api/v1/channels/${lounge}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.CONNECT.toString(),
    });
    expect(closed.status).toBe(204);

    expect(await voiceStateIn(server, luis.id)).toBeNull();
    // The owner still has everything.
    expect((await voiceStateIn(server, ana.id))?.channelId).toBe(lounge);

    await request(ana, 'DELETE', `/api/v1/channels/${lounge}/permissions/${everyone}`);
  });

  it('a server mute is kept in guild_members until a moderator lifts it', async () => {
    const mutedInDb = async (): Promise<boolean | undefined> => {
      const [row] = await db
        .select({ mute: schema.guildMembers.isMutedByServer })
        .from(schema.guildMembers)
        .where(
          and(
            eq(schema.guildMembers.guildId, BigInt(server)),
            eq(schema.guildMembers.userId, BigInt(luis.id)),
          ),
        )
        .limit(1);
      return row?.mute;
    };
    await joinVoice(server, lounge, luis);

    const muted = await request(ana, 'PATCH', `/api/v1/guilds/${server}/voice-states/${luis.id}`, {
      mute: true,
    });
    expect(muted.status).toBe(200);
    expect(await mutedInDb()).toBe(true);

    const lifted = await request(ana, 'PATCH', `/api/v1/guilds/${server}/voice-states/${luis.id}`, {
      mute: false,
    });
    expect(lifted.status).toBe(200);
    expect(await mutedInDb()).toBe(false);
  });
});
