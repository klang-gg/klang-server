import { beforeAll, describe, expect, it } from 'vitest';

/**
 * What the phase 9 audit fixed (docs/09), against the real API.
 *
 * Each test is a hole that was open: if it opens again, it fails here before it does in
 * production. Like servers.test.ts, it needs the API running (the one in the `.env`).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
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
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

/** Creating servers is for registered accounts (docs/00). */
async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `s${suffix}`,
      displayName: 'Probadora',
      email: `s${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
}

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown) => {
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

describe('security audit (phase 9)', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  /** The channel of the DM between Ana and Luis, and a message of Luis's in it. */
  let dm: string;
  let dmMessage: string;
  /** Ana's server, where she can do everything (MANAGE_MESSAGES included). */
  let general: string;

  beforeAll(async () => {
    ana = await createUser();
    await register(ana);
    luis = await createUser();
    asAna = actingAs(ana);
    asLuis = actingAs(luis);

    // Friends, to be able to open a DM and a group.
    const anaMe = (await asAna('GET', '/api/v1/users/@me')).body as { username: string };
    await asLuis('POST', '/api/v1/users/@me/relationships', { username: anaMe.username });
    await asAna('PUT', `/api/v1/users/@me/relationships/${luis.id}`, { type: 'friend' });

    const conversation = await asLuis('POST', '/api/v1/users/@me/channels', {
      recipientIds: [ana.id],
    });
    dm = (conversation.body as { channelId: string }).channelId;
    const sent = await asLuis('POST', `/api/v1/channels/${dm}/messages`, {
      content: 'solo para Ana',
    });
    dmMessage = (sent.body as { id: string }).id;

    const server = await asAna('POST', '/api/v1/guilds', { name: 'De Ana' });
    general = (server.body as { channels: { id: string }[] }).channels[0]?.id ?? '';
  }, 60_000);

  it('MANAGE_MESSAGES in one channel is no good for deleting a message from another', async () => {
    // Ana can do everything in her server; the message is from a DM. It used to get deleted.
    const attempt = await asAna('DELETE', `/api/v1/channels/${general}/messages/${dmMessage}`);
    expect(attempt.status).toBe(404);

    const page = await asLuis('GET', `/api/v1/channels/${dm}/messages`);
    const messages = page.body as unknown as { id: string; deletedAt: string | null }[];
    expect(messages.find((m) => m.id === dmMessage)?.deletedAt).toBeNull();
  }, 30_000);

  it('you can’t react to or reply to a message from another channel', async () => {
    const reaction = await asAna(
      'PUT',
      `/api/v1/channels/${general}/messages/${dmMessage}/reactions/${encodeURIComponent('👍')}/@me`,
    );
    expect(reaction.status).toBe(404);

    const reply = await asAna('POST', `/api/v1/channels/${general}/messages`, {
      content: 'te cito desde fuera',
      replyToId: dmMessage,
    });
    expect(reply.status).toBe(404);
  }, 30_000);

  it('an attachment only uploads with the size that was declared', async () => {
    const ticket = await asAna('POST', `/api/v1/channels/${dm}/attachments`, {
      filename: 'nota.txt',
      contentType: 'text/plain',
      sizeBytes: 5,
    });
    expect(ticket.status).toBe(200);
    const { uploadUrl, contentType, contentDisposition } = ticket.body as {
      uploadUrl: string;
      contentType: string;
      contentDisposition: string | null;
    };
    const headers = {
      'content-type': contentType,
      ...(contentDisposition === null ? {} : { 'content-disposition': contentDisposition }),
    };

    // You used to be able to ask permission for 5 bytes and upload whatever.
    const tooMuch = await fetch(uploadUrl, {
      method: 'PUT',
      headers,
      body: 'x'.repeat(50),
    });
    expect(tooMuch.ok).toBe(false);

    const exact = await fetch(uploadUrl, { method: 'PUT', headers, body: 'hola!' });
    expect(exact.ok).toBe(true);
  }, 30_000);

  it('a deleted message doesn’t carry its reactions', async () => {
    const sent = await asAna('POST', `/api/v1/channels/${dm}/messages`, { content: 'efímero' });
    const id = (sent.body as { id: string }).id;
    await asLuis(
      'PUT',
      `/api/v1/channels/${dm}/messages/${id}/reactions/${encodeURIComponent('👍')}/@me`,
    );
    expect((await asAna('DELETE', `/api/v1/channels/${dm}/messages/${id}`)).status).toBe(204);

    const page = await asLuis('GET', `/api/v1/channels/${dm}/messages`);
    const tombstone = (page.body as unknown as { id: string; reactions: unknown[] }[]).find(
      (m) => m.id === id,
    );
    expect(tombstone?.reactions).toEqual([]);
  }, 30_000);

  it('a group can’t be joined with an invite, and its server routes don’t exist', async () => {
    const group = await asAna('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
      name: 'Los dos',
    });
    const { channelId, guildId } = group.body as { channelId: string; guildId: string };

    // Everyone in a group has CREATE_INVITE ("adding a friend"): with a code, anyone got in
    // without being anyone's friend and above the cap of ten.
    expect((await asLuis('POST', `/api/v1/channels/${channelId}/invites`, {})).status).toBe(404);

    // A group's owner has MANAGE_GUILD and KICK_MEMBERS, but not through these routes.
    expect((await asAna('PATCH', `/api/v1/guilds/${guildId}`, { name: 'Otro' })).status).toBe(404);
    expect((await asAna('DELETE', `/api/v1/guilds/${guildId}/members/${luis.id}`)).status).toBe(
      404,
    );
    expect((await asAna('DELETE', `/api/v1/guilds/${guildId}`)).status).toBe(404);
  }, 30_000);

  it('without permission to write you aren’t "typing"', async () => {
    // Luis joins Ana's server, and Ana takes away his writing in general.
    const invite = await asAna('POST', `/api/v1/channels/${general}/invites`, {});
    const { code } = invite.body as { code: string };
    expect((await asLuis('POST', `/api/v1/invites/${code}`)).status).toBe(200);

    expect((await asLuis('POST', `/api/v1/channels/${general}/typing`)).status).toBe(204);

    const SEND_MESSAGES = 1n << 1n;
    const change = await asAna('PUT', `/api/v1/channels/${general}/permissions/${luis.id}`, {
      targetType: 'member',
      allow: '0',
      deny: SEND_MESSAGES.toString(),
    });
    expect(change.status).toBe(204);
    expect((await asLuis('POST', `/api/v1/channels/${general}/typing`)).status).toBe(403);
  }, 30_000);

  it('an overwrite is only set on someone below, and on things of this server', async () => {
    const server = await asAna('POST', '/api/v1/guilds', { name: 'Jerarquía' });
    const { id: guildId, channels } = server.body as { id: string; channels: { id: string }[] };
    const channel = channels[0]?.id ?? '';
    const invite = await asAna('POST', `/api/v1/channels/${channel}/invites`, {});
    await asLuis('POST', `/api/v1/invites/${(invite.body as { code: string }).code}`);

    const MANAGE_ROLES = 1n << 24n;
    const VIEW_CHANNEL = 1n;
    const SEND_MESSAGES = 1n << 1n;
    // A new role is born at the bottom (docs/02, roles): `alto`, created first, ends up above `mod`.
    const high = await asAna('POST', `/api/v1/guilds/${guildId}/roles`, { name: 'alto' });
    const mod = await asAna('POST', `/api/v1/guilds/${guildId}/roles`, {
      name: 'mod',
      permissions: (MANAGE_ROLES | VIEW_CHANNEL | SEND_MESSAGES).toString(),
    });
    const modId = (mod.body as { id: string }).id;
    const highId = (high.body as { id: string }).id;
    await asAna('PUT', `/api/v1/guilds/${guildId}/members/${luis.id}/roles/${modId}`);

    const deny = { allow: '0', deny: SEND_MESSAGES.toString() };
    // Above him: neither the new role nor the owner.
    expect(
      (
        await asLuis('PUT', `/api/v1/channels/${channel}/permissions/${highId}`, {
          targetType: 'role',
          ...deny,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await asLuis('PUT', `/api/v1/channels/${channel}/permissions/${ana.id}`, {
          targetType: 'member',
          ...deny,
        })
      ).status,
    ).toBe(403);
    // Something that isn't from this server isn't a target.
    expect(
      (
        await asLuis('PUT', `/api/v1/channels/${channel}/permissions/${general}`, {
          targetType: 'role',
          ...deny,
        })
      ).status,
    ).toBe(404);
    // @everyone yes: it belongs to everyone who manages roles.
    const everyone = (await asAna('GET', `/api/v1/guilds/${guildId}/roles`)).body as unknown as {
      id: string;
      isEveryone: boolean;
    }[];
    const everyoneId = everyone.find((r) => r.isEveryone)?.id ?? '';
    expect(
      (
        await asLuis('PUT', `/api/v1/channels/${channel}/permissions/${everyoneId}`, {
          targetType: 'role',
          ...deny,
        })
      ).status,
    ).toBe(204);
  }, 30_000);

  it('the IP for the password limit doesn’t come from the first X-Forwarded-For entry', async () => {
    // With a trusted proxy (TRUST_PROXY_HOPS=1), the IP is the last entry: the one the proxy
    // adds. Changing the first one on each attempt no longer gives new attempts.
    const real = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.9`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await fetch(`${API}/api/auth/sign-in/username`, {
        method: 'POST',
        headers: { ...ORIGIN, 'x-forwarded-for': `6.6.6.${String(attempt)}, ${real}` },
        // A new name each run: the per-account bucket (rate-limit.ts) would otherwise fill up
        // across runs and answer 429 before the per-IP one.
        body: JSON.stringify({ username: `nobody-${real}`, password: 'no-es-esta' }),
      });
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 5)).not.toContain(429);
    expect(statuses[5]).toBe(429);
  }, 30_000);

  it('the API’s responses carry the security headers', async () => {
    const response = await fetch(`${API}/health`);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  }, 30_000);
});
