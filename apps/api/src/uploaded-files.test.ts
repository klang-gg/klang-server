import { eq, schema } from '@klang/db';
import { ErrorCode } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { tombstoneAsStaff } from './messages.js';
import { promotePendingImage, readPendingImage } from './pending-image.js';
import {
  ObjectChangedError,
  copyObject,
  createUploadUrl,
  deleteObject,
  headObject,
  readStoredPrefix,
} from './storage.js';
import { valkey } from './valkey.js';

/**
 * The files people upload (docs/09, uploads and deleted files; 0.0.22 audit), against the
 * running API and the development storage (MinIO):
 *
 *  - a deleted message (by its author, by the staff, with its channel) takes its
 *    attachments out of storage and out of the uploader's storage count;
 *  - an attachment's URL carries 128 random bits;
 *  - an image is confirmed only in the version that was checked, with its size signed,
 *    and never bigger than its kind's longest side.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: env.WEB_ORIGIN, 'content-type': 'application/json' };

/** A valid 1 × 1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** The same PNG claiming other dimensions in its header (what the decoder would allocate). */
function pngOf(width: number, height: number): Buffer {
  const copy = Buffer.from(PNG);
  copy.writeUInt32BE(width, 16);
  copy.writeUInt32BE(height, 20);
  return copy;
}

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
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({
      username: `f${suffix}`,
      displayName: 'Ficheros',
      email: `f${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  expect(claim.ok).toBe(true);
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

function as(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the shape of the response, as in public-content-moderation.test
  return async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

interface Ticket {
  readonly id: string;
  readonly uploadUrl: string;
  readonly url: string;
  readonly contentType: string;
  readonly contentDisposition: string | null;
}

const keyOf = (url: string) => url.slice(env.R2_PUBLIC_BASE_URL.length + 1);

/** Waits until storage no longer has the object (it's deleted after the response). */
async function gone(key: string): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await headObject(key)) === null) return true;
    await new Promise((done) => setTimeout(done, 100));
  }
  return false;
}

async function attachmentRow(id: string) {
  const [row] = await db
    .select({ id: schema.attachments.id })
    .from(schema.attachments)
    .where(eq(schema.attachments.id, BigInt(id)))
    .limit(1);
  return row ?? null;
}

let ana: User;
let byAna: ReturnType<typeof as>;
let guildId: string;
let channelId: string;

beforeAll(async () => {
  ana = await createUser();
  byAna = as(ana);
  const guild = await byAna<{ id: string; channels: { id: string; type: string }[] }>(
    'POST',
    '/api/v1/guilds',
    { name: 'Ficheros' },
  );
  expect(guild.status).toBe(201);
  guildId = guild.body.id;
  channelId = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
}, 30_000);

afterAll(async () => {
  await sql.end();
  valkey.disconnect();
});

/** Requests, uploads and sends an attachment in a channel; returns the message and the file. */
async function sendWithAttachment(channel: string) {
  const bytes = Buffer.from(`adjunto ${Math.random().toString(36)}`);
  const ticket = await byAna<Ticket>('POST', `/api/v1/channels/${channel}/attachments`, {
    filename: 'nota.txt',
    contentType: 'text/plain',
    sizeBytes: bytes.length,
  });
  expect(ticket.status).toBe(200);
  const upload = await fetch(ticket.body.uploadUrl, {
    method: 'PUT',
    headers: {
      'content-type': ticket.body.contentType,
      ...(ticket.body.contentDisposition === null
        ? {}
        : { 'content-disposition': ticket.body.contentDisposition }),
    },
    body: bytes,
  });
  expect(upload.ok).toBe(true);
  const sent = await byAna<{ id: string }>('POST', `/api/v1/channels/${channel}/messages`, {
    content: 'con adjunto',
    attachmentIds: [ticket.body.id],
  });
  expect(sent.status).toBe(201);
  const key = keyOf(ticket.body.url);
  expect(await headObject(key)).not.toBeNull();
  return { messageId: sent.body.id, attachmentId: ticket.body.id, key };
}

describe('attachment keys', () => {
  it('carry 128 random bits after the snowflake, different each time', async () => {
    const ask = () =>
      byAna<Ticket>('POST', `/api/v1/channels/${channelId}/attachments`, {
        filename: 'a.txt',
        contentType: 'text/plain',
        sizeBytes: 3,
      });
    const [first, second] = [await ask(), await ask()];
    const shape = new RegExp(`^adjuntos/${ana.id}/(\\d+)-([A-Za-z0-9_-]{22})$`);
    const a = shape.exec(keyOf(first.body.url));
    const b = shape.exec(keyOf(second.body.url));
    expect(a?.[1]).toBe(first.body.id);
    expect(b?.[1]).toBe(second.body.id);
    expect(a?.[2]).not.toBe(b?.[2]);
  });
});

describe('the files of deleted messages', () => {
  it('deleting a message deletes its attachments: the row now, the file right after', async () => {
    const { messageId, attachmentId, key } = await sendWithAttachment(channelId);
    const deleted = await byAna('DELETE', `/api/v1/channels/${channelId}/messages/${messageId}`);
    expect(deleted.status).toBe(204);
    // It stops counting towards the uploader's storage at once.
    expect(await attachmentRow(attachmentId)).toBeNull();
    expect(await gone(key)).toBe(true);
  }, 30_000);

  it('a message the staff removes loses its files too', async () => {
    const { messageId, attachmentId, key } = await sendWithAttachment(channelId);
    await tombstoneAsStaff(BigInt(messageId));
    expect(await attachmentRow(attachmentId)).toBeNull();
    expect(await gone(key)).toBe(true);
  }, 30_000);

  it('deleting a channel deletes the files of its messages', async () => {
    const created = await byAna<{ id: string }>('POST', `/api/v1/guilds/${guildId}/channels`, {
      name: 'efimero',
      type: 'text',
    });
    expect(created.status).toBe(201);
    const { attachmentId, key } = await sendWithAttachment(created.body.id);
    const deleted = await byAna('DELETE', `/api/v1/channels/${created.body.id}`);
    expect(deleted.status).toBeLessThan(300);
    expect(await gone(key)).toBe(true);
    expect(await attachmentRow(attachmentId)).toBeNull();
  }, 30_000);
});

describe('confirming an uploaded image', () => {
  it('the avatar’s size is signed: more than declared doesn’t upload', async () => {
    const requested = await byAna<{ uploadUrl: string }>('POST', '/api/v1/users/@me/avatar', {
      format: 'png',
      size: PNG.length,
    });
    expect(requested.status).toBe(200);
    const tooMuch = await fetch(requested.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: Buffer.concat([PNG, PNG]),
    });
    expect(tooMuch.ok).toBe(false);
  });

  // A 0.0.21 web didn't declare it, and 0.0.22 let it through unsigned for the length; since
  // 0.0.23 the size is required again.
  it('an avatar requested without its size, as a 0.0.21 web did, is a 400', async () => {
    const requested = await byAna<{ code: number }>('POST', '/api/v1/users/@me/avatar', {
      format: 'png',
    });
    expect(requested.status).toBe(400);
    expect(requested.body.code).toBe(ErrorCode.INVALID_BODY);
  });

  it('a file uploaded again after the check is neither read nor copied', async () => {
    const key = `pending/avatars/${ana.id}/${Date.now().toString()}.png`;
    const target = `avatars/${ana.id}/${Date.now().toString()}-test.png`;
    const put = async (bytes: Buffer, type: string) => {
      const url = await createUploadUrl(key, type, { contentLength: bytes.length });
      const response = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': type },
        body: bytes,
      });
      expect(response.ok).toBe(true);
    };
    await put(PNG, 'image/png');
    const checked = await readPendingImage(key);
    expect(checked?.format).toBe('png');
    expect(checked?.dimensions).toEqual({ width: 1, height: 1 });

    // Uploaded again with the same URL in between: an animated GIF.
    await put(GIF, 'image/png');
    if (!checked) throw new Error('unreachable');
    await expect(readStoredPrefix(key, 16, checked.etag)).rejects.toBeInstanceOf(
      ObjectChangedError,
    );
    await expect(copyObject(key, target, checked.etag)).rejects.toBeInstanceOf(ObjectChangedError);
    const promoted = promotePendingImage(key, target, checked);
    await expect(promoted).rejects.toBeInstanceOf(ApiError);
    await expect(promoted).rejects.toMatchObject({ status: 409 });
    expect(await headObject(target)).toBeNull();
    await deleteObject(key).catch(() => undefined);
  });

  it('the checked version is the one that ends up in place', async () => {
    const requested = await byAna<{ uploadUrl: string; key: string }>(
      'POST',
      '/api/v1/users/@me/avatar',
      { format: 'png', size: PNG.length },
    );
    await fetch(requested.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: PNG,
    });
    const set = await byAna<{ avatarUrl: string }>('PUT', '/api/v1/users/@me/avatar', {
      key: requested.body.key,
    });
    expect(set.status).toBe(200);
    const placed = await headObject(keyOf(set.body.avatarUrl));
    expect(placed?.size).toBe(PNG.length);
  });

  it.each([
    ['an avatar', '/api/v1/users/@me/avatar', pngOf(16_000, 16_000), 4096],
    ['an avatar, wide', '/api/v1/users/@me/avatar', pngOf(4097, 10), 4096],
  ] as const)('%s bigger than its longest side is refused', async (_, route, bytes, maxSide) => {
    const requested = await byAna<{ uploadUrl: string; key: string }>('POST', route, {
      format: 'png',
      size: bytes.length,
    });
    expect(requested.status).toBe(200);
    await fetch(requested.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: bytes,
    });
    const confirmed = await byAna<{ details: { dimensions?: string; maxSide?: number } }>(
      'PUT',
      route,
      { key: requested.body.key },
    );
    expect(confirmed.status).toBe(400);
    expect(confirmed.body.details.maxSide).toBe(maxSide);
    expect(confirmed.body.details.dimensions).toBeTypeOf('string');
    // And it doesn't stay in `pending/` either.
    expect(await headObject(requested.body.key)).toBeNull();
  });

  it('a server icon and an emoji have their longest side too', async () => {
    // Someone else, with a server of their own: uploading has a limit of 10 per minute.
    const bea = as(await createUser());
    const server = await bea<{ id: string }>('POST', '/api/v1/guilds', { name: 'Iconos' });
    const guildId = server.body.id;
    const big = pngOf(8000, 8000);
    const iconUpload = await bea<{ uploadUrl: string; key: string }>(
      'POST',
      `/api/v1/guilds/${guildId}/icon`,
      { format: 'png', size: big.length },
    );
    expect(iconUpload.status).toBe(200);
    await fetch(iconUpload.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: big,
    });
    const iconSet = await bea<{ details: { maxSide?: number } }>(
      'PUT',
      `/api/v1/guilds/${guildId}/icon`,
      { key: iconUpload.body.key },
    );
    expect(iconSet.status).toBe(400);
    expect(iconSet.body.details.maxSide).toBe(4096);

    const emoji = pngOf(2048, 2048);
    const emojiUpload = await bea<{ uploadUrl: string; key: string }>(
      'POST',
      `/api/v1/guilds/${guildId}/emojis/upload`,
      { format: 'png', size: emoji.length },
    );
    expect(emojiUpload.status).toBe(200);
    await fetch(emojiUpload.body.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: emoji,
    });
    const created = await bea<{ details: { maxSide?: number } }>(
      'POST',
      `/api/v1/guilds/${guildId}/emojis`,
      { name: 'enorme', key: emojiUpload.body.key },
    );
    expect(created.status).toBe(400);
    expect(created.body.details.maxSide).toBe(1024);
  });
});
