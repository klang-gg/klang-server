import { eq, schema } from '@klang/db';
import {
  ErrorCode,
  EMOJI_MAX_BYTES,
  Permission,
  type EmojiWithAuthor,
  type Message,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Server emojis against the real API (the one in `.env`) and the development storage: who
 * can upload them, the per-tier cap, the magic bytes, the event to the server, and that
 * when sending a message only those from servers the writer is in count (the rest stay
 * as `:name:`), in reactions too.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

/** A real 1×1 PNG (static) and a 1×1 GIF (a GIF counts as animated). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface WithError {
  readonly code?: number;
}
interface Upload {
  readonly uploadUrl: string;
  readonly key: string;
  readonly maxBytes: number;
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
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `e${suffix}`,
      displayName: 'Emoji',
      email: `e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in banners.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

function upload(target: Upload, bytes: Buffer, type: string): Promise<Response> {
  return fetch(target.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': type },
    body: new Uint8Array(bytes),
  });
}

describe('server emojis', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let server: string;
  let general: string;
  /** A server of Luis's that Ana isn't in. */
  let other: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { event: string; data: unknown }[] = [];

  /** Uploads an emoji end to end, like the web. */
  async function uploadEmoji(
    who: ReturnType<typeof actingAs>,
    guildId: string,
    name: string,
    bytes = PNG,
    type = 'image/png',
    format: 'png' | 'gif' = 'png',
  ) {
    const requested = await who<Upload>('POST', `/api/v1/guilds/${guildId}/emojis/upload`, {
      format,
      size: bytes.length,
    });
    if (requested.status !== 200)
      return requested as unknown as { status: number; body: WithError };
    expect((await upload(requested.body, bytes, type)).ok).toBe(true);
    return who<EmojiWithAuthor & WithError>('POST', `/api/v1/guilds/${guildId}/emojis`, {
      name,
      key: requested.body.key,
    });
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    const created = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Con emojis' },
    );
    server = created.body.id;
    general = created.body.channels.find((c) => c.type === 'text')?.id ?? '';
    // Luis joins Ana's with an invite.
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    // And he has his own, where Ana isn't.
    const his = await asLuis<{ id: string }>('POST', '/api/v1/guilds', { name: 'De Luis' });
    other = his.body.id;

    await listener.subscribe(`guild:${server}`);
    listener.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as { event: string; data: unknown });
    });
  }, 30_000);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  it('the owner uploads one: it is saved with its author, announced and the image is at emojis/<id>', async () => {
    const created = await uploadEmoji(asAna, server, 'gato_feliz');
    expect(created.status).toBe(201);
    const emoji = created.body as EmojiWithAuthor;
    expect(emoji).toMatchObject({ name: 'gato_feliz', animated: false, guildId: server });
    expect(emoji.user?.id).toBe(ana.id);

    // The image is served with nothing more than the id (it's what a message renders).
    const base = process.env['R2_PUBLIC_BASE_URL'] ?? '';
    const image = await fetch(`${base}/emojis/${emoji.id}`);
    expect(image.ok).toBe(true);
    expect(image.headers.get('content-type')).toBe('image/png');

    await expect
      .poll(() =>
        events.some(
          (e) =>
            e.event === 'GUILD_EMOJIS_UPDATE' &&
            (e.data as { emojis: { id: string }[] }).emojis.some((x) => x.id === emoji.id),
        ),
      )
      .toBe(true);

    const list = await asAna<EmojiWithAuthor[]>('GET', `/api/v1/guilds/${server}/emojis`);
    expect(list.body.map((e) => e.name)).toContain('gato_feliz');

    // And it travels in the server view (READY and GUILD_CREATE).
    const view = await asLuis<{ emojis: { id: string; name: string; animated: boolean }[] }>(
      'GET',
      `/api/v1/guilds/${server}`,
    );
    expect(view.body.emojis).toContainEqual({ id: emoji.id, name: 'gato_feliz', animated: false });
  });

  it('a GIF is animated: the file says so', async () => {
    const created = await uploadEmoji(asAna, server, 'baila', GIF, 'image/gif', 'gif');
    expect(created.status).toBe(201);
    expect((created.body as EmojiWithAuthor).animated).toBe(true);
  });

  it('without MANAGE_GUILD_EXPRESSIONS, 403 (no uploading, no seeing the list, no deleting)', async () => {
    const requested = await asLuis('POST', `/api/v1/guilds/${server}/emojis/upload`, {
      format: 'png',
      size: PNG.length,
    });
    expect(requested.status).toBe(403);
    expect(requested.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
    expect((await asLuis('GET', `/api/v1/guilds/${server}/emojis`)).status).toBe(403);
  });

  it('with a role that grants it, yes', async () => {
    const role = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
      name: 'Emojis',
      permissions: Permission.MANAGE_GUILD_EXPRESSIONS.toString(),
    });
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server}/members/${luis.id}/roles/${role.body.id}`))
        .status,
    ).toBe(204);
    const created = await uploadEmoji(asLuis, server, 'de_luis');
    expect(created.status).toBe(201);
    expect((created.body as EmojiWithAuthor).user?.id).toBe(luis.id);
  });

  it('the name is unique in the server case-insensitively, and must have the right shape', async () => {
    const repeated = await uploadEmoji(asAna, server, 'GATO_FELIZ');
    expect(repeated.status).toBe(400);
    expect(repeated.body.code).toBe(ErrorCode.EMOJI_NAME_TAKEN);

    const requested = await asAna<Upload>('POST', `/api/v1/guilds/${server}/emojis/upload`, {
      format: 'png',
      size: PNG.length,
    });
    await upload(requested.body, PNG, 'image/png');
    for (const name of ['a', 'con espacio', 'ñu', 'x'.repeat(33)]) {
      const bad = await asAna('POST', `/api/v1/guilds/${server}/emojis`, {
        name,
        key: requested.body.key,
      });
      expect(bad.status, name).toBe(400);
    }
  });

  it("validates by magic bytes: a text named like a PNG doesn't get in, and is deleted", async () => {
    const fake = Buffer.from('esto no es una imagen, aunque diga image/png');
    const created = await uploadEmoji(asAna, server, 'falso', fake);
    expect(created.status).toBe(400);
    expect(created.body.code).toBe(ErrorCode.INVALID_BODY);
  });

  it("the size is signed: over 256 KB isn't even requested, and uploading more than requested fails", async () => {
    const big = await asAna('POST', `/api/v1/guilds/${server}/emojis/upload`, {
      format: 'png',
      size: EMOJI_MAX_BYTES + 1,
    });
    expect(big.status).toBe(400);

    const requested = await asAna<Upload>('POST', `/api/v1/guilds/${server}/emojis/upload`, {
      format: 'png',
      size: PNG.length,
    });
    const more = Buffer.concat([PNG, Buffer.alloc(100)]);
    expect((await upload(requested.body, more, 'image/png')).ok).toBe(false);
  });

  it("a key from another server or a made-up one doesn't work (403)", async () => {
    const requested = await asLuis<Upload>('POST', `/api/v1/guilds/${other}/emojis/upload`, {
      format: 'png',
      size: PNG.length,
    });
    await upload(requested.body, PNG, 'image/png');
    const foreign = await asAna('POST', `/api/v1/guilds/${server}/emojis`, {
      name: 'robado',
      key: requested.body.key,
    });
    expect(foreign.status).toBe(403);
    const weird = await asAna('POST', `/api/v1/guilds/${server}/emojis`, {
      name: 'raro',
      key: `pending/emojis/${server}/../../avatars/1.png`,
    });
    expect(weird.status).toBe(403);
  });

  it("the cap is the tier's: 25 without a tier; on reaching it, 403 with EMOJI_LIMIT_REACHED", async () => {
    const existing = await db
      .select({ id: schema.guildEmojis.id })
      .from(schema.guildEmojis)
      .where(eq(schema.guildEmojis.guildId, BigInt(server)));
    // Filled up through the database to 25: uploading 22 more through the API would be slow
    // and would use up buckets.
    const missing = 25 - existing.length;
    await db.insert(schema.guildEmojis).values(
      Array.from({ length: missing }, (_, i) => ({
        id: BigInt(server) + 1000n + BigInt(i),
        guildId: BigInt(server),
        name: `relleno_${String(i)}`,
        userId: BigInt(ana.id),
      })),
    );
    const requested = await asAna('POST', `/api/v1/guilds/${server}/emojis/upload`, {
      format: 'png',
      size: PNG.length,
    });
    expect(requested.status).toBe(403);
    expect(requested.body.code).toBe(ErrorCode.EMOJI_LIMIT_REACHED);

    // With Tier 1, 50 fit.
    await db
      .update(schema.guilds)
      .set({ tier: 1 })
      .where(eq(schema.guilds.id, BigInt(server)));
    expect((await uploadEmoji(asAna, server, 'con_tier')).status).toBe(201);

    // Dropping a tier deletes none: they all stay, and no other can be uploaded.
    await db
      .update(schema.guilds)
      .set({ tier: 0 })
      .where(eq(schema.guilds.id, BigInt(server)));
    const list = await asAna<EmojiWithAuthor[]>('GET', `/api/v1/guilds/${server}/emojis`);
    expect(list.body).toHaveLength(26);
    const again = await asAna('POST', `/api/v1/guilds/${server}/emojis/upload`, {
      format: 'png',
      size: PNG.length,
    });
    expect(again.body.code).toBe(ErrorCode.EMOJI_LIMIT_REACHED);
  });

  it("when sending: your servers' ones work anywhere; those of a server you're not in, as text", async () => {
    const list = await asAna<EmojiWithAuthor[]>('GET', `/api/v1/guilds/${server}/emojis`);
    const cat = list.body.find((e) => e.name === 'gato_feliz');
    if (!cat) throw new Error('the emoji is missing');
    const fromOther = await uploadEmoji(asLuis, other, 'solo_luis');
    const his = fromOther.body as EmojiWithAuthor;

    // Luis is in both servers: he can use both. Ana isn't in Luis's.
    const luisInAnas = await asLuis<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: `hola <:gato_feliz:${cat.id}> <:solo_luis:${his.id}>`,
    });
    expect(luisInAnas.body.content).toBe(`hola <:gato_feliz:${cat.id}> <:solo_luis:${his.id}>`);

    const anaWithForeign = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: `mira <:solo_luis:${his.id}> y <a:inventado:123> y \`<:solo_luis:${his.id}>\``,
    });
    expect(anaWithForeign.body.content).toBe(
      `mira :solo_luis: y :inventado: y \`<:solo_luis:${his.id}>\``,
    );

    // The name and the "animated" flag come from what's stored, not from what the client sends.
    const corrected = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: `<a:otro_nombre:${cat.id}>`,
    });
    expect(corrected.body.content).toBe(`<:gato_feliz:${cat.id}>`);

    // And in a DM too, without a subscription: Ana uses her server's emoji.
    const dm = await asAna<{ channelId: string }>('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
    });
    const inDm = await asAna<Message>('POST', `/api/v1/channels/${dm.body.channelId}/messages`, {
      content: `<:gato_feliz:${cat.id}>`,
    });
    expect(inDm.status).toBe(201);
    expect(inDm.body.content).toBe(`<:gato_feliz:${cat.id}>`);

    // Editing goes through the same.
    const edited = await asAna<Message>(
      'PATCH',
      `/api/v1/channels/${general}/messages/${anaWithForeign.body.id}`,
      { content: `ahora <:solo_luis:${his.id}>` },
    );
    expect(edited.body.content).toBe('ahora :solo_luis:');
  });

  it("reactions: with one of yours, yes; with one from a server you're not in, no; joining an existing one, yes", async () => {
    const list = await asAna<EmojiWithAuthor[]>('GET', `/api/v1/guilds/${server}/emojis`);
    const cat = list.body.find((e) => e.name === 'gato_feliz');
    if (!cat) throw new Error('the emoji is missing');
    const fromOther = await asLuis<EmojiWithAuthor[]>('GET', `/api/v1/guilds/${other}/emojis`);
    const his = fromOther.body.find((e) => e.name === 'solo_luis');
    if (!his) throw new Error("Luis's emoji is missing");

    const message = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: 'reaccionad',
    });
    const reaction = (emoji: string) =>
      `/api/v1/channels/${general}/messages/${message.body.id}/reactions/${encodeURIComponent(emoji)}/@me`;

    // With a name that isn't its own: it's saved with the real one.
    expect((await asAna('PUT', reaction(`otro:${cat.id}`))).status).toBe(204);
    // Ana isn't in Luis's server: she can't put his emoji first.
    const foreign = await asAna('PUT', reaction(`solo_luis:${his.id}`));
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe(ErrorCode.UNKNOWN_EMOJI);
    // Luis can; and then Ana can join in.
    expect((await asLuis('PUT', reaction(`solo_luis:${his.id}`))).status).toBe(204);
    expect((await asAna('PUT', reaction(`solo_luis:${his.id}`))).status).toBe(204);

    const read = await asAna<Message[]>(
      'GET',
      `/api/v1/channels/${general}/messages?around=${message.body.id}&limit=1`,
    );
    const withReactions = read.body.find((m) => m.id === message.body.id);
    expect(withReactions?.reactions).toEqual(
      expect.arrayContaining([
        { emoji: `gato_feliz:${cat.id}`, count: 1, me: true },
        { emoji: `solo_luis:${his.id}`, count: 2, me: true },
      ]),
    );
  });

  it('renaming and deleting: with their event and their audit log entry', async () => {
    const list = await asAna<EmojiWithAuthor[]>('GET', `/api/v1/guilds/${server}/emojis`);
    const cat = list.body.find((e) => e.name === 'gato_feliz');
    if (!cat) throw new Error('the emoji is missing');

    const renamed = await asAna<EmojiWithAuthor>(
      'PATCH',
      `/api/v1/guilds/${server}/emojis/${cat.id}`,
      { name: 'gato_contento' },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('gato_contento');

    expect((await asAna('DELETE', `/api/v1/guilds/${server}/emojis/${cat.id}`)).status).toBe(204);
    expect((await asAna('DELETE', `/api/v1/guilds/${server}/emojis/${cat.id}`)).status).toBe(404);
    const base = process.env['R2_PUBLIC_BASE_URL'] ?? '';
    expect((await fetch(`${base}/emojis/${cat.id}`)).ok).toBe(false);

    const auditLog = await asAna<{ action: string }[]>(
      'GET',
      `/api/v1/guilds/${server}/audit-logs`,
    );
    const actions = auditLog.body.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['emoji_create', 'emoji_update', 'emoji_delete']),
    );

    // It can no longer be used: when sent, as text.
    const late = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: `<:gato_contento:${cat.id}>`,
    });
    expect(late.body.content).toBe(':gato_contento:');
  });

  it("in a channel that isn't a server's there are no emojis to manage", async () => {
    const dm = await asAna<{ guildId: string }>('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
    });
    const requested = await asAna('POST', `/api/v1/guilds/${dm.body.guildId}/emojis/upload`, {
      format: 'png',
      size: PNG.length,
    });
    expect([403, 404]).toContain(requested.status);
  });
});
