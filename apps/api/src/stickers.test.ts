import { eq, schema } from '@klang/db';
import {
  ErrorCode,
  STICKER_MAX_BYTES,
  Permission,
  type Message,
  type StickerWithAuthor,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Server stickers against the real API (the one in the `.env`) and the development storage,
 * like emojis (emojis.test.ts): who can upload them, the cap per tier and the downgrade, the
 * magic bytes and the dimensions, the event to the server, and sending them: one from your
 * server in a DM yes, one from a server you're not in no, and a deleted one leaves the message
 * with its gap (`sticker: null`).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const CDN = process.env['R2_PUBLIC_BASE_URL'] ?? '';

/** A real 1×1 PNG (static) and a 1×1 GIF (a GIF counts as animated). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** The same PNG with an `acTL` chunk before the first `IDAT`: an APNG, which moves. */
const APNG = Buffer.concat([
  PNG.subarray(0, 33),
  Buffer.from([0, 0, 0, 8, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]),
  PNG.subarray(33),
]);

/** A PNG whose header says it's 400 × 400: more than fits in a sticker. */
const BIG_PNG = Buffer.from(PNG);
BIG_PNG.writeUInt32BE(400, 16);
BIG_PNG.writeUInt32BE(400, 20);

/** The start of a JPEG: a real image, but not one of the kinds a sticker accepts. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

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
      username: `s${suffix}`,
      displayName: 'Sticker',
      email: `s${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in emojis.test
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

describe('server stickers', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let server: string;
  let general: string;
  /** A server of Luis's that Ana isn't in. */
  let other: string;
  /** Ana and Luis's DM. */
  let dm: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { event: string; data: unknown }[] = [];

  /** Uploads a sticker end to end, like the web. */
  async function uploadSticker(
    who: ReturnType<typeof actingAs>,
    guildId: string,
    data: { name: string; emoji?: string; description?: string },
    bytes = PNG,
    type = 'image/png',
    format: 'png' | 'gif' | 'webp' = 'png',
  ) {
    const requested = await who<Upload>('POST', `/api/v1/guilds/${guildId}/stickers/upload`, {
      format,
      size: bytes.length,
    });
    if (requested.status !== 200) {
      return requested as unknown as { status: number; body: WithError };
    }
    expect((await upload(requested.body, bytes, type)).ok).toBe(true);
    return who<StickerWithAuthor & WithError & { details?: unknown }>(
      'POST',
      `/api/v1/guilds/${guildId}/stickers`,
      { emoji: '😺', ...data, key: requested.body.key },
    );
  }

  /**
   * Without waiting on the limits: the tests upload and send many in a row. Only the buckets of
   * these two people and these two servers.
   */
  async function clearLimits(): Promise<void> {
    const keys = [ana.id, luis.id].flatMap((id) => [`rl:upload:${id}`, `rl:global:${id}`]);
    keys.push(`rl:stickers:${server}`, `rl:stickers:${other}`);
    for (const channel of [general, dm]) {
      for (const id of [ana.id, luis.id]) keys.push(`rl:message:${channel}:${id}`);
    }
    await valkey.del(...keys);
  }

  /** The message as it reads on its page. */
  async function read(who: ReturnType<typeof actingAs>, channel: string, id: string) {
    const page = await who<Message[]>(
      'GET',
      `/api/v1/channels/${channel}/messages?around=${id}&limit=1`,
    );
    return page.body.find((m) => m.id === id);
  }

  async function stickerNamed(name: string): Promise<StickerWithAuthor> {
    const list = await asAna<StickerWithAuthor[]>('GET', `/api/v1/guilds/${server}/stickers`);
    const sticker = list.body.find((s) => s.name === name);
    if (!sticker) throw new Error(`sticker ${name} is missing`);
    return sticker;
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    const created = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Con stickers' },
    );
    server = created.body.id;
    general = created.body.channels.find((c) => c.type === 'text')?.id ?? '';
    // Luis joins Ana's with an invite.
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    // And he has his own, where Ana isn't.
    const his = await asLuis<{ id: string }>('POST', '/api/v1/guilds', { name: 'De Luis' });
    other = his.body.id;
    const conversation = await asAna<{ channelId: string }>('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
    });
    dm = conversation.body.channelId;

    await clearLimits();
    await listener.subscribe(`guild:${server}`);
    listener.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as { event: string; data: unknown });
    });
  }, 30_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  it('the owner uploads one: with its emoji, its description and its author, it’s announced and the image is at stickers/<id>', async () => {
    const created = await uploadSticker(asAna, server, {
      name: '  Gato feliz ',
      emoji: '😺',
      description: 'Un gato que sonríe',
    });
    expect(created.status).toBe(201);
    const sticker = created.body as StickerWithAuthor;
    expect(sticker).toMatchObject({
      name: 'Gato feliz',
      emoji: '😺',
      description: 'Un gato que sonríe',
      animated: false,
      guildId: server,
    });
    expect(sticker.user?.id).toBe(ana.id);

    // The image is served from nothing but the id (it's what a message renders).
    const image = await fetch(`${CDN}/stickers/${sticker.id}`);
    expect(image.ok).toBe(true);
    expect(image.headers.get('content-type')).toBe('image/png');

    await expect
      .poll(() =>
        events.some(
          (e) =>
            e.event === 'GUILD_STICKERS_UPDATE' &&
            (e.data as { stickers: { id: string }[] }).stickers.some((x) => x.id === sticker.id),
        ),
      )
      .toBe(true);

    // And it travels in the server view (READY and GUILD_CREATE), without the description.
    const view = await asLuis<{ stickers: unknown[] }>('GET', `/api/v1/guilds/${server}`);
    expect(view.body.stickers).toContainEqual({
      id: sticker.id,
      name: 'Gato feliz',
      emoji: '😺',
      animated: false,
    });
  });

  it('a GIF and an APNG are animated: the file says so', async () => {
    const gif = await uploadSticker(asAna, server, { name: 'Baila' }, GIF, 'image/gif', 'gif');
    expect(gif.status).toBe(201);
    expect((gif.body as StickerWithAuthor).animated).toBe(true);

    const apng = await uploadSticker(asAna, server, { name: 'Gira' }, APNG);
    expect(apng.status).toBe(201);
    expect((apng.body as StickerWithAuthor).animated).toBe(true);
  });

  it('without MANAGE_GUILD_EXPRESSIONS, 403 (neither uploading nor seeing the list); with a role that gives it, yes', async () => {
    const requested = await asLuis('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'png',
      size: PNG.length,
    });
    expect(requested.status).toBe(403);
    expect(requested.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);
    expect((await asLuis('GET', `/api/v1/guilds/${server}/stickers`)).status).toBe(403);

    const role = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
      name: 'Expresiones',
      permissions: Permission.MANAGE_GUILD_EXPRESSIONS.toString(),
    });
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server}/members/${luis.id}/roles/${role.body.id}`))
        .status,
    ).toBe(204);
    const created = await uploadSticker(asLuis, server, { name: 'De Luis', emoji: '🐶' });
    expect(created.status).toBe(201);
    expect((created.body as StickerWithAuthor).user?.id).toBe(luis.id);
  });

  it('the name is unique case-insensitively, and name, emoji and description have their shape', async () => {
    const repeated = await uploadSticker(asAna, server, { name: 'GATO FELIZ' });
    expect(repeated.status).toBe(400);
    expect(repeated.body.code).toBe(ErrorCode.STICKER_NAME_TAKEN);

    const requested = await asAna<Upload>('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'png',
      size: PNG.length,
    });
    await upload(requested.body, PNG, 'image/png');
    const bads = [
      { name: 'a', emoji: '😺' },
      { name: 'x'.repeat(31), emoji: '😺' },
      { name: 'con\nsalto', emoji: '😺' },
      { name: 'Bien', emoji: 'gato' },
      { name: 'Bien', emoji: '😺😺' },
      { name: 'Bien', emoji: '😺', description: 'x'.repeat(101) },
    ];
    for (const data of bads) {
      const bad = await asAna('POST', `/api/v1/guilds/${server}/stickers`, {
        ...data,
        key: requested.body.key,
      });
      expect(bad.status, JSON.stringify(data)).toBe(400);
    }
  });

  it('validates by magic bytes: neither a text named like a PNG nor a JPEG gets in', async () => {
    const fake = await uploadSticker(
      asAna,
      server,
      { name: 'Falso' },
      Buffer.from('esto no es una imagen, aunque diga image/png'),
    );
    expect(fake.status).toBe(400);
    expect(fake.body.code).toBe(ErrorCode.INVALID_BODY);

    const jpeg = await uploadSticker(asAna, server, { name: 'Foto' }, JPEG);
    expect(jpeg.status).toBe(400);
    expect(jpeg.body.code).toBe(ErrorCode.INVALID_BODY);
    // It can't even be requested as JPEG.
    const requested = await asAna('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'jpeg',
      size: 100,
    });
    expect(requested.status).toBe(400);
  });

  it('more than 320 × 320 doesn’t get in (STICKER_TOO_BIG), and what was uploaded is deleted', async () => {
    const requested = await asAna<Upload>('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'png',
      size: BIG_PNG.length,
    });
    await upload(requested.body, BIG_PNG, 'image/png');
    const big = await asAna<WithError & { details?: unknown }>(
      'POST',
      `/api/v1/guilds/${server}/stickers`,
      { name: 'Enorme', emoji: '🐘', key: requested.body.key },
    );
    expect(big.status).toBe(400);
    expect(big.body.code).toBe(ErrorCode.STICKER_TOO_BIG);
    expect(big.body.details).toMatchObject({ width: 400, height: 400, max: 320 });
    // It's gone: it can't be claimed again.
    const again = await asAna('POST', `/api/v1/guilds/${server}/stickers`, {
      name: 'Enorme',
      emoji: '🐘',
      key: requested.body.key,
    });
    expect(again.status).toBe(404);
  });

  it('the size is signed: over 512 KB can’t even be requested, and uploading more than requested fails', async () => {
    const big = await asAna('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'png',
      size: STICKER_MAX_BYTES + 1,
    });
    expect(big.status).toBe(400);

    const requested = await asAna<Upload>('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'png',
      size: PNG.length,
    });
    const more = Buffer.concat([PNG, Buffer.alloc(100)]);
    expect((await upload(requested.body, more, 'image/png')).ok).toBe(false);
  });

  it('a key from another server or a made-up one is no good (403)', async () => {
    const requested = await asLuis<Upload>('POST', `/api/v1/guilds/${other}/stickers/upload`, {
      format: 'png',
      size: PNG.length,
    });
    await upload(requested.body, PNG, 'image/png');
    const foreign = await asAna('POST', `/api/v1/guilds/${server}/stickers`, {
      name: 'Robado',
      emoji: '🦝',
      key: requested.body.key,
    });
    expect(foreign.status).toBe(403);
    const weird = await asAna('POST', `/api/v1/guilds/${server}/stickers`, {
      name: 'Raro',
      emoji: '🦝',
      key: `pending/stickers/${server}/../../avatars/1.png`,
    });
    expect(weird.status).toBe(403);
  });

  it('the cap is the tier’s: 5 without a tier and 15 with Tier 1; on dropping, none is deleted and no other is uploaded', async () => {
    // There are already four (Gato feliz, Baila, Gira, De Luis): one more fills the 5.
    expect((await uploadSticker(asAna, server, { name: 'Quinto' })).status).toBe(201);
    const requested = await asAna('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'png',
      size: PNG.length,
    });
    expect(requested.status).toBe(403);
    expect(requested.body.code).toBe(ErrorCode.STICKER_LIMIT_REACHED);

    // With Tier 1, 15 fit.
    await db
      .update(schema.guilds)
      .set({ tier: 1 })
      .where(eq(schema.guilds.id, BigInt(server)));
    expect((await uploadSticker(asAna, server, { name: 'Con tier' })).status).toBe(201);
    expect((await uploadSticker(asAna, server, { name: 'Séptimo' })).status).toBe(201);

    // On dropping a tier, none is deleted: all 7 stay, and no other is uploaded.
    await db
      .update(schema.guilds)
      .set({ tier: 0 })
      .where(eq(schema.guilds.id, BigInt(server)));
    const list = await asAna<StickerWithAuthor[]>('GET', `/api/v1/guilds/${server}/stickers`);
    expect(list.body).toHaveLength(7);
    const again = await asAna('POST', `/api/v1/guilds/${server}/stickers/upload`, {
      format: 'png',
      size: PNG.length,
    });
    expect(again.body.code).toBe(ErrorCode.STICKER_LIMIT_REACHED);

    // And the extra ones can still be sent.
    const seventh = await stickerNamed('Séptimo');
    const sent = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: '',
      stickerId: seventh.id,
    });
    expect(sent.status).toBe(201);
    expect(sent.body.sticker?.id).toBe(seventh.id);
  });

  it('sending: one from your server in a DM yes, with its event and when read; with or without text', async () => {
    const cat = await stickerNamed('Gato feliz');
    const inDm = await asAna<Message>('POST', `/api/v1/channels/${dm}/messages`, {
      content: '',
      nonce: 'sticker-1',
      stickerId: cat.id,
    });
    expect(inDm.status).toBe(201);
    expect(inDm.body.sticker).toEqual({
      id: cat.id,
      name: 'Gato feliz',
      description: 'Un gato que sonríe',
      animated: false,
    });
    expect(inDm.body.content).toBe('');

    // Luis reads it the same (he's in the server, but it wouldn't matter: the image comes from the id).
    const readBack = await read(asLuis, dm, inDm.body.id);
    expect(readBack?.sticker?.name).toBe('Gato feliz');

    // In the server, with text and as a reply.
    const withText = await asLuis<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: 'mira esto',
      stickerId: cat.id,
    });
    expect(withText.status).toBe(201);
    expect(withText.body.content).toBe('mira esto');
    expect(withText.body.sticker?.id).toBe(cat.id);
    await expect
      .poll(() =>
        events.some(
          (e) =>
            e.event === 'MESSAGE_CREATE' &&
            (e.data as Message).id === withText.body.id &&
            (e.data as Message).sticker?.id === cat.id,
        ),
      )
      .toBe(true);

    // A message without a sticker doesn't carry the field.
    const noSticker = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: 'solo texto',
    });
    expect('sticker' in noSticker.body).toBe(false);
  });

  it('sending one from a server you’re not in, one that doesn’t exist or with a poll: it doesn’t go out', async () => {
    const fromOther = await uploadSticker(asLuis, other, { name: 'Solo Luis', emoji: '🦊' });
    expect(fromOther.status).toBe(201);
    const his = fromOther.body as StickerWithAuthor;

    // Ana isn't in Luis's server: neither in the DM nor in her own server.
    for (const channel of [dm, general]) {
      const foreign = await asAna<Message & WithError>(
        'POST',
        `/api/v1/channels/${channel}/messages`,
        {
          content: 'hola',
          stickerId: his.id,
        },
      );
      expect(foreign.status).toBe(404);
      expect(foreign.body.code).toBe(ErrorCode.UNKNOWN_STICKER);
    }
    const madeUp = await asAna('POST', `/api/v1/channels/${dm}/messages`, {
      content: '',
      stickerId: '123456789',
    });
    expect(madeUp.body.code).toBe(ErrorCode.UNKNOWN_STICKER);

    // Luis can, in the DM with Ana (he's in his server).
    const luisInDm = await asLuis<Message>('POST', `/api/v1/channels/${dm}/messages`, {
      content: '',
      stickerId: his.id,
    });
    expect(luisInDm.status).toBe(201);

    const cat = await stickerNamed('Gato feliz');
    const withPoll = await asAna('POST', `/api/v1/channels/${general}/messages`, {
      content: '',
      stickerId: cat.id,
      poll: {
        question: '¿Sí?',
        answers: [{ text: 'Sí' }, { text: 'No' }],
        duration: 24,
        allowMultiselect: false,
      },
    });
    expect(withPoll.status).toBe(400);
    expect(withPoll.body.code).toBe(ErrorCode.INVALID_BODY);
  });

  it('editing: name, emoji and description; messages show the new values, and it lands in the audit log', async () => {
    const cat = await stickerNamed('Gato feliz');
    const message = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: '',
      stickerId: cat.id,
    });

    const edited = await asAna<StickerWithAuthor & WithError>(
      'PATCH',
      `/api/v1/guilds/${server}/stickers/${cat.id}`,
      { name: 'Gato contento', emoji: '😸', description: '' },
    );
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ name: 'Gato contento', emoji: '😸', description: null });

    const readBack = await read(asAna, general, message.body.id);
    expect(readBack?.sticker).toEqual({
      id: cat.id,
      name: 'Gato contento',
      description: null,
      animated: false,
    });
    // With nothing to change, 400; changing only the case of the same one, yes.
    expect((await asAna('PATCH', `/api/v1/guilds/${server}/stickers/${cat.id}`, {})).status).toBe(
      400,
    );
    expect(
      (
        await asAna('PATCH', `/api/v1/guilds/${server}/stickers/${cat.id}`, {
          name: 'GATO CONTENTO',
        })
      ).status,
    ).toBe(200);
    // With another's name, no.
    const clash = await asAna('PATCH', `/api/v1/guilds/${server}/stickers/${cat.id}`, {
      name: 'baila',
    });
    expect(clash.body.code).toBe(ErrorCode.STICKER_NAME_TAKEN);
    // One from another server isn't edited from this one.
    const fromOther = await asLuis<StickerWithAuthor[]>('GET', `/api/v1/guilds/${other}/stickers`);
    const foreign = fromOther.body[0];
    const crossed = await asAna('PATCH', `/api/v1/guilds/${server}/stickers/${foreign?.id ?? ''}`, {
      name: 'Mío',
    });
    expect(crossed.status).toBe(404);
    expect(crossed.body.code).toBe(ErrorCode.UNKNOWN_STICKER);
  });

  it('deleting: the image goes, the message keeps its gap (sticker: null) and it lands in the audit log', async () => {
    const dance = await stickerNamed('Baila');
    const message = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: 'con texto',
      stickerId: dance.id,
    });
    expect(message.body.sticker?.animated).toBe(true);

    expect((await asAna('DELETE', `/api/v1/guilds/${server}/stickers/${dance.id}`)).status).toBe(
      204,
    );
    expect((await asAna('DELETE', `/api/v1/guilds/${server}/stickers/${dance.id}`)).status).toBe(
      404,
    );
    expect((await fetch(`${CDN}/stickers/${dance.id}`)).ok).toBe(false);

    // When reading it, the gap; and when editing its text, too (the sticker is looked up at the same time).
    const readBack = await read(asLuis, general, message.body.id);
    expect(readBack?.sticker).toBeNull();
    expect(readBack?.content).toBe('con texto');
    const edited = await asAna<Message>(
      'PATCH',
      `/api/v1/channels/${general}/messages/${message.body.id}`,
      { content: 'editado' },
    );
    expect(edited.status).toBe(200);
    expect(edited.body.sticker).toBeNull();

    // It can no longer be sent.
    const late = await asAna('POST', `/api/v1/channels/${general}/messages`, {
      content: '',
      stickerId: dance.id,
    });
    expect(late.body.code).toBe(ErrorCode.UNKNOWN_STICKER);

    const log = await asAna<{ action: string }[]>('GET', `/api/v1/guilds/${server}/audit-logs`);
    expect(log.body.map((e) => e.action)).toEqual(
      expect.arrayContaining(['sticker_create', 'sticker_update', 'sticker_delete']),
    );
  });

  it('on editing, a message with a live sticker keeps carrying it; and a tombstone carries no sticker', async () => {
    const cat = await stickerNamed('GATO CONTENTO');
    const message = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
      content: 'antes',
      stickerId: cat.id,
    });
    const edited = await asAna<Message>(
      'PATCH',
      `/api/v1/channels/${general}/messages/${message.body.id}`,
      { content: 'después' },
    );
    expect(edited.body.sticker?.id).toBe(cat.id);

    expect(
      (await asAna('DELETE', `/api/v1/channels/${general}/messages/${message.body.id}`)).status,
    ).toBe(204);
    const tombstone = await read(asAna, general, message.body.id);
    expect(tombstone?.deletedAt).not.toBeNull();
    expect(tombstone && 'sticker' in tombstone).toBe(false);
  });

  it('in a DM there are no stickers to manage', async () => {
    const conversation = await asAna<{ guildId: string }>('POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
    });
    const requested = await asAna(
      'POST',
      `/api/v1/guilds/${conversation.body.guildId}/stickers/upload`,
      {
        format: 'png',
        size: PNG.length,
      },
    );
    expect([403, 404]).toContain(requested.status);
  });
});
