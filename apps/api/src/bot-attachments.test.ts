import { ListMultipartUploadsCommand, S3Client } from '@aws-sdk/client-s3';
import { and, eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  Permission,
  fromAnyId,
  generate,
  interactionsChannel,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
  type Webhook,
} from '@klang/shared';
import { COMMANDS_INVALIDATION_CHANNEL } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { env } from './env.js';
import { deleteObjects, listKeys } from './storage.js';
import { valkey } from './valkey.js';

/**
 * A bot's files (Klang 0.0.27, U7; docs/12, C.6) against the API of the `.env` and its storage
 * (MinIO): `multipart/form-data` with `payload_json` and `files[n]` as discord.js and discord.py
 * send it, on a message, an edit, an incoming webhook, an interaction's callback and follow-up,
 * and an ephemeral answer's (0.0.28: no row, deleted when due or with the message).
 * The type by its bytes, the server's plan limits per file and per message (cut mid-stream with
 * nothing left behind: no row, no object, no multipart upload), 10 files, `ATTACH_FILES`,
 * `attachment://` in an embed, Klang's own attachment URL in a component, and the uploads at once.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'a-long-enough-password';
const MB = 1024 * 1024;

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

interface ApiAttachment {
  id: string;
  filename: string;
  size: number;
  url: string;
  proxy_url: string;
  content_type: string;
  width?: number;
  height?: number;
}
interface ApiMessage {
  id: string;
  content: string;
  attachments: ApiAttachment[];
  embeds: { image?: { url: string; proxy_url?: string }; thumbnail?: { url: string } }[];
}

const compat = (id: string | bigint): string => toCompatId(BigInt(id)).toString();
const internal = (id: unknown): string => String(fromAnyId(BigInt(String(id))));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
      username: `f${suffix}`,
      displayName: 'Files tester',
      email: `f${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) throw new Error(`Could not register (${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User) {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: (text === '' ? null : JSON.parse(text)) as T,
    };
  };
}

/** A PNG header that says its size, then whatever bytes (only the header is ever read). */
function png(width: number, height: number, size = 2000): Buffer {
  const out = Buffer.alloc(Math.max(size, 33));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out, 0);
  out.writeUInt32BE(13, 8);
  out.write('IHDR', 12, 'latin1');
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  out[24] = 8;
  out[25] = 6;
  return out;
}

/** An "executable": a Windows PE header (`MZ`). */
function executable(size = 4096): Buffer {
  const out = Buffer.alloc(size, 0x90);
  out.write('MZ', 0, 'latin1');
  return out;
}

interface FilePart {
  readonly field?: string;
  readonly data: Buffer;
  readonly filename: string;
  readonly type?: string;
}

/** A form the way discord.js builds it: the files first, `payload_json` last. */
function formOf(payload: unknown, files: readonly FilePart[]): FormData {
  const form = new FormData();
  files.forEach((file, index) => {
    form.append(
      file.field ?? `files[${String(index)}]`,
      new Blob([file.data], { type: file.type ?? 'application/octet-stream' }),
      file.filename,
    );
  });
  if (payload !== undefined) form.append('payload_json', JSON.stringify(payload));
  return form;
}

async function answerOf<T>(response: Response): Promise<Answer<T>> {
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, headers: response.headers, body: body as T };
}

const s3 = new S3Client({
  region: 'auto',
  endpoint: env.R2_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
});

/** The multipart uploads still open under a prefix: an aborted one leaves none. */
async function openUploads(prefix: string): Promise<number> {
  const listed = await s3.send(
    new ListMultipartUploadsCommand({ Bucket: env.R2_BUCKET, Prefix: prefix }),
  );
  return listed.Uploads?.length ?? 0;
}

