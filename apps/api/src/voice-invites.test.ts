import { Permission, VOICE_KEYS, type VoiceState } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { valkey } from './valkey.js';

/**
 * Inviting to a voice channel and moving someone to another (docs/05), against the real API
 * (like `invitaciones.test.ts`: the stack has to be running).
 *
 * What is checked is what gets **shown** and what gets **refused**: the view of a voice
 * invite says which channel it leads to and who is there, but for a private channel it
 * doesn't even say the name; and moving someone to a channel requires being able to join it
 * yourself.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const ORIGIN = { origin: WEB, 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
}

async function createUser(): Promise<User> {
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
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `t${suffix}`,
      displayName: 'Probadora',
      email: `t${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
}

function as(user: User | null) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, ...(user ? { cookie: user.cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

interface Guild {
  id: string;
  channels: { id: string; name: string; type: string }[];
  roles: { id: string; isEveryone: boolean }[];
}

/** Puts someone in a voice channel, as the gateway would (the server's hash). */
async function putInVoice(guildId: string, channelId: string, userId: string, name: string) {
  const state: VoiceState = {
    guildId,
    channelId,
    userId,
    sessionId: `prueba-${userId}`,
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream: false,
    mute: false,
    deaf: false,
    user: {
      id: userId,
      username: `u${userId}`,
      displayName: name,
      avatarUrl: null,
      bannerUrl: null,
      accentColor: null,
      bio: null,
      isAnonymous: true,
      email: null,
      emailVerified: false,
      status: 'online',
      flags: '0',
    } as VoiceState['user'],
    channelSince: new Date().toISOString(),
  };
  await valkey.hset(VOICE_KEYS.guild(guildId), userId, JSON.stringify(state));
  await valkey.set(VOICE_KEYS.user(userId), guildId);
}

describe('invites to a voice channel', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let byAna: ReturnType<typeof as>;
  let byEva: ReturnType<typeof as>;
  let guild: Guild;
  let chat: string;
  let roomTwo: string;
  let general: string;

  beforeAll(async () => {
    ana = await createUser();
    await register(ana);
    luis = await createUser();
    eva = await createUser();
    byAna = as(ana);
    byEva = as(eva);

    guild = (await byAna('POST', '/api/v1/guilds', { name: 'Voces' })).body as unknown as Guild;
    general = guild.channels.find((c) => c.type === 'text')?.id ?? '';
    const create = async (name: string) =>
      String(
        (await byAna('POST', `/api/v1/guilds/${guild.id}/channels`, { type: 'voice', name }))
          .body?.['id'],
      );
    chat = await create('Charla');
    roomTwo = await create('Sala dos');
  }, 30_000);

  afterAll(async () => {
    // Both halves of each voice state: deleting only the server's hash left `voice:user:*`
    // behind, and the panel counted those people "In voice now" forever.
    await valkey.del(
      VOICE_KEYS.guild(guild.id),
      ...[ana, luis, eva].map((person) => VOICE_KEYS.user(person.id)),
    );
    valkey.disconnect();
  });

  it('the view says which voice channel it leads to and who is there; a text one, nothing', async () => {
    const voiceInvite = await byAna('POST', `/api/v1/channels/${chat}/invites`, {});
    expect(voiceInvite.status).toBe(201);
    const code = String(voiceInvite.body?.['code']);

    await putInVoice(guild.id, chat, ana.id, 'Ana');
    // Without a session, the same view (the invite page and the Worker).
    const view = await as(null)('GET', `/api/v1/public/invites/${code}`);
    expect(view.status).toBe(200);
    expect(view.body?.['voiceChannel']).toEqual({
      id: chat,
      name: 'Charla',
      inside: { count: 1, people: [{ displayName: 'Ana', avatarUrl: null }] },
    });
    // Never people's ids.
    expect(JSON.stringify(view.body)).not.toContain(ana.id);

    const textInvite = await byAna('POST', `/api/v1/channels/${general}/invites`, {});
    const other = await as(null)(
      'GET',
      `/api/v1/public/invites/${String(textInvite.body?.['code'])}`,
    );
    expect(other.body?.['voiceChannel']).toBeNull();
  });

  it('of a private voice channel only the fact that it is a voice one is known, not its name', async () => {
    const everyone = guild.roles.find((r) => r.isEveryone)?.id ?? '';
    const close = await byAna('PUT', `/api/v1/channels/${roomTwo}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.VIEW_CHANNEL.toString(),
    });
    expect(close.status).toBe(204);

    const invite = await byAna('POST', `/api/v1/channels/${roomTwo}/invites`, {});
    const view = await as(null)('GET', `/api/v1/public/invites/${String(invite.body?.['code'])}`);
    expect(view.body?.['voiceChannel']).toEqual({ id: roomTwo, name: null, inside: null });

    // It is opened again for the next test.
    await byAna('DELETE', `/api/v1/channels/${roomTwo}/permissions/${everyone}`);
  });

  it('moving someone requires MOVE_MEMBERS and being able to join the target yourself', async () => {
    // Luis and Eva join with the invite; Eva moderates with a role that can move people.
    const { body } = await byAna('POST', `/api/v1/channels/${general}/invites`, {});
    const code = String(body?.['code']);
    await as(luis)('POST', `/api/v1/invites/${code}`);
    await byEva('POST', `/api/v1/invites/${code}`);
    const role = await byAna('POST', `/api/v1/guilds/${guild.id}/roles`, {
      name: 'Mueve',
      permissions: Permission.MOVE_MEMBERS.toString(),
    });
    const roleId = String(role.body?.['id']);
    expect(
      (await byAna('PUT', `/api/v1/guilds/${guild.id}/members/${eva.id}/roles/${roleId}`)).status,
    ).toBe(204);

    // Eva loses CONNECT in Sala dos: she sees the channel, but can't join.
    await byAna('PUT', `/api/v1/channels/${roomTwo}/permissions/${roleId}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.CONNECT.toString(),
    });
    await putInVoice(guild.id, chat, luis.id, 'Luis');

    const withoutConnect = await byEva(
      'PATCH',
      `/api/v1/guilds/${guild.id}/voice-states/${luis.id}`,
      {
        channelId: roomTwo,
      },
    );
    expect(withoutConnect.status).toBe(403);
    expect(
      JSON.parse((await valkey.hget(VOICE_KEYS.guild(guild.id), luis.id)) ?? '{}'),
    ).toMatchObject({
      channelId: chat,
    });

    // With CONNECT, yes.
    await byAna('DELETE', `/api/v1/channels/${roomTwo}/permissions/${roleId}`);
    const withConnect = await byEva('PATCH', `/api/v1/guilds/${guild.id}/voice-states/${luis.id}`, {
      channelId: roomTwo,
    });
    expect(withConnect.status).toBe(200);
    expect(withConnect.body?.['channelId']).toBe(roomTwo);
  }, 30_000);
});
