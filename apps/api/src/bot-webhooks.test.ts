import { and, desc, eq, inArray, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  ERROR_MESSAGES,
  ErrorCode,
  fromAnyId,
  generate,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
  type Message,
  type Webhook,
} from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * The bots' API gaps of Klang 0.0.28 (U6), against the real API of the `.env`: managing incoming
 * webhooks with a bot token (`MANAGE_WEBHOOKS`, the caps, the avatar as Discord's image data,
 * `X-Audit-Log-Reason` and `WEBHOOKS_UPDATE`), creating a sticker from Discord's form (its types,
 * sizes, magic bytes and the tier's cap) and an attachment's `description` (stored and returned,
 * from a bot's message, an edit and a webhook).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly body: T;
}

const compat = (id: string): string => toCompatId(BigInt(id)).toString();
const internal = (id: string): string => String(fromAnyId(BigInt(id)));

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
      username: `w${suffix}`,
      displayName: 'Webhook tester',
      email: `w${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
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
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

/** A request as a bot library sends it: JSON or a form, and an optional `X-Audit-Log-Reason`. */
async function call<T = Json>(
  token: string,
  method: string,
  path: string,
  body?: Json | FormData,
  reason?: string,
): Promise<Answer<T>> {
  const json = body !== undefined && !(body instanceof FormData);
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
      ...(reason === undefined ? {} : { 'x-audit-log-reason': reason }),
      ...(json ? { 'content-type': 'application/json' } : {}),
    },
    ...(body === undefined ? {} : { body: json ? JSON.stringify(body) : body }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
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

/** A real 1×1 PNG and a JPEG's first bytes. */
const REAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200)]);
const dataUri = (type: string, bytes: Buffer): string =>
  `data:${type};base64,${bytes.toString('base64')}`;

/** Discord's sticker form, as discord.js and discord.py send it. */
function stickerForm(fields: Record<string, string>, file?: { data: Buffer; name: string }) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  if (file !== undefined) {
    form.append('file', new Blob([file.data], { type: 'image/png' }), file.name);
  }
  return form;
}

/** A message form: the files first, `payload_json` last (discord.js). */
function messageForm(payload: unknown, files: readonly { data: Buffer; name: string }[]) {
  const form = new FormData();
  files.forEach((file, index) => {
    form.append(`files[${String(index)}]`, new Blob([file.data]), file.name);
  });
  form.append('payload_json', JSON.stringify(payload));
  return form;
}

interface ApiWebhook {
  id: string;
  type: number;
  guild_id: string;
  channel_id: string;
  name: string;
  avatar: string | null;
  token?: string;
  url?: string;
  application_id: string | null;
  user?: { id: string };
}
interface ApiError {
  code: number;
  message: string;
  errors?: Json;
}
interface ApiAttachment {
  id: string;
  filename: string;
  description?: string;
}
interface ApiMessage {
  id: string;
  attachments: ApiAttachment[];
}

const MANAGER_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY |
  DiscordPermission.ATTACH_FILES |
  DiscordPermission.MANAGE_WEBHOOKS |
  DiscordPermission.MANAGE_GUILD_EXPRESSIONS;

const BASIC_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY;

describe('/api/v10, webhooks, stickers and alt text (0.0.28, U6)', () => {
  let ana: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let second: string;
  let managerId: string;
  let manager: string;
  let weakId: string;
  let weak: string;
  /** A webhook of another server of Ana's, where the bots aren't. */
  let foreignWebhook: string;
  let foreignChannel: string;

  async function clearLimits(): Promise<void> {
    const keys = [
      ...(await valkey.keys(`rl:*${managerId}*`)),
      ...(await valkey.keys(`rl:*${weakId}*`)),
      ...(await valkey.keys(`rl:*${server}*`)),
      ...(await valkey.keys(`rl:*${ana.id}*`)),
      ...(await valkey.keys('rl:bot-*')),
      ...(await valkey.keys('rl:webhook-*')),
    ];
    if (keys.length > 0) await valkey.del(...keys);
  }

  async function lastAudit(action: string, targetId: string) {
    const [row] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.guildId, BigInt(server)),
          eq(schema.auditLogs.action, action as 'webhook_create'),
          eq(schema.auditLogs.targetId, BigInt(targetId)),
        ),
      )
      .orderBy(desc(schema.auditLogs.id))
      .limit(1);
    return row;
  }

  /** Listens to the server's channel in Valkey: the events the gateways get. */
  async function listen(): Promise<{ heard: Json[]; stop: () => Promise<void> }> {
    const subscriber = valkey.duplicate();
    const heard: Json[] = [];
    await subscriber.subscribe(`guild:${server}`);
    subscriber.on('message', (_channel: string, raw: string) => {
      heard.push(JSON.parse(raw) as Json);
    });
    return {
      heard,
      stop: async () => {
        await subscriber.quit();
      },
    };
  }

  async function createBot(name: string, permissions: bigint) {
    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name,
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: permissions.toString(),
    });
    expect(installed.status).toBe(201);
    return { id: created.body.application.id, token: created.body.token };
  }

  async function textChannel(guildId: string, name: string): Promise<string> {
    const created = await asAna<{ id: string }>('POST', `/api/v1/guilds/${guildId}/channels`, {
      type: 'text',
      name,
    });
    expect(created.status).toBe(201);
    return created.body.id;
  }

  beforeAll(async () => {
    ana = await createUser();
    asAna = as(ana);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const guild = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Webhook playground' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    second = await textChannel(server, 'second');

    const managerBot = await createBot('Hookmaster', MANAGER_PERMISSIONS);
    [managerId, manager] = [managerBot.id, managerBot.token];
    const weakBot = await createBot('Bystander', BASIC_PERMISSIONS);
    [weakId, weak] = [weakBot.id, weakBot.token];

    const other = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Somewhere else' },
    );
    foreignChannel = other.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const hook = await asAna<Webhook>('POST', `/api/v1/channels/${foreignChannel}/webhooks`, {
      name: 'Elsewhere',
    });
    expect(hook.status).toBe(201);
    foreignWebhook = hook.body.id;
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    await clearLimits();
    await sql.end();
    valkey.disconnect();
  });

  describe('webhooks', () => {
    it('creates one with an avatar and a reason: Discord’s object, the audit row, WEBHOOKS_UPDATE, and it publishes', async () => {
      const events = await listen();
      try {
        const created = await call<ApiWebhook>(
          manager,
          'POST',
          `/channels/${compat(general)}/webhooks`,
          { name: 'Deploys', avatar: dataUri('image/png', REAL_PNG) },
          'set up CI',
        );
        expect(created.status).toBe(200);
        const hook = created.body;
        expect(hook).toMatchObject({
          type: 1,
          guild_id: compat(server),
          channel_id: compat(general),
          name: 'Deploys',
          application_id: null,
          user: { id: compat(managerId) },
        });
        expect(hook.id).toBe(compat(internal(hook.id)));
        expect(hook.avatar).toMatch(/^\d+_png_webhook$/);
        expect(hook.token).toMatch(/^[\w-]{20,}$/);
        expect(hook.url).toBe(`${API}/api/webhooks/${hook.id}/${hook.token ?? ''}`);

        const row = await lastAudit('webhook_create', internal(hook.id));
        expect(row?.actorId?.toString()).toBe(managerId);
        expect(row?.changes?.['reason']?.after).toBe('set up CI');
        expect(row?.changes?.['avatar']?.after).toBe(true);

        await expect
          .poll(() =>
            events.heard.some(
              (event) =>
                event['event'] === 'WEBHOOKS_UPDATE' &&
                (event['data'] as Json)['channelId'] === general,
            ),
          )
          .toBe(true);

        // The URL it gave works as any webhook's.
        const published = await fetch(`${hook.url ?? ''}?wait=true`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: 'deployed' }),
        });
        expect(published.status).toBe(200);
        expect(((await published.json()) as { webhook_id: string }).webhook_id).toBe(hook.id);
      } finally {
        await events.stop();
      }
    });

    it('lists a channel’s and the server’s, reads one, edits it (name, channel, avatar off) and deletes it', async () => {
      const created = await call<ApiWebhook>(manager, 'POST', `/channels/${general}/webhooks`, {
        name: 'Alerts',
        avatar: dataUri('image/png', REAL_PNG),
      });
      expect(created.status).toBe(200);
      const id = created.body.id;

      const inChannel = await call<ApiWebhook[]>(manager, 'GET', `/channels/${general}/webhooks`);
      expect(inChannel.status).toBe(200);
      expect(inChannel.body.map((hook) => hook.id)).toContain(id);
      expect(inChannel.body.every((hook) => typeof hook.token === 'string')).toBe(true);
      const inServer = await call<ApiWebhook[]>(
        manager,
        'GET',
        `/guilds/${compat(server)}/webhooks`,
      );
      expect(inServer.status).toBe(200);
      expect(inServer.body.map((hook) => hook.id)).toContain(id);
      // Ana's other server isn't this one's.
      expect(inServer.body.map((hook) => hook.id)).not.toContain(compat(foreignWebhook));

      const one = await call<ApiWebhook>(manager, 'GET', `/webhooks/${id}`);
      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({ id, name: 'Alerts', token: created.body.token });

      const edited = await call<ApiWebhook>(
        manager,
        'PATCH',
        `/webhooks/${internal(id)}`,
        { name: 'Alerts 2', channel_id: compat(second), avatar: null },
        'tidy up',
      );
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({
        id,
        name: 'Alerts 2',
        channel_id: compat(second),
        avatar: null,
      });
      const updateRow = await lastAudit('webhook_update', internal(id));
      expect(updateRow?.changes).toMatchObject({
        name: { before: 'Alerts', after: 'Alerts 2' },
        channelId: { before: general, after: second },
        avatar: { before: true, after: false },
        reason: { after: 'tidy up' },
      });

      // A new avatar from image data.
      const withAvatar = await call<ApiWebhook>(manager, 'PATCH', `/webhooks/${id}`, {
        avatar: dataUri('image/png', REAL_PNG),
      });
      expect(withAvatar.status).toBe(200);
      expect(withAvatar.body.avatar).toMatch(/^\d+_png_webhook$/);

      // Nothing sent: the webhook as it is.
      const same = await call<ApiWebhook>(manager, 'PATCH', `/webhooks/${id}`, {});
      expect(same.status).toBe(200);
      expect(same.body.name).toBe('Alerts 2');

      const deleted = await call(manager, 'DELETE', `/webhooks/${id}`, undefined, 'not needed');
      expect(deleted.status).toBe(204);
      expect((await lastAudit('webhook_delete', internal(id)))?.changes?.['reason']?.after).toBe(
        'not needed',
      );
      const gone = await call<ApiError>(manager, 'GET', `/webhooks/${id}`);
      expect(gone.status).toBe(404);
      expect(gone.body.code).toBe(10015);
    });

    it('without MANAGE_WEBHOOKS: 50013 everywhere; another server’s webhook is 10015', async () => {
      const created = await call<ApiWebhook>(manager, 'POST', `/channels/${general}/webhooks`, {
        name: 'Guarded',
      });
      const id = created.body.id;
      for (const [method, path, body] of [
        ['POST', `/channels/${general}/webhooks`, { name: 'Nope' }],
        ['GET', `/channels/${general}/webhooks`, undefined],
        ['GET', `/guilds/${server}/webhooks`, undefined],
        ['GET', `/webhooks/${id}`, undefined],
        ['PATCH', `/webhooks/${id}`, { name: 'Taken over' }],
        ['DELETE', `/webhooks/${id}`, undefined],
      ] as const) {
        const refused = await call<ApiError>(weak, method, path, body);
        expect(refused.status, `${method} ${path}`).toBe(403);
        expect(refused.body.code, `${method} ${path}`).toBe(50013);
      }
      expect((await call(manager, 'GET', `/webhooks/${id}`)).status).toBe(200);

      // The bot isn't in Ana's other server: its webhook doesn't exist for it.
      for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
        const hidden = await call<ApiError>(
          manager,
          method,
          `/webhooks/${compat(foreignWebhook)}`,
          method === 'PATCH' ? { name: 'Mine now' } : undefined,
        );
        expect(hidden.status, method).toBe(404);
        expect(hidden.body.code, method).toBe(10015);
      }
      // Nor can it move one there, nor create one in a channel it doesn't see.
      const moved = await call<ApiError>(manager, 'PATCH', `/webhooks/${id}`, {
        channel_id: foreignChannel,
      });
      expect(moved.status).toBe(404);
      expect(moved.body.code).toBe(10003);
      const elsewhere = await call<ApiError>(
        manager,
        'POST',
        `/channels/${foreignChannel}/webhooks`,
        { name: 'Sneaky' },
      );
      expect(elsewhere.status).toBe(404);
      expect(elsewhere.body.code).toBe(10003);
      // The name follows Klang's rules, and the avatar Discord's image data.
      const named = await call<ApiError>(manager, 'POST', `/channels/${general}/webhooks`, {
        name: 'Klang Official',
      });
      expect(named.status).toBe(400);
      expect(named.body.code).toBe(50035);
      const badAvatar = await call<ApiError>(manager, 'POST', `/channels/${general}/webhooks`, {
        name: 'Painter',
        avatar: dataUri('image/png', Buffer.from('not an image at all, just text')),
      });
      expect(badAvatar.status).toBe(400);
      expect(badAvatar.body.code).toBe(50035);
    });

    it('with its own token (discord.js’s webhook.edit() and delete()): name and avatar, then gone', async () => {
      const created = await call<ApiWebhook>(manager, 'POST', `/channels/${general}/webhooks`, {
        name: 'Tokened',
      });
      const { id, token = '' } = created.body;
      const tokenUrl = `${API}/api/webhooks/${id}/${token}`;
      const patch = (url: string, body: Json, reason?: string) =>
        fetch(url, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            ...(reason === undefined ? {} : { 'x-audit-log-reason': reason }),
          },
          body: JSON.stringify(body),
        });

      const renamed = await patch(
        tokenUrl,
        { name: 'Renamed', avatar: dataUri('image/png', REAL_PNG), channel_id: second },
        'by its URL',
      );
      expect(renamed.status).toBe(200);
      const body = (await renamed.json()) as ApiWebhook;
      // `channel_id` needs a bot: ignored with the token, as in Discord.
      expect(body).toMatchObject({ id, name: 'Renamed', channel_id: compat(general), token });
      expect(body.avatar).toMatch(/^\d+_png_webhook$/);
      expect(body).not.toHaveProperty('user');
      const row = await lastAudit('webhook_update', internal(id));
      expect(row?.actorId).toBeNull();
      expect(row?.changes).toMatchObject({
        name: { after: 'Renamed' },
        avatar: { after: true },
        reason: { after: 'by its URL' },
      });

      // Another token, or an interaction's route: nothing changes.
      const wrong = await patch(`${API}/api/v10/webhooks/${id}/${'x'.repeat(token.length)}`, {
        name: 'Hijacked',
      });
      expect(wrong.status).toBe(404);
      const refused = await patch(tokenUrl, { name: 'Klang' });
      expect(refused.status).toBe(400);
      expect((await call<ApiWebhook>(manager, 'GET', `/webhooks/${id}`)).body.name).toBe('Renamed');

      const deleted = await fetch(`${API}/api/v10/webhooks/${id}/${token}`, { method: 'DELETE' });
      expect(deleted.status).toBe(204);
      const deleteRow = await lastAudit('webhook_delete', internal(id));
      expect(deleteRow?.actorId).toBeNull();
      expect((await fetch(tokenUrl, { method: 'DELETE' })).status).toBe(404);
      expect((await call(manager, 'GET', `/webhooks/${id}`)).status).toBe(404);
    });

    it('a wrong token under /api/v10 and /api/v9 is Discord’s 10015; under /api/webhooks, Klang’s 5070', async () => {
      const created = await call<ApiWebhook>(manager, 'POST', `/channels/${general}/webhooks`, {
        name: 'Codes',
      });
      const { id, token = '' } = created.body;
      const wrong = 'x'.repeat(token.length);
      const json = { 'content-type': 'application/json' };
      const attempt = async (base: string, method: string, body?: Json) => {
        const response = await fetch(`${API}${base}/${id}/${wrong}`, {
          method,
          ...(body === undefined ? {} : { headers: json, body: JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as ApiError };
      };

      for (const base of ['/api/v10/webhooks', '/api/v9/webhooks']) {
        // discord.js's `webhook.edit()`, `webhook.delete()` and `webhook.send()`.
        for (const [method, body] of [
          ['PATCH', { name: 'Hijacked' }],
          ['DELETE', undefined],
          ['POST', { content: 'hello' }],
          ['GET', undefined],
        ] as const) {
          const answer = await attempt(base, method, body);
          expect(answer.status, `${method} ${base}`).toBe(404);
          expect(answer.body, `${method} ${base}`).toMatchObject({
            code: 10015,
            message: 'Unknown Webhook',
          });
        }
      }
      // The URL people paste keeps Klang's codes, as docs.klang.gg says.
      const klang = await attempt('/api/webhooks', 'DELETE');
      expect(klang.status).toBe(404);
      expect(klang.body.code).toBe(5070);

      // With the right token, the rest of the errors too: a name Klang doesn't allow is `50035`
      // under /api/v10, and one of Klang's under /api/webhooks.
      const named = await fetch(`${API}/api/v10/webhooks/${id}/${token}`, {
        method: 'PATCH',
        headers: json,
        body: JSON.stringify({ name: 'Klang' }),
      });
      expect(named.status).toBe(400);
      expect(((await named.json()) as ApiError).code).toBe(50035);
      const namedKlang = await fetch(`${API}/api/webhooks/${id}/${token}`, {
        method: 'PATCH',
        headers: json,
        body: JSON.stringify({ name: 'Klang' }),
      });
      expect(namedKlang.status).toBe(400);
      expect(((await namedKlang.json()) as ApiError).code).not.toBe(50035);
    });

    it('the caps: 15 in a channel and 50 in a server (30007), counted with what exists', async () => {
      const crowded = await textChannel(server, 'crowded');
      for (let i = 0; i < 15; i++) {
        const created = await call(manager, 'POST', `/channels/${crowded}/webhooks`, {
          name: `Hook ${String(i)}`,
        });
        expect(created.status, `webhook ${String(i)}`).toBe(200);
        if (i === 9) await clearLimits();
      }
      const sixteenth = await call<ApiError>(manager, 'POST', `/channels/${crowded}/webhooks`, {
        name: 'One too many',
      });
      expect(sixteenth.status).toBe(400);
      expect(sixteenth.body.code).toBe(30007);

      // The server's 50: filled with rows in other channels, as many as are missing.
      const [counted] = await db
        .select({ id: schema.webhooks.id })
        .from(schema.webhooks)
        .where(eq(schema.webhooks.guildId, BigInt(server)))
        .limit(100)
        .then((rows) => [rows.length]);
      const filler: bigint[] = [];
      const missing = 50 - (counted ?? 0);
      for (let i = 0; i < missing; i++) {
        const channel = await textChannel(server, `filler-${String(i)}`);
        const id = generate();
        filler.push(id);
        await db.insert(schema.webhooks).values({
          id,
          guildId: BigInt(server),
          channelId: BigInt(channel),
          name: `Filler ${String(i)}`,
          tokenEncrypted: Buffer.alloc(48),
        });
        if (i % 9 === 8) await clearLimits();
      }
      await clearLimits();
      const fiftyFirst = await call<ApiError>(manager, 'POST', `/channels/${second}/webhooks`, {
        name: 'Over the server',
      });
      expect(fiftyFirst.status).toBe(400);
      expect(fiftyFirst.body.code).toBe(30007);
      await db.delete(schema.webhooks).where(inArray(schema.webhooks.id, filler));
    }, 120_000);
  });

  describe('stickers', () => {
    it('creates one from Discord’s form: the emoji from tags, the reason and GUILD_STICKERS_UPDATE', async () => {
      const events = await listen();
      try {
        const created = await call(
          manager,
          'POST',
          `/guilds/${compat(server)}/stickers`,
          stickerForm(
            { name: 'party', description: 'A party', tags: '🎉' },
            { data: png(160, 160), name: 'party.png' },
          ),
          'for the launch',
        );
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({
          name: 'party',
          description: 'A party',
          tags: '🎉',
          type: 2,
          format_type: 1,
          guild_id: compat(server),
          user: { id: compat(managerId) },
        });
        const id = internal(created.body['id'] as string);
        expect((await lastAudit('sticker_create', id))?.changes?.['reason']?.after).toBe(
          'for the launch',
        );
        await expect
          .poll(() => events.heard.some((event) => event['event'] === 'GUILD_STICKERS_UPDATE'))
          .toBe(true);
        const [row] = await db
          .select()
          .from(schema.guildStickers)
          .where(eq(schema.guildStickers.id, BigInt(id)))
          .limit(1);
        expect(row).toMatchObject({ emoji: '🎉', animated: false, description: 'A party' });
      } finally {
        await events.stop();
      }
    });

    it('a name another sticker of the server has, in any case, is a 50035 on name; renaming to it too', async () => {
      await clearLimits();
      const repeated = await call<ApiError>(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm({ name: 'PARTY', tags: '😀' }, { data: png(64, 64), name: 'again.png' }),
      );
      expect(repeated.status).toBe(400);
      expect(repeated.body.code).toBe(50035);
      expect(repeated.body.errors).toEqual({
        name: {
          _errors: [{ code: 'INVALID', message: ERROR_MESSAGES[ErrorCode.STICKER_NAME_TAKEN] }],
        },
      });

      const other = await call(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm({ name: 'confetti', tags: '🎊' }, { data: png(64, 64), name: 'c.png' }),
      );
      expect(other.status).toBe(201);
      const renamed = await call<ApiError>(
        manager,
        'PATCH',
        `/guilds/${server}/stickers/${other.body['id'] as string}`,
        { name: 'Party' },
      );
      expect(renamed.status).toBe(400);
      expect(renamed.body.code).toBe(50035);
      expect(renamed.body.errors).toHaveProperty('name');
      await db
        .delete(schema.guildStickers)
        .where(eq(schema.guildStickers.id, BigInt(internal(other.body['id'] as string))));
    });

    it('tags that aren’t one emoji (a name) give the fallback; no description is none', async () => {
      const created = await call(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm(
          { name: 'grin', description: '', tags: 'GRINNING_FACE' },
          { data: png(64, 64), name: 'grin.png' },
        ),
      );
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ tags: '🙂', description: null });
    });

    it('the file decides: a JPEG, text or a 400 × 400 image are refused, a file over 512 KB is cut, and without a file', async () => {
      const before = await db
        .select({ id: schema.guildStickers.id })
        .from(schema.guildStickers)
        .where(eq(schema.guildStickers.guildId, BigInt(server)))
        .limit(50);
      const fields = { name: 'nope', description: '', tags: '😀' };
      const jpeg = await call<ApiError>(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm(fields, { data: JPEG, name: 'photo.png' }),
      );
      expect(jpeg.status).toBe(400);
      expect(jpeg.body.code).toBe(50035);
      await clearLimits();
      const text = await call<ApiError>(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm(fields, { data: Buffer.from('{"lottie": true}'), name: 'anim.json' }),
      );
      expect(text.status).toBe(400);
      expect(text.body.code).toBe(50035);
      await clearLimits();
      const wide = await call<ApiError>(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm(fields, { data: png(400, 400), name: 'wide.png' }),
      );
      expect(wide.status).toBe(400);
      await clearLimits();
      const heavy = await call<ApiError>(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm(fields, { data: png(64, 64, 600 * 1024), name: 'heavy.png' }),
      );
      expect(heavy.status).toBe(413);
      expect(heavy.body.code).toBe(40005);
      await clearLimits();
      const missing = await call<ApiError>(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm(fields),
      );
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe(50035);
      const json = await call<ApiError>(manager, 'POST', `/guilds/${server}/stickers`, fields);
      expect(json.status).toBe(400);
      expect(json.body.code).toBe(50035);

      const after = await db
        .select({ id: schema.guildStickers.id })
        .from(schema.guildStickers)
        .where(eq(schema.guildStickers.guildId, BigInt(server)))
        .limit(50);
      expect(after).toHaveLength(before.length);
    });

    it('without MANAGE_GUILD_EXPRESSIONS, 50013; with the tier’s cap reached, 30039', async () => {
      const refused = await call<ApiError>(
        weak,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm({ name: 'mine', tags: '😀' }, { data: png(64, 64), name: 'mine.png' }),
      );
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe(50013);

      // The free cap is 5: fill what's left with rows.
      const existing = await db
        .select({ id: schema.guildStickers.id })
        .from(schema.guildStickers)
        .where(eq(schema.guildStickers.guildId, BigInt(server)))
        .limit(50);
      const filler: bigint[] = [];
      for (let i = existing.length; i < 5; i++) {
        const id = generate();
        filler.push(id);
        await db.insert(schema.guildStickers).values({
          id,
          guildId: BigInt(server),
          name: `filler${String(i)}`,
          emoji: '😀',
          animated: false,
          userId: BigInt(ana.id),
        });
      }
      const full = await call<ApiError>(
        manager,
        'POST',
        `/guilds/${server}/stickers`,
        stickerForm({ name: 'sixth', tags: '😀' }, { data: png(64, 64), name: 'sixth.png' }),
      );
      expect(full.status).toBe(400);
      expect(full.body.code).toBe(30039);
      if (filler.length > 0) {
        await db.delete(schema.guildStickers).where(inArray(schema.guildStickers.id, filler));
      }
    });
  });

  describe('attachment descriptions', () => {
    it('a bot’s files with alt text: stored, in Discord’s attachment and in Klang’s message', async () => {
      const sent = await call<ApiMessage>(
        manager,
        'POST',
        `/channels/${general}/messages`,
        messageForm(
          {
            content: 'Two pictures',
            attachments: [
              { id: 0, description: 'A red square on white' },
              { id: 1, description: '   ' },
            ],
          },
          [
            { data: png(8, 8), name: 'red.png' },
            { data: png(8, 8), name: 'plain.png' },
          ],
        ),
      );
      expect(sent.status).toBe(200);
      const [described, blank] = sent.body.attachments;
      expect(described?.description).toBe('A red square on white');
      expect(blank).not.toHaveProperty('description');

      const rows = await db
        .select({
          filename: schema.attachments.filename,
          description: schema.attachments.description,
        })
        .from(schema.attachments)
        .where(eq(schema.attachments.messageId, BigInt(internal(sent.body.id))))
        .limit(5);
      expect(rows).toEqual(
        expect.arrayContaining([
          { filename: 'red.png', description: 'A red square on white' },
          { filename: 'plain.png', description: null },
        ]),
      );

      // What people read: Klang's attachment with `description`.
      const page = await asAna<Message[]>('GET', `/api/v1/channels/${general}/messages?limit=5`);
      const message = page.body.find((one) => one.id === internal(sent.body.id));
      expect(message?.attachments.map((file) => file.description ?? null)).toEqual([
        'A red square on white',
        null,
      ]);

      // An edit that keeps both (Discord's rule: the list says which stay) and adds a described
      // file: the ones that stay keep their alt text.
      const edited = await call<ApiMessage>(
        manager,
        'PATCH',
        `/channels/${general}/messages/${sent.body.id}`,
        messageForm(
          {
            attachments: [
              { id: described?.id },
              { id: blank?.id },
              { id: 0, description: 'A blue square' },
            ],
          },
          [{ data: png(8, 8), name: 'blue.png' }],
        ),
      );
      expect(edited.status).toBe(200);
      expect(edited.body.attachments.map((file) => [file.filename, file.description])).toEqual([
        ['red.png', 'A red square on white'],
        ['plain.png', undefined],
        ['blue.png', 'A blue square'],
      ]);
    });

    it('a webhook’s described file, and a description over 1024 characters is 50035', async () => {
      const created = await asAna<Webhook>('POST', `/api/v1/channels/${general}/webhooks`, {
        name: 'Screens',
      });
      const response = await fetch(`${created.body.url}?wait=true`, {
        method: 'POST',
        body: messageForm({ attachments: [{ id: 0, description: 'The build page' }] }, [
          { data: png(8, 8), name: 'shot.png' },
        ]),
      });
      expect(response.status).toBe(200);
      const message = (await response.json()) as ApiMessage;
      expect(message.attachments[0]?.description).toBe('The build page');

      const long = await call<ApiError>(
        manager,
        'POST',
        `/channels/${general}/messages`,
        messageForm({ attachments: [{ id: 0, description: 'x'.repeat(1025) }] }, [
          { data: png(8, 8), name: 'long.png' },
        ]),
      );
      expect(long.status).toBe(400);
      expect(long.body.code).toBe(50035);
    });
  });
});