describe('a bot’s files (multipart/form-data)', () => {
  let ana: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let noFiles: string;
  let botId: string;
  let token: string;
  let prefix: string;
  let listener: Valkey;
  const delivered: Json[] = [];

  async function bot<T = ApiMessage>(
    method: string,
    path: string,
    body?: FormData | Json,
  ): Promise<Answer<T>> {
    const json = body !== undefined && !(body instanceof FormData);
    const response = await fetch(`${API}/api/v10${path}`, {
      method,
      headers: {
        authorization: `Bot ${token}`,
        ...(json ? { 'content-type': 'application/json' } : {}),
      },
      ...(body === undefined ? {} : { body: json ? JSON.stringify(body) : body }),
    });
    return answerOf<T>(response);
  }

  async function rowsOf(messageId: string) {
    return db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, BigInt(messageId)))
      .limit(20);
  }

  async function botRows(): Promise<number> {
    const rows = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(eq(schema.attachments.uploaderId, BigInt(botId)))
      .limit(500);
    return rows.length;
  }

  async function uploading(): Promise<number> {
    return valkey.zcard('attachments:uploading');
  }

  /** Nothing of a refused request is left: no row, no object, no open upload, no trace. */
  async function expectNothingLeft(before: { rows: number; keys: number }): Promise<void> {
    expect(await botRows()).toBe(before.rows);
    await expect.poll(async () => (await listKeys(prefix)).length).toBe(before.keys);
    expect(await openUploads(prefix)).toBe(0);
  }

  async function snapshot() {
    return { rows: await botRows(), keys: (await listKeys(prefix)).length };
  }

  async function setTier(tier: number): Promise<void> {
    await db
      .update(schema.guilds)
      .set({ tier, tierExpiresAt: null })
      .where(eq(schema.guilds.id, BigInt(server)));
  }

  async function clearLimits(): Promise<void> {
    const keys = [...(await valkey.keys(`rl:*${botId}*`)), ...(await valkey.keys('rl:bot-*'))];
    if (keys.length > 0) await valkey.del(...keys);
  }

  beforeAll(async () => {
    ana = await createUser();
    asAna = as(ana);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    }>('POST', '/api/v1/guilds', { name: 'Files' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';

    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Archivero',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    botId = created.body.application.id;
    token = created.body.token;
    prefix = `adjuntos/${botId}/`;
    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: String(
        DiscordPermission.VIEW_CHANNEL |
          DiscordPermission.SEND_MESSAGES |
          DiscordPermission.READ_MESSAGE_HISTORY |
          DiscordPermission.ATTACH_FILES,
      ),
    });
    expect(installed.status).toBe(201);
    const botRole = installed.body.roleId ?? '';

    // A channel where the bot can write but not attach (`ATTACH_FILES` denied to its role).
    noFiles = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'no-files',
      })
    ).body.id;
    const denied = await asAna('PUT', `/api/v1/channels/${noFiles}/permissions/${botRole}`, {
      targetType: 'role',
      allow: '0',
      deny: String(Permission.ATTACH_FILES),
    });
    expect(denied.status).toBe(204);

    const commandId = generate();
    await db.insert(schema.applicationCommands).values({
      id: commandId,
      applicationId: BigInt(botId),
      guildId: null,
      type: 1,
      name: 'foto',
      description: 'A picture',
      options: [],
      version: generate(),
    });
    await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify({ applicationId: botId }));
    listener = new Valkey(process.env['VALKEY_URL'] ?? '');
    listener.on('message', (_channel: string, raw: string) => {
      delivered.push((JSON.parse(raw) as { d: Json }).d);
    });
    await listener.subscribe(interactionsChannel(botId));
    await sleep(100);
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    // The test’s own files only (its bot’s and Ana’s folders): some weigh tens of MB.
    await deleteObjects([...(await listKeys(prefix)), ...(await listKeys(`adjuntos/${ana.id}/`))]);
    await listener.quit();
    s3.destroy();
    await sql.end();
    valkey.disconnect();
  });

  it('channel.send({ files }): the files stored, their rows with the message, Discord’s shape', async () => {
    const picture = png(640, 480, 300_000);
    const answer = await bot(
      'POST',
      `/channels/${general}/messages`,
      formOf(
        {
          content: 'two files',
          attachments: [
            { id: 0, filename: 'cat.png', description: 'A cat' },
            { id: 1, filename: 'notes.txt' },
          ],
        },
        [
          { data: picture, filename: 'cat.png', type: 'image/png' },
          { data: Buffer.from('hello'), filename: 'notes.txt', type: 'text/plain' },
        ],
      ),
    );
    expect(answer.status).toBe(200);
    const [image, text] = answer.body.attachments;
    expect(image).toMatchObject({
      filename: 'cat.png',
      size: picture.length,
      content_type: 'image/png',
      width: 640,
      height: 480,
    });
    expect(image?.proxy_url).toBe(image?.url);
    expect(text).toMatchObject({
      filename: 'notes.txt',
      size: 5,
      content_type: 'application/octet-stream',
    });
    expect(text?.width).toBeUndefined();

    // The bytes are there, served with the type decided by the server.
    const served = await fetch(image?.url ?? '');
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await served.arrayBuffer()).equals(picture)).toBe(true);
    const download = await fetch(text?.url ?? '');
    expect(download.headers.get('content-disposition')).toBe('attachment; filename="notes.txt"');

    // The rows: the bot's, with the message, never orphans.
    const rows = await rowsOf(internal(answer.body.id));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.uploaderId.toString()).toBe(botId);
    expect(await uploading()).toBe(0);
  });

  it('a .png that is an executable is stored as a download, not as an image', async () => {
    const answer = await bot(
      'POST',
      `/channels/${general}/messages`,
      formOf({}, [{ data: executable(), filename: 'totally-a-cat.png', type: 'image/png' }]),
    );
    expect(answer.status).toBe(200);
    const [file] = answer.body.attachments;
    expect(file?.content_type).toBe('application/octet-stream');
    expect(file?.width).toBeUndefined();
    const served = await fetch(file?.url ?? '');
    expect(served.headers.get('content-type')).toBe('application/octet-stream');
    expect(served.headers.get('content-disposition')).toBe(
      'attachment; filename="totally-a-cat.png"',
    );
  });

  it('attachment:// in an embed points at the file; one that names no file is dropped', async () => {
    const answer = await bot(
      'POST',
      `/channels/${general}/messages`,
      formOf(
        {
          embeds: [
            {
              title: 'A cat',
              image: { url: 'attachment://cat.png' },
              thumbnail: { url: 'attachment://missing.png' },
              footer: { text: 'f', icon_url: 'attachment://cat.png' },
            },
          ],
        },
        [{ data: png(10, 10), filename: 'cat.png', type: 'image/png' }],
      ),
    );
    expect(answer.status).toBe(200);
    const [file] = answer.body.attachments;
    const [embed] = answer.body.embeds;
    expect(embed?.image?.url).toBe(file?.url);
    // Klang's own file goes as it is, never through the image proxy.
    expect(embed?.image?.proxy_url).toBe(file?.url);
    expect(embed?.thumbnail).toBeUndefined();
    const [row] = await db
      .select({ richEmbeds: schema.messages.richEmbeds })
      .from(schema.messages)
      .where(eq(schema.messages.id, BigInt(internal(answer.body.id))))
      .limit(1);
    expect(JSON.stringify(row?.richEmbeds)).not.toContain('attachment://');

    // Without files, an attachment:// image is dropped like any image Klang doesn't show.
    const plain = await bot('POST', `/channels/${general}/messages`, {
      embeds: [{ title: 't', image: { url: 'attachment://cat.png' } }],
    });
    expect(plain.status).toBe(200);
    expect(plain.body.embeds[0]?.image).toBeUndefined();
  });

  it('the plan’s limit per file (free: 25 MB): cut mid-stream, nothing left', async () => {
    const before = await snapshot();
    const answer = await bot<Json>(
      'POST',
      `/channels/${general}/messages`,
      formOf({ content: 'too big' }, [{ data: Buffer.alloc(26 * MB, 1), filename: 'big.bin' }]),
    );
    expect(answer.status).toBe(413);
    expect(answer.body['code']).toBe(40005);
    expect(String(answer.body['message'])).toContain('25 MB');
    await expectNothingLeft(before);
    expect(await uploading()).toBe(0);
  });

  it('and per message: two files that fit alone but not together', async () => {
    const before = await snapshot();
    const answer = await bot<Json>(
      'POST',
      `/channels/${general}/messages`,
      formOf({}, [
        { data: Buffer.alloc(14 * MB, 2), filename: 'a.bin' },
        { data: Buffer.alloc(14 * MB, 3), filename: 'b.bin' },
      ]),
    );
    expect(answer.status).toBe(413);
    expect(answer.body['code']).toBe(40005);
    // The first one was already stored: it's deleted too.
    await expectNothingLeft(before);
  });

  it('a server with Tier 1 (100 MB): a 30 MB file goes, in parts, whole', async () => {
    await setTier(1);
    try {
      const data = Buffer.alloc(30 * MB, 4);
      data.write('end', data.length - 3, 'latin1');
      const answer = await bot(
        'POST',
        `/channels/${general}/messages`,
        formOf({}, [{ data, filename: 'video.bin' }]),
      );
      expect(answer.status).toBe(200);
      expect(answer.body.attachments[0]?.size).toBe(data.length);
      const served = Buffer.from(
        await (await fetch(answer.body.attachments[0]?.url ?? '')).arrayBuffer(),
      );
      expect(served.equals(data)).toBe(true);
    } finally {
      await setTier(0);
    }
  });

  it('the bot’s storage (the free plan’s 2 GB, docs/15): full, the upload is cut before a byte goes', async () => {
    // A row that takes almost all of it (an orphan nobody sends: deleted below).
    const filler = generate();
    await db.insert(schema.attachments).values({
      id: filler,
      messageId: null,
      uploaderId: BigInt(botId),
      filename: 'filler.bin',
      contentType: 'application/octet-stream',
      sizeBytes: 2 * 1024 * MB - 1000,
      r2Key: `adjuntos/${botId}/filler`,
    });
    try {
      const before = await snapshot();
      const answer = await bot<Json>(
        'POST',
        `/channels/${general}/messages`,
        formOf({}, [{ data: Buffer.alloc(5000, 1), filename: 'one-too-many.bin' }]),
      );
      expect(answer.status).toBe(413);
      expect(answer.body['code']).toBe(40005);
      expect(String(answer.body['message'])).toContain('2 GB');
      await expectNothingLeft(before);
    } finally {
      await db.delete(schema.attachments).where(eq(schema.attachments.id, filler));
    }
  });

  it('more than 10 files: 50035 on attachments, nothing left', async () => {
    const before = await snapshot();
    const files = Array.from({ length: 11 }, (_, index) => ({
      data: Buffer.from(`file ${String(index)}`),
      filename: `f${String(index)}.txt`,
    }));
    const answer = await bot<Json>(
      'POST',
      `/channels/${general}/messages`,
      formOf({ content: 'x' }, files),
    );
    expect(answer.status).toBe(400);
    expect(answer.body['code']).toBe(50035);
    expect(answer.body['errors']).toHaveProperty('attachments');
    await expectNothingLeft(before);
  });

  it('ATTACH_FILES (Discord’s 15, Klang’s 3): without it, 50013 and not a byte stored', async () => {
    const before = await snapshot();
    const answer = await bot<Json>(
      'POST',
      `/channels/${noFiles}/messages`,
      formOf({ content: 'x' }, [{ data: png(1, 1), filename: 'a.png' }]),
    );
    expect(answer.status).toBe(403);
    expect(answer.body['code']).toBe(50013);
    await expectNothingLeft(before);
    // Text alone, also as a form, still goes there.
    const text = await bot(
      'POST',
      `/channels/${noFiles}/messages`,
      formOf({ content: 'only text' }, []),
    );
    expect(text.status).toBe(200);
  });

  it('a message that fails after the upload (empty reply target) leaves nothing', async () => {
    const before = await snapshot();
    const answer = await bot<Json>(
      'POST',
      `/channels/${general}/messages`,
      formOf({ content: 'x', message_reference: { message_id: compat(generate()) } }, [
        { data: png(2, 2), filename: 'a.png' },
      ]),
    );
    expect(answer.status).toBe(404);
    await expectNothingLeft(before);
  });

  it('editing: attachments keeps some and drops the rest (rows and objects); new files are added', async () => {
    const sent = await bot(
      'POST',
      `/channels/${general}/messages`,
      formOf({ content: 'edit me' }, [
        { data: png(3, 3), filename: 'one.png' },
        { data: png(4, 4), filename: 'two.png' },
      ]),
    );
    expect(sent.status).toBe(200);
    const [one, two] = sent.body.attachments;
    const twoKey = two?.url.slice(env.R2_PUBLIC_BASE_URL.length + 1) ?? '';

    // Keep the first, drop the second, add a third.
    const edited = await bot(
      'PATCH',
      `/channels/${general}/messages/${sent.body.id}`,
      formOf({ attachments: [{ id: one?.id }, { id: 0 }] }, [
        { data: png(5, 5), filename: 'three.png' },
      ]),
    );
    expect(edited.status).toBe(200);
    expect(edited.body.content).toBe('edit me');
    expect(edited.body.attachments.map((file) => file.filename)).toEqual(['one.png', 'three.png']);
    expect((await rowsOf(internal(sent.body.id))).map((row) => row.filename).sort()).toEqual([
      'one.png',
      'three.png',
    ]);
    await expect.poll(async () => (await listKeys(twoKey)).length).toBe(0);

    // Without `attachments`, a JSON edit keeps them all.
    const text = await bot('PATCH', `/channels/${general}/messages/${sent.body.id}`, {
      content: 'still two',
    });
    expect(text.body.attachments).toHaveLength(2);

    // `attachments: []` and no text: nothing left to show (50006).
    const emptied = await bot<Json>('PATCH', `/channels/${general}/messages/${sent.body.id}`, {
      content: '',
      attachments: [],
    });
    expect(emptied.status).toBe(400);
    expect(emptied.body['code']).toBe(50006);
  });

  it('attachment:// in v2 components: a gallery and a file of the same form, and on an edit', async () => {
    const sent = await bot<ApiMessage & { components: Json[] }>(
      'POST',
      `/channels/${general}/messages`,
      formOf(
        {
          flags: 1 << 15,
          components: [
            { type: 12, items: [{ media: { url: 'attachment://g.png' } }] },
            { type: 13, file: { url: 'attachment://notes.txt' } },
          ],
        },
        [
          { data: png(20, 20), filename: 'g.png' },
          { data: Buffer.from('notes'), filename: 'notes.txt' },
        ],
      ),
    );
    expect(sent.status).toBe(200);
    const [gallery, file] = sent.body.attachments;
    const [galleryComponent, fileComponent] = sent.body.components as {
      items?: { media: { url: string } }[];
      file?: { url: string };
    }[];
    expect(galleryComponent?.items?.[0]?.media.url).toBe(gallery?.url);
    expect(fileComponent?.file?.url).toBe(file?.url);

    // A name of no file of the message: 50035, and the files go.
    const before = await snapshot();
    const missing = await bot<Json>(
      'POST',
      `/channels/${general}/messages`,
      formOf(
        {
          flags: 1 << 15,
          components: [{ type: 12, items: [{ media: { url: 'attachment://nope.png' } }] }],
        },
        [{ data: png(2, 2), filename: 'other.png' }],
      ),
    );
    expect(missing.status).toBe(400);
    expect(missing.body['code']).toBe(50035);
    await expectNothingLeft(before);

    // An edit: keep the file, drop the picture, a new one for the gallery (uploaded with the edit).
    const edited = await bot<ApiMessage & { components: Json[] }>(
      'PATCH',
      `/channels/${general}/messages/${sent.body.id}`,
      formOf(
        {
          attachments: [{ id: file?.id }, { id: 0 }],
          components: [
            { type: 12, items: [{ media: { url: 'attachment://new.png' } }] },
            { type: 13, file: { url: 'attachment://notes.txt' } },
          ],
        },
        [{ data: png(30, 30), filename: 'new.png' }],
      ),
    );
    expect(edited.status).toBe(200);
    expect(edited.body.attachments.map((a) => a.filename).sort()).toEqual(['new.png', 'notes.txt']);
    const newFile = edited.body.attachments.find((a) => a.filename === 'new.png');
    const items = (edited.body.components[0] as { items: { media: { url: string } }[] }).items;
    expect(items[0]?.media.url).toBe(newFile?.url);
  });

  it('a component can reuse its own attachment URL only on an edit that keeps it', async () => {
    const sent = await bot(
      'POST',
      `/channels/${general}/messages`,
      formOf({ content: 'c' }, [{ data: png(6, 6), filename: 'mine.png' }]),
    );
    const url = sent.body.attachments[0]?.url ?? '';
    const v2 = (media: string) => ({
      flags: 1 << 15,
      components: [{ type: 12, items: [{ media: { url: media } }] }],
    });
    // A new message has no files of its own: 50035, saying to upload it.
    const fresh = await bot<Json>('POST', `/channels/${general}/messages`, v2(url));
    expect(fresh.status).toBe(400);
    expect(fresh.body['code']).toBe(50035);
    expect(JSON.stringify(fresh.body['errors'])).toContain('attachment://');
    // On an edit that drops it: the same.
    const dropped = await bot<Json>('PATCH', `/channels/${general}/messages/${sent.body.id}`, {
      ...v2(url),
      attachments: [],
    });
    expect(dropped.status).toBe(400);
    expect(dropped.body['code']).toBe(50035);
  });

  it('an incoming webhook with files (its creator’s storage, the server’s limits)', async () => {
    const created = await asAna<Webhook & { url: string }>(
      'POST',
      `/api/v1/channels/${general}/webhooks`,
      { name: 'CI' },
    );
    expect(created.status).toBe(201);
    const url = created.body.url;
    const response = await fetch(`${url}?wait=true`, {
      method: 'POST',
      body: formOf(
        { content: 'build log', embeds: [{ image: { url: 'attachment://shot.png' } }] },
        [
          { data: Buffer.from('log line'), filename: 'build.log' },
          { data: png(8, 8), filename: 'shot.png' },
        ],
      ),
    });
    const answer = await answerOf<ApiMessage>(response);
    expect(answer.status).toBe(200);
    expect(answer.body.attachments.map((file) => file.filename)).toEqual(['build.log', 'shot.png']);
    expect(answer.body.embeds[0]?.image?.url).toBe(answer.body.attachments[1]?.url);
    const rows = await rowsOf(internal(answer.body.id));
    expect(rows.every((row) => row.uploaderId.toString() === ana.id)).toBe(true);

    // Too big for the server's plan: cut, and nothing in Ana's folder.
    const before = (await listKeys(`adjuntos/${ana.id}/`)).length;
    const big = await fetch(url, {
      method: 'POST',
      body: formOf({ content: 'x' }, [{ data: Buffer.alloc(26 * MB), filename: 'big.bin' }]),
    });
    expect(big.status).toBe(413);
    await expect.poll(async () => (await listKeys(`adjuntos/${ana.id}/`)).length).toBe(before);
  });

  it('an interaction’s reply with a file (callback 4), and a follow-up with one', async () => {
    const nonce = `n-${Math.random().toString(36).slice(2, 10)}`;
    const [command] = await db
      .select({ id: schema.applicationCommands.id, version: schema.applicationCommands.version })
      .from(schema.applicationCommands)
      .where(
        and(
          eq(schema.applicationCommands.applicationId, BigInt(botId)),
          eq(schema.applicationCommands.name, 'foto'),
        ),
      )
      .limit(1);
    const used = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
      kind: 'command',
      commandId: command?.id.toString(),
      commandVersion: command?.version.toString(),
      channelId: general,
      nonce,
    });
    expect(used.status).toBe(201);
    const id = compat(used.body.id);
    await expect.poll(() => delivered.some((d) => d['id'] === id)).toBe(true);
    const interactionToken = String(delivered.find((d) => d['id'] === id)?.['token']);

    const reply = await fetch(
      `${API}/api/v10/interactions/${id}/${interactionToken}/callback?with_response=true`,
      {
        method: 'POST',
        body: formOf(
          {
            type: 4,
            data: { content: 'here', embeds: [{ image: { url: 'attachment://pic.png' } }] },
          },
          [{ data: png(12, 12), filename: 'pic.png' }],
        ),
      },
    );
    const answer = await answerOf<{ resource: { message: ApiMessage } }>(reply);
    expect(answer.status).toBe(200);
    const message = answer.body.resource.message;
    expect(message.attachments[0]).toMatchObject({ filename: 'pic.png', width: 12, height: 12 });
    expect(message.embeds[0]?.image?.url).toBe(message.attachments[0]?.url);

    const followUp = await fetch(
      `${API}/api/v10/webhooks/${compat(botId)}/${interactionToken}?wait=true`,
      {
        method: 'POST',
        body: formOf({ content: 'and another' }, [{ data: png(2, 2), filename: 'more.png' }]),
      },
    );
    const followed = await answerOf<ApiMessage>(followUp);
    expect(followed.status).toBe(200);
    expect(followed.body.attachments[0]?.filename).toBe('more.png');
  });

  describe('files in ephemeral answers (0.0.28): no row, deleted when due or with the message', () => {
    /** Ana uses /foto: the interaction's compat id and token, as the bot gets them. */
    async function useFoto(): Promise<{ id: string; token: string }> {
      const [command] = await db
        .select({ id: schema.applicationCommands.id, version: schema.applicationCommands.version })
        .from(schema.applicationCommands)
        .where(
          and(
            eq(schema.applicationCommands.applicationId, BigInt(botId)),
            eq(schema.applicationCommands.name, 'foto'),
          ),
        )
        .limit(1);
      const used = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
        kind: 'command',
        commandId: command?.id.toString(),
        commandVersion: command?.version.toString(),
        channelId: general,
        nonce: `n-${Math.random().toString(36).slice(2, 10)}`,
      });
      expect(used.status).toBe(201);
      const id = compat(used.body.id);
      await expect.poll(() => delivered.some((d) => d['id'] === id)).toBe(true);
      return { id, token: String(delivered.find((d) => d['id'] === id)?.['token']) };
    }

    const keyOf = (url: string): string => url.slice(`${env.R2_PUBLIC_BASE_URL}/`.length);
    const dueAt = (key: string) => valkey.zscore('attachments:ephemeral', key);
    const stored = async (key: string): Promise<boolean> => (await listKeys(key)).includes(key);

    it('callback 4 with a file and an embed that names it: the bot and the person get it, no row', async () => {
      const { id, token: interactionToken } = await useFoto();
      const before = await snapshot();
      const reply = await fetch(
        `${API}/api/v10/interactions/${id}/${interactionToken}/callback?with_response=true`,
        {
          method: 'POST',
          body: formOf(
            {
              type: 4,
              data: {
                content: 'only for you',
                flags: 64,
                embeds: [{ image: { url: 'attachment://secret.png' } }],
              },
            },
            [{ data: png(8, 6), filename: 'secret.png' }],
          ),
        },
      );
      const answer = await answerOf<{ resource: { message: ApiMessage & { flags: number } } }>(
        reply,
      );
      expect(answer.status).toBe(200);
      const message = answer.body.resource.message;
      expect(message.flags & 64).toBe(64);
      expect(message.attachments[0]).toMatchObject({ filename: 'secret.png', width: 8, height: 6 });
      const url = message.attachments[0]?.url ?? '';
      expect(message.embeds[0]?.image?.url).toBe(url);

      // Stored with an unguessable key, without a row (nor storage spent), due within the hour.
      const key = keyOf(url);
      expect(key).toMatch(new RegExp(`^adjuntos/${botId}/\\d+-[\\w-]{22}$`));
      expect(await stored(key)).toBe(true);
      expect(await botRows()).toBe(before.rows);
      expect(await valkey.zscore('attachments:uploading', key)).toBeNull();
      const due = Number(await dueAt(key));
      expect(due).toBeGreaterThan(Date.now() + 55 * 60_000);
      expect(due).toBeLessThanOrEqual(Date.now() + 60 * 60_000);

      // The person's copy (in Valkey, what their tabs got) has it too.
      const ephemeral = JSON.parse(
        (await valkey.get(`ephemeral-message:${internal(message.id)}`)) ?? '{}',
      ) as { message: { attachments: { url: string }[] }; files: { key: string }[] };
      expect(ephemeral.message.attachments.map((file) => file.url)).toEqual([url]);
      expect(ephemeral.files.map((file) => file.key)).toEqual([key]);

      // The sweep deletes it when its time comes, and nothing before.
      const { sweepExpiredEphemeralFiles } = await import('./ephemeral-files.js');
      await sweepExpiredEphemeralFiles(Date.now());
      expect(await stored(key)).toBe(true);
      await sweepExpiredEphemeralFiles(due + 1);
      expect(await stored(key)).toBe(false);
      expect(await dueAt(key)).toBeNull();
    });

    it('deferred, then @original with a file (editReply); an edit that drops it, and a delete', async () => {
      const { id, token: interactionToken } = await useFoto();
      const deferred = await fetch(
        `${API}/api/v10/interactions/${id}/${interactionToken}/callback`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 5, data: { flags: 64 } }),
        },
      );
      expect(deferred.status).toBe(204);
      const original = `${API}/api/v10/webhooks/${compat(botId)}/${interactionToken}/messages/@original`;
      const edited = await answerOf<ApiMessage>(
        await fetch(original, {
          method: 'PATCH',
          body: formOf({ content: 'your report' }, [
            { data: Buffer.from('a,b\n1,2\n'), filename: 'report.csv', type: 'text/csv' },
          ]),
        }),
      );
      expect(edited.status).toBe(200);
      expect(edited.body.attachments[0]?.filename).toBe('report.csv');
      const first = keyOf(edited.body.attachments[0]?.url ?? '');
      expect(await stored(first)).toBe(true);

      // Another file, keeping the first: both.
      const added = await answerOf<ApiMessage>(
        await fetch(original, {
          method: 'PATCH',
          body: formOf({ attachments: [{ id: edited.body.attachments[0]?.id }, { id: 0 }] }, [
            { data: png(4, 4), filename: 'chart.png' },
          ]),
        }),
      );
      expect(added.status).toBe(200);
      expect(added.body.attachments.map((file) => file.filename)).toEqual([
        'report.csv',
        'chart.png',
      ]);
      const second = keyOf(added.body.attachments[1]?.url ?? '');

      // `attachments: []` (discord.js `removeAttachments()`): both go from storage at once.
      const dropped = await answerOf<ApiMessage>(
        await fetch(original, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ attachments: [] }),
        }),
      );
      expect(dropped.status).toBe(200);
      expect(dropped.body.attachments).toEqual([]);
      await expect.poll(() => stored(first)).toBe(false);
      expect(await stored(second)).toBe(false);
      expect(await dueAt(first)).toBeNull();

      // A follow-up with a file, then deleted: its file goes with it.
      const followUp = await answerOf<ApiMessage>(
        await fetch(`${API}/api/v10/webhooks/${compat(botId)}/${interactionToken}?wait=true`, {
          method: 'POST',
          body: formOf({ content: 'one more', flags: 64 }, [
            { data: png(2, 2), filename: 'x.png' },
          ]),
        }),
      );
      expect(followUp.status).toBe(200);
      const third = keyOf(followUp.body.attachments[0]?.url ?? '');
      expect(await stored(third)).toBe(true);
      const deleted = await fetch(
        `${API}/api/v10/webhooks/${compat(botId)}/${interactionToken}/messages/${followUp.body.id}`,
        { method: 'DELETE' },
      );
      expect(deleted.status).toBe(204);
      expect(await stored(third)).toBe(false);
      expect(await dueAt(third)).toBeNull();
    });

    it('the server’s plan limit per file holds for them too (free: 25 MB), nothing left', async () => {
      await setTier(0);
      const { id, token: interactionToken } = await useFoto();
      const before = await snapshot();
      const reply = await fetch(`${API}/api/v10/interactions/${id}/${interactionToken}/callback`, {
        method: 'POST',
        body: formOf({ type: 4, data: { content: 'big', flags: 64 } }, [
          { data: png(2, 2, 26 * MB), filename: 'big.png' },
        ]),
      });
      expect(reply.status).toBe(413);
      await expectNothingLeft(before);
    });
  });

  it('uploads at once: past the cap per uploader, 429 with Retry-After (shared), before reading', async () => {
    // Two slow uploads hold the bot's two slots; the third is turned away at once.
    const encoder = new TextEncoder();
    const boundary = 'slow-boundary';
    const opened: (() => void)[] = [];
    const slow = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="files[0]"; filename="slow.bin"\r\n\r\nabc`,
            ),
          );
          opened.push(() => {
            controller.enqueue(encoder.encode(`\r\n--${boundary}--\r\n`));
            controller.close();
          });
        },
      });
    const send = (body: ReadableStream<Uint8Array>) =>
      fetch(`${API}/api/v10/channels/${general}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bot ${token}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        duplex: 'half',
      });
    const first = send(slow());
    const second = send(slow());
    await sleep(300);
    const third = await bot<Json>(
      'POST',
      `/channels/${general}/messages`,
      formOf({ content: 'x' }, [{ data: png(1, 1), filename: 'a.png' }]),
    );
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('1');
    expect(third.headers.get('x-ratelimit-scope')).toBe('shared');
    expect(third.body['retry_after']).toBe(1);
    for (const finish of opened) finish();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
  });

  it('several large uploads at once all arrive whole (Tier 2)', async () => {
    await setTier(2);
    try {
      const sizes = [40 * MB, 40 * MB];
      const answers = await Promise.all(
        sizes.map((size, index) =>
          bot(
            'POST',
            `/channels/${general}/messages`,
            formOf({}, [
              { data: Buffer.alloc(size, index + 10), filename: `big-${String(index)}.bin` },
            ]),
          ),
        ),
      );
      for (const [index, answer] of answers.entries()) {
        expect(answer.status).toBe(200);
        expect(answer.body.attachments[0]?.size).toBe(sizes[index]);
      }
      expect(await uploading()).toBe(0);
    } finally {
      await setTier(0);
    }
  }, 120_000);
});
