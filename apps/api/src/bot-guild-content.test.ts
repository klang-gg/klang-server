import { and, desc, eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  fromAnyId,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
} from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Block 6 of the bots' API (Klang 0.0.27, U12), against the real API of the `.env`: pins, a
 * server's emojis and stickers, polls and AutoMod through `/api/v10`. Every route through the same
 * services as a person's: the permission (`50013`), the limits, the audit log with
 * `X-Audit-Log-Reason`, both ids in and the compatible ones out, and Discord's errors.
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
      username: `c${suffix}`,
      displayName: 'Content tester',
      email: `c${suffix}@example.com`,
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

/** A request as a bot library sends it, with an optional `X-Audit-Log-Reason`. */
async function call<T = Json>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  reason?: string,
): Promise<Answer<T>> {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
      ...(reason === undefined ? {} : { 'x-audit-log-reason': reason }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

const KEEPER_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY |
  DiscordPermission.PIN_MESSAGES |
  DiscordPermission.MANAGE_GUILD_EXPRESSIONS |
  DiscordPermission.MANAGE_GUILD;

const BASIC_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY;

/** A real 1×1 PNG and a 1×1 GIF (a GIF counts as animated). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const dataUri = (type: string, bytes: Buffer): string =>
  `data:${type};base64,${bytes.toString('base64')}`;

interface ApiEmoji {
  id: string;
  name: string;
  animated: boolean;
  roles: string[];
  require_colons: boolean;
  available: boolean;
  user?: { id: string };
}

interface ApiSticker {
  id: string;
  name: string;
  description: string | null;
  tags: string;
  type: number;
  format_type: number;
  guild_id: string;
  user?: { id: string };
}

interface ApiMessage {
  id: string;
  type: number;
  content: string;
  pinned: boolean;
  channel_id: string;
}

describe('/api/v10, block 6', () => {
  let ana: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let keeperId: string;
  let keeper: string;
  let weakId: string;
  let weak: string;

  async function clearLimits(): Promise<void> {
    const keys = [
      ...(await valkey.keys(`rl:*${keeperId}*`)),
      ...(await valkey.keys(`rl:*${weakId}*`)),
      ...(await valkey.keys(`rl:*${server}*`)),
      ...(await valkey.keys(`rl:*${ana.id}*`)),
      ...(await valkey.keys('rl:bot-*')),
    ];
    if (keys.length > 0) await valkey.del(...keys);
  }

  async function lastAudit(action: string, targetId?: string) {
    const [row] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.guildId, BigInt(server)),
          eq(schema.auditLogs.action, action as 'emoji_create'),
          targetId === undefined ? undefined : eq(schema.auditLogs.targetId, BigInt(targetId)),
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

  /** A message of Ana's in a channel. */
  async function anaSays(content: string, channel = general): Promise<string> {
    const sent = await asAna<{ id: string }>('POST', `/api/v1/channels/${channel}/messages`, {
      content,
    });
    expect(sent.status).toBe(201);
    return sent.body.id;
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
      { name: 'Block six playground' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';

    const keeperBot = await createBot('Keeper', KEEPER_PERMISSIONS);
    [keeperId, keeper] = [keeperBot.id, keeperBot.token];
    const weakBot = await createBot('Onlooker', BASIC_PERMISSIONS);
    [weakId, weak] = [weakBot.id, weakBot.token];
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    await clearLimits();
    await sql.end();
    valkey.disconnect();
  });

  describe('pins', () => {
    it('pins with the new route: 204, the notice, and the paginated list in Discord’s shape', async () => {
      const id = await anaSays('Pin me, bot');
      const pinned = await call(
        keeper,
        'PUT',
        `/channels/${compat(general)}/messages/pins/${compat(id)}`,
      );
      expect(pinned.status).toBe(204);

      const page = await call<{
        items: { pinned_at: string; message: ApiMessage }[];
        has_more: boolean;
      }>(keeper, 'GET', `/channels/${compat(general)}/messages/pins`);
      expect(page.status).toBe(200);
      expect(page.body.has_more).toBe(false);
      const [first] = page.body.items;
      // Without MESSAGE_CONTENT the text comes empty, as in any read.
      expect(first?.message).toMatchObject({ id: compat(id), pinned: true });
      expect(Number.isNaN(Date.parse(first?.pinned_at ?? ''))).toBe(false);

      // The notice, a type 6 message by the bot pointing at the pinned one.
      const messages = await call<(ApiMessage & { message_reference?: { message_id: string } })[]>(
        keeper,
        'GET',
        `/channels/${general}/messages?limit=5`,
      );
      const notice = messages.body.find((message) => message.type === 6);
      expect(notice?.message_reference?.message_id).toBe(compat(id));

      // Again: 204 and no second notice.
      expect((await call(keeper, 'PUT', `/channels/${general}/messages/pins/${id}`)).status).toBe(
        204,
      );
      const after = await call<ApiMessage[]>(
        keeper,
        'GET',
        `/channels/${general}/messages?limit=10`,
      );
      expect(after.body.filter((message) => message.type === 6)).toHaveLength(1);

      const row = await db
        .select({ pinnedAt: schema.messages.pinnedAt })
        .from(schema.messages)
        .where(eq(schema.messages.id, BigInt(id)))
        .limit(1);
      expect(row[0]?.pinnedAt).not.toBeNull();
    });

    it('pages with before and limit, and the old routes list, pin and unpin too', async () => {
      const ids = [await anaSays('one'), await anaSays('two'), await anaSays('three')];
      for (const id of ids) {
        expect((await call(keeper, 'PUT', `/channels/${general}/pins/${compat(id)}`)).status).toBe(
          204,
        );
      }
      const firstPage = await call<{
        items: { pinned_at: string; message: ApiMessage }[];
        has_more: boolean;
      }>(keeper, 'GET', `/channels/${general}/messages/pins?limit=2`);
      expect(firstPage.body.items.map((item) => item.message.id)).toEqual([
        compat(ids[2] ?? ''),
        compat(ids[1] ?? ''),
      ]);
      expect(firstPage.body.has_more).toBe(true);
      const before = firstPage.body.items[1]?.pinned_at ?? '';
      const secondPage = await call<{ items: { message: ApiMessage }[]; has_more: boolean }>(
        keeper,
        'GET',
        `/channels/${general}/messages/pins?limit=2&before=${encodeURIComponent(before)}`,
      );
      expect(secondPage.body.items[0]?.message.id).toBe(compat(ids[0] ?? ''));

      const old = await call<ApiMessage[]>(keeper, 'GET', `/channels/${general}/pins`);
      expect(old.status).toBe(200);
      expect(old.body.slice(0, 3).map((message) => message.id)).toEqual(
        [...ids].reverse().map(compat),
      );

      expect(
        (await call(keeper, 'DELETE', `/channels/${general}/pins/${ids[0] ?? ''}`)).status,
      ).toBe(204);
      expect(
        (await call(keeper, 'DELETE', `/channels/${general}/messages/pins/${ids[1] ?? ''}`)).status,
      ).toBe(204);
      // Unpinning what isn't pinned: 204 as well.
      expect(
        (await call(keeper, 'DELETE', `/channels/${general}/messages/pins/${ids[1] ?? ''}`)).status,
      ).toBe(204);
      const left = await call<ApiMessage[]>(keeper, 'GET', `/channels/${general}/pins`);
      expect(left.body.map((message) => message.id)).not.toContain(compat(ids[0] ?? ''));
      expect(left.body.map((message) => message.id)).not.toContain(compat(ids[1] ?? ''));
    });

    it('without PIN_MESSAGES is 50013; a system message is 50021; one that isn’t there, 10008', async () => {
      const id = await anaSays('Not yours to pin');
      const refused = await call(weak, 'PUT', `/channels/${general}/messages/pins/${id}`);
      expect(refused.status).toBe(403);
      expect(refused.body['code']).toBe(50013);
      expect(
        (await call(weak, 'DELETE', `/channels/${general}/messages/pins/${id}`)).body['code'],
      ).toBe(50013);
      // Reading the list only takes seeing the channel.
      expect((await call(weak, 'GET', `/channels/${general}/messages/pins`)).status).toBe(200);

      const notices = await call<ApiMessage[]>(
        keeper,
        'GET',
        `/channels/${general}/messages?limit=50`,
      );
      const notice = notices.body.find((message) => message.type === 6);
      expect(notice).toBeDefined();
      const system = await call(
        keeper,
        'PUT',
        `/channels/${general}/messages/pins/${notice?.id ?? ''}`,
      );
      expect(system.status).toBe(400);
      expect(system.body['code']).toBe(50021);

      const missing = await call(keeper, 'PUT', `/channels/${general}/messages/pins/${server}`);
      expect(missing.status).toBe(404);
      expect(missing.body['code']).toBe(10008);
      expect(internal(compat(id))).toBe(id);
    });
  });

  describe('emojis', () => {
    it('creates one from a data URI: 201 in Discord’s shape, in storage, audited with the reason and announced', async () => {
      const listening = await listen();
      let created: Answer<ApiEmoji>;
      try {
        created = await call<ApiEmoji>(
          keeper,
          'POST',
          `/guilds/${compat(server)}/emojis`,
          { name: 'bot_party', image: dataUri('image/png', PNG), roles: [] },
          encodeURIComponent('New emoji · ñ'),
        );
        expect(created.status).toBe(201);
        await expect
          .poll(() => listening.heard.some((event) => event['event'] === 'GUILD_EMOJIS_UPDATE'))
          .toBe(true);
      } finally {
        await listening.stop();
      }
      expect(created.body).toMatchObject({
        name: 'bot_party',
        animated: false,
        roles: [],
        require_colons: true,
        available: true,
        user: { id: compat(keeperId) },
      });
      const id = internal(created.body.id);
      expect(compat(id)).toBe(created.body.id);
      const audit = await lastAudit('emoji_create', id);
      expect(audit?.actorId?.toString()).toBe(keeperId);
      expect(audit?.changes).toEqual({
        name: { before: null, after: 'bot_party' },
        reason: { before: null, after: 'New emoji · ñ' },
      });
      // The image is where the CDN looks for it.
      const stored = await fetch(`${process.env['R2_PUBLIC_BASE_URL'] ?? ''}/emojis/${id}`);
      expect(stored.status).toBe(200);
      expect(stored.headers.get('content-type')).toBe('image/png');

      // A GIF moves: the file says so.
      const gif = await call<ApiEmoji>(keeper, 'POST', `/guilds/${server}/emojis`, {
        name: 'bot_dance',
        image: dataUri('image/gif', GIF),
      });
      expect(gif.status).toBe(201);
      expect(gif.body.animated).toBe(true);
    });

    it('lists and reads them; the uploader only for whoever manages them', async () => {
      const managed = await call<ApiEmoji[]>(keeper, 'GET', `/guilds/${server}/emojis`);
      expect(managed.status).toBe(200);
      const party = managed.body.find((emoji) => emoji.name === 'bot_party');
      expect(party?.user?.id).toBe(compat(keeperId));
      const plain = await call<ApiEmoji[]>(weak, 'GET', `/guilds/${server}/emojis`);
      expect(plain.status).toBe(200);
      expect(plain.body.find((emoji) => emoji.name === 'bot_party')?.user).toBeUndefined();

      const one = await call<ApiEmoji>(weak, 'GET', `/guilds/${server}/emojis/${party?.id ?? ''}`);
      expect(one.body).toMatchObject({ id: party?.id, name: 'bot_party' });
      const missing = await call(weak, 'GET', `/guilds/${server}/emojis/${general}`);
      expect(missing.status).toBe(404);
      expect(missing.body['code']).toBe(10014);
    });

    it('renames and deletes, with the reason; without the permission, 50013', async () => {
      const list = await call<ApiEmoji[]>(keeper, 'GET', `/guilds/${server}/emojis`);
      const id = list.body.find((emoji) => emoji.name === 'bot_dance')?.id ?? '';

      const refusedRename = await call(weak, 'PATCH', `/guilds/${server}/emojis/${id}`, {
        name: 'nope',
      });
      expect(refusedRename.body['code']).toBe(50013);
      const refusedDelete = await call(weak, 'DELETE', `/guilds/${server}/emojis/${id}`);
      expect(refusedDelete.body['code']).toBe(50013);
      const refusedCreate = await call(weak, 'POST', `/guilds/${server}/emojis`, {
        name: 'nope',
        image: dataUri('image/png', PNG),
      });
      expect(refusedCreate.body['code']).toBe(50013);

      const renamed = await call<ApiEmoji>(
        keeper,
        'PATCH',
        `/guilds/${server}/emojis/${id}`,
        { name: 'bot_groove' },
        'Better name',
      );
      expect(renamed.status).toBe(200);
      expect(renamed.body).toMatchObject({ id, name: 'bot_groove' });
      expect((await lastAudit('emoji_update', internal(id)))?.changes).toEqual({
        name: { before: 'bot_dance', after: 'bot_groove' },
        reason: { before: null, after: 'Better name' },
      });
      // Nothing to change: the emoji as it is.
      const same = await call<ApiEmoji>(keeper, 'PATCH', `/guilds/${server}/emojis/${id}`, {});
      expect(same.body.name).toBe('bot_groove');

      const deleted = await call(
        keeper,
        'DELETE',
        `/guilds/${server}/emojis/${id}`,
        undefined,
        'Old',
      );
      expect(deleted.status).toBe(204);
      expect((await lastAudit('emoji_delete', internal(id)))?.changes).toEqual({
        name: { before: 'bot_groove', after: null },
        reason: { before: null, after: 'Old' },
      });
      const again = await call(keeper, 'DELETE', `/guilds/${server}/emojis/${id}`);
      expect(again.body['code']).toBe(10014);
    });

    it('what doesn’t fit: roles, a bad name or image, a repeated name, and the tier’s cap', async () => {
      const post = (body: Json) =>
        call<Json & { errors?: Json }>(keeper, 'POST', `/guilds/${server}/emojis`, body);
      const roles = await post({
        name: 'roled',
        image: dataUri('image/png', PNG),
        roles: [server],
      });
      expect(roles.status).toBe(400);
      expect(roles.body['code']).toBe(50035);
      expect(roles.body.errors).toHaveProperty('roles');
      expect((await post({ name: 'a', image: dataUri('image/png', PNG) })).body['code']).toBe(
        50035,
      );
      const url = await post({ name: 'notimage', image: 'https://example.com/a.png' });
      expect(url.body['code']).toBe(50035);
      // It says PNG, and isn't one: the bytes decide.
      const fake = await post({
        name: 'fake',
        image: dataUri('image/png', Buffer.from('not an image at all')),
      });
      expect(fake.status).toBe(400);
      expect(fake.body['code']).toBe(50035);
      expect(fake.body.errors).toHaveProperty('image');
      const huge = await post({
        name: 'huge',
        image: dataUri('image/png', Buffer.concat([PNG, Buffer.alloc(300 * 1024)])),
      });
      expect(huge.body['code']).toBe(50035);
      const taken = await post({ name: 'BOT_PARTY', image: dataUri('image/png', PNG) });
      expect(taken.status).toBe(400);
      expect(taken.body['code']).toBe(50035);
      expect(taken.body.errors).toHaveProperty('name');

      // Full: 25 on a server without a tier.
      const existing = await db
        .select({ id: schema.guildEmojis.id })
        .from(schema.guildEmojis)
        .where(eq(schema.guildEmojis.guildId, BigInt(server)))
        .limit(100);
      await db.insert(schema.guildEmojis).values(
        Array.from({ length: 25 - existing.length }, (_, index) => ({
          id: BigInt(server) + 10_000n + BigInt(index),
          guildId: BigInt(server),
          name: `filler_${String(index)}`,
          animated: false,
          userId: BigInt(ana.id),
        })),
      );
      const full = await post({ name: 'one_more', image: dataUri('image/png', PNG) });
      expect(full.body['code']).toBe(30008);
      await db
        .delete(schema.guildEmojis)
        .where(
          and(
            eq(schema.guildEmojis.guildId, BigInt(server)),
            eq(schema.guildEmojis.userId, BigInt(ana.id)),
          ),
        );
    });
  });

  describe('stickers', () => {
    let wave: string;

    beforeAll(async () => {
      const requested = await asAna<{ uploadUrl: string; key: string }>(
        'POST',
        `/api/v1/guilds/${server}/stickers/upload`,
        { format: 'png', size: PNG.length },
      );
      const put = await fetch(requested.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(PNG),
      });
      expect(put.ok).toBe(true);
      const created = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/stickers`, {
        name: 'Wave',
        emoji: '👋',
        description: 'A hand',
        key: requested.body.key,
      });
      expect(created.status).toBe(201);
      wave = created.body.id;
    });

    it('lists and reads them in Discord’s shape: tags is the emoji, the uploader only to whoever manages', async () => {
      const list = await call<ApiSticker[]>(keeper, 'GET', `/guilds/${compat(server)}/stickers`);
      expect(list.status).toBe(200);
      expect(list.body).toContainEqual(
        expect.objectContaining({
          id: compat(wave),
          name: 'Wave',
          description: 'A hand',
          tags: '👋',
          type: 2,
          format_type: 1,
          guild_id: compat(server),
          user: expect.objectContaining({ id: compat(ana.id) }) as unknown,
        }),
      );
      const one = await call<ApiSticker>(weak, 'GET', `/guilds/${server}/stickers/${compat(wave)}`);
      expect(one.body).toMatchObject({ id: compat(wave), name: 'Wave' });
      expect(one.body.user).toBeUndefined();
      const missing = await call(weak, 'GET', `/guilds/${server}/stickers/${general}`);
      expect(missing.status).toBe(404);
      expect(missing.body['code']).toBe(10060);
    });

    it('edits the name, description and tags with the reason; tags that aren’t one emoji leave it', async () => {
      const refused = await call(weak, 'PATCH', `/guilds/${server}/stickers/${wave}`, {
        name: 'Nope',
      });
      expect(refused.body['code']).toBe(50013);
      const words = await call(keeper, 'PATCH', `/guilds/${server}/stickers/${wave}`, {
        tags: 'WAVING_HAND_SIGN',
      });
      // discord.py sends the emoji's Unicode name: accepted, and the emoji stays.
      expect(words.status).toBe(200);
      expect((words.body as unknown as ApiSticker).tags).toBe('👋');

      const listening = await listen();
      let edited: Answer<ApiSticker>;
      try {
        edited = await call<ApiSticker>(
          keeper,
          'PATCH',
          `/guilds/${server}/stickers/${wave}`,
          { name: 'Hello', description: '', tags: '🙋' },
          'Friendlier',
        );
        expect(edited.status).toBe(200);
        await expect
          .poll(() => listening.heard.some((event) => event['event'] === 'GUILD_STICKERS_UPDATE'))
          .toBe(true);
      } finally {
        await listening.stop();
      }
      expect(edited.body).toMatchObject({ name: 'Hello', description: null, tags: '🙋' });
      expect((await lastAudit('sticker_update', wave))?.changes).toEqual({
        name: { before: 'Wave', after: 'Hello' },
        emoji: { before: '👋', after: '🙋' },
        description: { before: 'A hand', after: null },
        reason: { before: null, after: 'Friendlier' },
      });
    });

    it('deletes, with the reason; creating one takes Discord’s form, not JSON (0.0.28)', async () => {
      const refused = await call(weak, 'DELETE', `/guilds/${server}/stickers/${wave}`);
      expect(refused.body['code']).toBe(50013);
      const deleted = await call(
        keeper,
        'DELETE',
        `/guilds/${server}/stickers/${wave}`,
        undefined,
        'Bye',
      );
      expect(deleted.status).toBe(204);
      expect((await lastAudit('sticker_delete', wave))?.changes).toEqual({
        name: { before: 'Hello', after: null },
        reason: { before: null, after: 'Bye' },
      });
      const gone = await call(keeper, 'GET', `/guilds/${server}/stickers/${wave}`);
      expect(gone.body['code']).toBe(10060);
      // Creating one is a form since 0.0.28 (bot-webhooks.test.ts): a JSON body is 50035.
      const create = await call(keeper, 'POST', `/guilds/${server}/stickers`, { name: 'x' });
      expect(create.status).toBe(400);
      expect(create.body['code']).toBe(50035);
    });
  });

  describe('polls', () => {
    interface ApiPollMessage extends ApiMessage {
      poll?: {
        question: { text: string };
        answers: { answer_id: number; poll_media: { text: string; emoji?: { name: string } } }[];
        expiry: string;
        allow_multiselect: boolean;
        layout_type: number;
        results?: { is_finalized: boolean; answer_counts: { id: number; count: number }[] };
      };
    }
    const lunch = {
      question: { text: 'Lunch?' },
      answers: [
        { poll_media: { text: 'Pizza', emoji: { name: '🍕' } } },
        { poll_media: { text: 'Soup' } },
      ],
      duration: 1,
      allow_multiselect: false,
      layout_type: 1,
    };
    let pollId: string;

    it('sends one with poll: Klang’s poll in Discord’s shape', async () => {
      const sent = await call<ApiPollMessage>(
        keeper,
        'POST',
        `/channels/${compat(general)}/messages`,
        {
          poll: lunch,
        },
      );
      expect(sent.status).toBe(200);
      expect(sent.body.poll).toMatchObject({
        question: { text: 'Lunch?' },
        answers: [
          { answer_id: 1, poll_media: { text: 'Pizza', emoji: { name: '🍕' } } },
          { answer_id: 2, poll_media: { text: 'Soup' } },
        ],
        allow_multiselect: false,
        layout_type: 1,
        results: { is_finalized: false, answer_counts: [] },
      });
      const hours = (Date.parse(sent.body.poll?.expiry ?? '') - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(0.9);
      expect(hours).toBeLessThanOrEqual(1);
      pollId = internal(sent.body.id);
      const row = await db
        .select({ question: schema.polls.question })
        .from(schema.polls)
        .where(eq(schema.polls.messageId, BigInt(pollId)))
        .limit(1);
      expect(row[0]?.question).toBe('Lunch?');
    });

    it('what Klang doesn’t take is a 50035 on Discord’s path: other durations, one answer, text with it', async () => {
      const post = (body: Json) =>
        call<Json & { errors?: Json }>(keeper, 'POST', `/channels/${general}/messages`, body);
      const twoDays = await post({ poll: { ...lunch, duration: 48 } });
      expect(twoDays.status).toBe(400);
      expect(twoDays.body['code']).toBe(50035);
      expect(twoDays.body.errors).toHaveProperty('poll.duration');
      const single = await post({
        poll: { ...lunch, answers: [{ poll_media: { text: 'Only' } }] },
      });
      expect(single.body.errors).toHaveProperty('poll.answers');
      const withText = await post({ content: 'Vote!', poll: lunch });
      expect(withText.status).toBe(400);
      expect(withText.body['code']).toBe(50035);
    });

    it('a person’s vote carries what it added and took away, and the bot reads who voted', async () => {
      const listening = await listen();
      try {
        expect(
          (
            await asAna('PUT', `/api/v1/channels/${general}/polls/${pollId}/answers/@me`, {
              answerIds: [1],
            })
          ).status,
        ).toBe(204);
        expect(
          (
            await asAna('PUT', `/api/v1/channels/${general}/polls/${pollId}/answers/@me`, {
              answerIds: [2],
            })
          ).status,
        ).toBe(204);
        await expect
          .poll(
            () =>
              listening.heard.filter((event) => event['event'] === 'MESSAGE_POLL_VOTE_UPDATE')
                .length,
          )
          .toBe(2);
      } finally {
        await listening.stop();
      }
      const votes = listening.heard
        .filter((event) => event['event'] === 'MESSAGE_POLL_VOTE_UPDATE')
        .map((event) => event['data']);
      expect(votes).toEqual([
        expect.objectContaining({ answerIds: [1], added: [1], removed: [] }),
        expect.objectContaining({ answerIds: [2], added: [2], removed: [1] }),
      ]);

      const voters = await call<{ users: { id: string }[] }>(
        weak,
        'GET',
        `/channels/${general}/polls/${compat(pollId)}/answers/2`,
      );
      expect(voters.status).toBe(200);
      expect(voters.body.users.map((user) => user.id)).toEqual([compat(ana.id)]);
      const none = await call<{ users: unknown[] }>(
        weak,
        'GET',
        `/channels/${general}/polls/${pollId}/answers/1?limit=10`,
      );
      expect(none.body.users).toEqual([]);
      const after = await call<{ users: unknown[] }>(
        weak,
        'GET',
        `/channels/${general}/polls/${pollId}/answers/2?after=${compat(ana.id)}`,
      );
      expect(after.body.users).toEqual([]);
      const notPoll = await call(
        weak,
        'GET',
        `/channels/${general}/polls/${await anaSays('No poll here')}/answers/1`,
      );
      expect(notPoll.status).toBe(404);
      expect(notPoll.body['code']).toBe(10008);
    });

    it('expire: only its author; the message comes back finalized, with its result notice', async () => {
      const others = await call(weak, 'POST', `/channels/${general}/polls/${pollId}/expire`);
      expect(others.status).toBe(403);
      expect(others.body['code']).toBe(50013);

      const ended = await call<ApiPollMessage>(
        keeper,
        'POST',
        `/channels/${general}/polls/${compat(pollId)}/expire`,
      );
      expect(ended.status).toBe(200);
      expect(ended.body.id).toBe(compat(pollId));
      expect(ended.body.poll?.results).toEqual({
        is_finalized: true,
        answer_counts: [{ id: 2, count: 1, me_voted: false }],
      });
      // Again: the same message, without a second notice.
      expect(
        (await call(keeper, 'POST', `/channels/${general}/polls/${pollId}/expire`)).status,
      ).toBe(200);
      const recent = await call<ApiPollMessage[]>(
        keeper,
        'GET',
        `/channels/${general}/messages?limit=10`,
      );
      expect(recent.body.filter((message) => message.type === 46)).toHaveLength(1);
      // A vote now: Discord's "poll expired".
      const late = await asAna('PUT', `/api/v1/channels/${general}/polls/${pollId}/answers/@me`, {
        answerIds: [1],
      });
      expect(late.status).toBe(400);
    });
  });

  describe('AutoMod', () => {
    interface ApiRule {
      id: string;
      guild_id: string;
      name: string;
      creator_id: string;
      event_type: number;
      trigger_type: number;
      trigger_metadata: Json;
      actions: { type: number; metadata?: Json }[];
      enabled: boolean;
      exempt_roles: string[];
      exempt_channels: string[];
    }
    let ruleId: string;

    /** Listens to a bot's own channel: where the API sends it AutoMod's events. */
    async function listenTo(userId: string) {
      const subscriber = valkey.duplicate();
      const heard: Json[] = [];
      await subscriber.subscribe(`user:${userId}`);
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

    it('creates a keyword rule: Discord’s shape, the reason in the audit log, and only managing bots hear it', async () => {
      const keeperHears = await listenTo(keeperId);
      const weakHears = await listenTo(weakId);
      let created: Answer<ApiRule>;
      try {
        created = await call<ApiRule>(
          keeper,
          'POST',
          `/guilds/${compat(server)}/auto-moderation/rules`,
          {
            name: 'No spam words',
            event_type: 1,
            trigger_type: 1,
            trigger_metadata: { keyword_filter: ['*forbidden*'], allow_list: ['unforbidden'] },
            actions: [{ type: 1 }, { type: 2, metadata: { channel_id: compat(general) } }],
            enabled: true,
            exempt_roles: [],
            exempt_channels: [],
          },
          'House rules',
        );
        expect(created.status).toBe(200);
        await expect
          .poll(() => keeperHears.heard.some((event) => event['event'] === 'AUTOMOD_RULE_CREATE'))
          .toBe(true);
      } finally {
        await keeperHears.stop();
        await weakHears.stop();
      }
      expect(weakHears.heard.some((event) => event['event'] === 'AUTOMOD_RULE_CREATE')).toBe(false);
      expect(created.body).toMatchObject({
        guild_id: compat(server),
        name: 'No spam words',
        creator_id: compat(keeperId),
        event_type: 1,
        trigger_type: 1,
        trigger_metadata: {
          keyword_filter: ['*forbidden*'],
          regex_patterns: [],
          allow_list: ['unforbidden'],
        },
        actions: [
          { type: 1, metadata: {} },
          { type: 2, metadata: { channel_id: compat(general) } },
        ],
        enabled: true,
      });
      ruleId = internal(created.body.id);
      const audit = await lastAudit('automod_rule_create', ruleId);
      expect(audit?.actorId?.toString()).toBe(keeperId);
      expect(audit?.changes).toMatchObject({ reason: { before: null, after: 'House rules' } });
    });

    it('lists and reads them; Klang’s own types don’t show, and without MANAGE_GUILD it’s 50013', async () => {
      const links = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/automod/rules`, {
        name: 'Links',
        type: 'links',
        config: { allowedDomains: [] },
        actions: [{ type: 'block' }],
      });
      expect(links.status).toBe(201);

      const list = await call<ApiRule[]>(keeper, 'GET', `/guilds/${server}/auto-moderation/rules`);
      expect(list.status).toBe(200);
      expect(list.body.map((rule) => rule.id)).toEqual([compat(ruleId)]);
      const one = await call<ApiRule>(
        keeper,
        'GET',
        `/guilds/${server}/auto-moderation/rules/${compat(ruleId)}`,
      );
      expect(one.body.name).toBe('No spam words');
      const hidden = await call(
        keeper,
        'GET',
        `/guilds/${server}/auto-moderation/rules/${links.body.id}`,
      );
      expect(hidden.status).toBe(404);
      const refused = await call(weak, 'GET', `/guilds/${server}/auto-moderation/rules`);
      expect(refused.status).toBe(403);
      expect(refused.body['code']).toBe(50013);
      expect(
        (await asAna('DELETE', `/api/v1/guilds/${server}/automod/rules/${links.body.id}`)).status,
      ).toBe(204);
    });

    it('what doesn’t fit is a 50035 that says where', async () => {
      const post = (body: Json) =>
        call<Json & { errors?: Json }>(keeper, 'POST', `/guilds/${server}/auto-moderation/rules`, {
          name: 'Nope',
          event_type: 1,
          trigger_type: 1,
          trigger_metadata: { keyword_filter: ['x'] },
          actions: [{ type: 1 }],
          ...body,
        });
      const spam = await post({ trigger_type: 3 });
      expect(spam.status).toBe(400);
      expect(spam.body['code']).toBe(50035);
      expect(spam.body.errors).toHaveProperty('trigger_type');
      const regex = await post({
        trigger_metadata: { keyword_filter: ['x'], regex_patterns: ['^x+$'] },
      });
      expect(regex.body.errors).toHaveProperty('trigger_metadata.regex_patterns');
      const interactions = await post({ actions: [{ type: 4 }] });
      expect(interactions.body.errors).toHaveProperty('actions.0.type');
      const custom = await post({ actions: [{ type: 1, metadata: { custom_message: 'Stop' } }] });
      expect(custom.body.errors).toHaveProperty('actions.0.metadata.custom_message');
      const otherServer = await post({
        actions: [{ type: 2, metadata: { channel_id: compat(server) } }],
      });
      expect(otherServer.status).toBe(400);
    });

    it('a member’s message that trips it: blocked, and the bots that manage the server hear what ran', async () => {
      const invite = await asAna<{ code: string }>(
        'POST',
        `/api/v1/channels/${general}/invites`,
        {},
      );
      const luis = await createUser();
      expect((await as(luis)('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);

      const heard = await listenTo(keeperId);
      try {
        const blocked = await as(luis)('POST', `/api/v1/channels/${general}/messages`, {
          content: 'this is forbidden here',
        });
        expect(blocked.status).toBe(403);
        await expect
          .poll(
            () =>
              heard.heard.filter((event) => event['event'] === 'AUTOMOD_ACTION_EXECUTION').length,
          )
          .toBe(2);
      } finally {
        await heard.stop();
      }
      const executions = heard.heard
        .filter((event) => event['event'] === 'AUTOMOD_ACTION_EXECUTION')
        .map((event) => event['data']);
      expect(executions).toEqual([
        expect.objectContaining({
          guildId: server,
          channelId: general,
          userId: luis.id,
          ruleId,
          ruleType: 'keyword',
          action: { type: 'block' },
          content: 'this is forbidden here',
          match: '*forbidden*',
        }),
        expect.objectContaining({ action: { type: 'alert', channelId: general } }),
      ]);
    });

    it('changes and deletes, with the reason; the trigger doesn’t change', async () => {
      const changed = await call<ApiRule>(
        keeper,
        'PATCH',
        `/guilds/${server}/auto-moderation/rules/${ruleId}`,
        { name: 'Calmer', enabled: false },
        'Too strict',
      );
      expect(changed.status).toBe(200);
      expect(changed.body).toMatchObject({
        name: 'Calmer',
        enabled: false,
        trigger_metadata: { keyword_filter: ['*forbidden*'] },
      });
      expect((await lastAudit('automod_rule_update', ruleId))?.changes).toMatchObject({
        reason: { before: null, after: 'Too strict' },
      });
      const trigger = await call(
        keeper,
        'PATCH',
        `/guilds/${server}/auto-moderation/rules/${ruleId}`,
        { trigger_type: 5 },
      );
      expect(trigger.body['code']).toBe(50035);

      const heard = await listenTo(keeperId);
      try {
        const deleted = await call(
          keeper,
          'DELETE',
          `/guilds/${server}/auto-moderation/rules/${ruleId}`,
          undefined,
          'Not needed',
        );
        expect(deleted.status).toBe(204);
        await expect
          .poll(() => heard.heard.some((event) => event['event'] === 'AUTOMOD_RULE_DELETE'))
          .toBe(true);
      } finally {
        await heard.stop();
      }
      expect((await lastAudit('automod_rule_delete', ruleId))?.changes).toMatchObject({
        reason: { before: null, after: 'Not needed' },
      });
      const gone = await call(keeper, 'GET', `/guilds/${server}/auto-moderation/rules/${ruleId}`);
      expect(gone.status).toBe(404);
    });
  });
});
