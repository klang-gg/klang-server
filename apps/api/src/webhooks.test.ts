import { and, eq, followedThreadsOf, inArray, schema } from '@klang/db';
import {
  ErrorCode,
  MAX_WEBHOOKS_PER_CHANNEL,
  MAX_WEBHOOKS_PER_GUILD,
  Permission,
  fromAnyId,
  fromTimestamp,
  generate,
  toCompatId,
  type Message,
  type Thread,
  type Webhook,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { proxiedImageUrl } from './image-proxy.js';
import { valkey } from './valkey.js';

/**
 * Incoming webhooks against the real API (the one in the `.env`), docs/02: managing them with
 * their permission and caps, and publishing by their URL with Discord's body and responses
 * (204 or the message, 404 without telling why, 429 with `retry_after`), the mentions, editing
 * and deleting by token, GitHub, and that the token never reaches the log.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

/** A real 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/** A GitHub push, the fields the translator reads (the full fixtures are in @klang/shared). */
function pushPayload(commits: number) {
  return {
    ref: 'refs/heads/main',
    compare: 'https://github.com/octocat/Hello-World/compare/a...b',
    deleted: false,
    repository: {
      full_name: 'octocat/Hello-World',
      html_url: 'https://github.com/octocat/Hello-World',
    },
    sender: {
      login: 'octocat',
      html_url: 'https://github.com/octocat',
      avatar_url: 'https://avatars.githubusercontent.com/u/583231?v=4',
    },
    commits: Array.from({ length: commits }, (_, i) => ({
      id: `${String(i)}abcdef0123456789abcdef0123456789abcdef`.slice(0, 40),
      message: `Commit ${String(i)}`,
      url: `https://github.com/octocat/Hello-World/commit/${String(i)}`,
      author: { name: 'The Octocat', username: 'octocat' },
    })),
  };
}

/** What the webhook routes give out since 0.0.25 is the compatible id (docs/12, 11.1). */
function compat(id: string): string {
  return toCompatId(BigInt(id)).toString();
}

/** The internal id of what a webhook route gave (`/api/v1` takes only that one). */
function internal(id: unknown): string {
  return String(fromAnyId(BigInt(String(id))));
}

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface WithError {
  readonly code?: number;
  readonly details?: unknown;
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
      username: `w${suffix}`,
      displayName: 'Webhook tester',
      email: `w${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in stickers.test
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

/** A request to a webhook's URL, as a service would send it: no cookies, no origin. */
async function hook(
  url: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    raw?: FormData | URLSearchParams;
  } = {},
) {
  const response = await fetch(url, {
    method: init.method ?? 'POST',
    headers: {
      ...(init.raw === undefined ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    ...(init.raw !== undefined
      ? { body: init.raw }
      : init.body === undefined
        ? {}
        : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
  };
}

describe('incoming webhooks', () => {
  let ana: User;
  let luis: User;
  let carla: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let asCarla: ReturnType<typeof actingAs>;
  let server: string;
  let general: string;
  let other: string;
  let voice: string;
  /** A private channel Carla can't see. */
  let hidden: string;
  let everyoneRole: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { event: string; data: unknown; visibleIn?: string }[] = [];
  const created: string[] = [];

  async function clearLimits(): Promise<void> {
    const keys = [ana, luis, carla].flatMap((u) => [
      `rl:global:${u.id}`,
      `rl:webhook-manage:${u.id}`,
      `rl:upload:${u.id}`,
      `rl:message:${general}:${u.id}`,
      `rl:thread-create:${u.id}`,
      `rl:thread-manage:${u.id}`,
    ]);
    for (const id of created) keys.push(`rl:webhook-execute:${id}`);
    for (const channel of [general, other, hidden]) keys.push(`rl:webhook-channel:${channel}`);
    keys.push(
      'rl:webhook-invalid:127.0.0.1',
      'rl:webhook-invalid:::1',
      'rl:webhook-invalid:::ffff:127.0.0.1',
    );
    await valkey.del(...keys);
  }

  async function createWebhook(
    channelId: string,
    name = 'Deploys',
    who = asAna,
  ): Promise<{ status: number; body: Webhook & WithError }> {
    const result = await who<Webhook & WithError>(
      'POST',
      `/api/v1/channels/${channelId}/webhooks`,
      {
        name,
      },
    );
    if (result.status === 201) created.push(result.body.id);
    return result;
  }

  async function read(channel: string, id: string): Promise<Message | undefined> {
    const page = await asAna<Message[]>(
      'GET',
      `/api/v1/channels/${channel}/messages?around=${id}&limit=1`,
    );
    return page.body.find((m) => m.id === id);
  }

  async function latest(channel: string): Promise<Message | undefined> {
    const page = await asAna<Message[]>('GET', `/api/v1/channels/${channel}/messages?limit=1`);
    return page.body[0];
  }

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    asCarla = actingAs(carla);
    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles?: { id: string; isEveryone: boolean }[];
    }>('POST', '/api/v1/guilds', { name: 'Webhooks' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    voice = guild.body.channels.find((c) => c.type === 'voice')?.id ?? '';
    everyoneRole = guild.body.roles?.find((role) => role.isEveryone)?.id ?? '';
    expect(everyoneRole).not.toBe('');
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    expect((await asCarla('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    other = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'other',
      })
    ).body.id;
    hidden = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'hidden',
      })
    ).body.id;
    // Nobody but the owner sees #hidden.
    expect(
      (
        await asAna('PUT', `/api/v1/channels/${hidden}/permissions/${everyoneRole}`, {
          targetType: 'role',
          allow: '0',
          deny: String(Permission.VIEW_CHANNEL),
        })
      ).status,
    ).toBe(204);
    if (voice === '') {
      voice = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'voice',
          name: 'voice',
        })
      ).body.id;
    }

    await listener.subscribe(`guild:${server}`);
    listener.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as { event: string; data: unknown; visibleIn?: string });
    });
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  describe('managing', () => {
    it('the owner creates one: with its URL, its creator, @everyone off, announced and audited without the token', async () => {
      const result = await createWebhook(general, '  GitHub  ');
      expect(result.status).toBe(201);
      const webhook = result.body;
      expect(webhook).toMatchObject({
        guildId: server,
        channelId: general,
        name: 'GitHub',
        avatarUrl: null,
        canMentionEveryone: false,
      });
      expect(webhook.creator?.id).toBe(ana.id);
      const match = /\/api\/webhooks\/(\d+)\/([A-Za-z0-9_-]{64})$/.exec(webhook.url);
      expect(match?.[1]).toBe(compat(webhook.id));
      const token = match?.[2] ?? '';

      await expect
        .poll(() =>
          events.some(
            (e) =>
              e.event === 'WEBHOOKS_UPDATE' &&
              JSON.stringify(e.data) === JSON.stringify({ guildId: server, channelId: general }),
          ),
        )
        .toBe(true);

      const [log] = await db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, BigInt(webhook.id)))
        .limit(1);
      expect(log?.action).toBe('webhook_create');
      expect(log?.actorId).toBe(BigInt(ana.id));
      expect(JSON.stringify(log?.changes)).not.toContain(token);

      // Stored encrypted: the token isn't anywhere in its row.
      const [row] = await db
        .select()
        .from(schema.webhooks)
        .where(eq(schema.webhooks.id, BigInt(webhook.id)))
        .limit(1);
      expect(row?.tokenEncrypted.toString('latin1')).not.toContain(token);

      const list = await asAna<Webhook[]>('GET', `/api/v1/channels/${general}/webhooks`);
      expect(list.body.map((w) => w.id)).toContain(webhook.id);
      expect(list.body.find((w) => w.id === webhook.id)?.url).toBe(webhook.url);
    });

    it('the name follows the rule: never klang, nor everyone or here', async () => {
      for (const name of ['Klang', 'KIang staff', 'here', '', 'x'.repeat(81)]) {
        const result = await createWebhook(general, name);
        expect(result.status, name).toBe(400);
      }
    });

    it('only in text channels', async () => {
      expect((await createWebhook(voice)).status).toBe(400);
    });

    it('without MANAGE_WEBHOOKS, a member can neither list, create, edit nor delete', async () => {
      const own = (await createWebhook(general)).body;
      expect((await asLuis('GET', `/api/v1/channels/${general}/webhooks`)).status).toBe(403);
      expect((await createWebhook(general, 'Mine', asLuis)).status).toBe(403);
      expect((await asLuis('PATCH', `/api/v1/webhooks/${own.id}`, { name: 'x' })).status).toBe(403);
      expect((await asLuis('POST', `/api/v1/webhooks/${own.id}/token`)).status).toBe(403);
      expect((await asLuis('DELETE', `/api/v1/webhooks/${own.id}`)).status).toBe(403);
      const guildList = await asLuis<Webhook[]>('GET', `/api/v1/guilds/${server}/webhooks`);
      expect(guildList.status).toBe(200);
      expect(guildList.body).toEqual([]);
    });

    it('a webhook in a channel someone can’t see doesn’t exist for them', async () => {
      const secret = (await createWebhook(hidden, 'Secret')).body;
      const result = await asCarla('PATCH', `/api/v1/webhooks/${secret.id}`, { name: 'x' });
      expect(result.status).toBe(404);
      expect(result.body.code).toBe(ErrorCode.UNKNOWN_WEBHOOK);
    });

    it('given per channel with an overwrite: Luis manages #other and only sees those', async () => {
      const inGeneral = (await createWebhook(general, 'General one')).body;
      const inOther = (await createWebhook(other, 'Other one')).body;
      expect(
        (
          await asAna('PUT', `/api/v1/channels/${other}/permissions/${luis.id}`, {
            targetType: 'member',
            allow: String(Permission.MANAGE_WEBHOOKS),
            deny: '0',
          })
        ).status,
      ).toBe(204);
      const list = await asLuis<Webhook[]>('GET', `/api/v1/guilds/${server}/webhooks`);
      expect(list.body.map((w) => w.id)).toContain(inOther.id);
      expect(list.body.map((w) => w.id)).not.toContain(inGeneral.id);
      expect(
        (await asLuis('PATCH', `/api/v1/webhooks/${inOther.id}`, { name: 'Renamed' })).status,
      ).toBe(200);
      // Moving it needs the permission in the destination too.
      const move = await asLuis('PATCH', `/api/v1/webhooks/${inOther.id}`, { channelId: general });
      expect(move.status).toBe(403);
      // And @everyone needs MENTION_EVERYONE there.
      const everyone = await asLuis('PATCH', `/api/v1/webhooks/${inOther.id}`, {
        canMentionEveryone: true,
      });
      expect(everyone.status).toBe(403);
    });

    it('the owner moves one and lets it mention @everyone; both channels hear of it; audited', async () => {
      const webhook = (await createWebhook(general, 'Mover')).body;
      events.length = 0;
      const moved = await asAna<Webhook>('PATCH', `/api/v1/webhooks/${webhook.id}`, {
        channelId: other,
        canMentionEveryone: true,
      });
      expect(moved.status).toBe(200);
      expect(moved.body).toMatchObject({ channelId: other, canMentionEveryone: true });
      await expect
        .poll(() =>
          ['general', 'other'].every((which) =>
            events.some(
              (e) =>
                e.event === 'WEBHOOKS_UPDATE' &&
                (e.data as { channelId: string }).channelId ===
                  (which === 'general' ? general : other),
            ),
          ),
        )
        .toBe(true);
      const logs = await db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, BigInt(webhook.id)))
        .limit(5);
      const update = logs.find((l) => l.action === 'webhook_update');
      expect(update?.changes).toMatchObject({
        channelId: { before: general, after: other },
        canMentionEveryone: { before: false, after: true },
      });
      // Back where it was, for the rest.
      await asAna('PATCH', `/api/v1/webhooks/${webhook.id}`, { channelId: general });
    });

    it('15 per channel', async () => {
      const channel = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'text',
          name: 'full',
        })
      ).body.id;
      // Straight into the database: the cap is what's tested, not 15 requests.
      const values = Array.from({ length: MAX_WEBHOOKS_PER_CHANNEL }, () => ({
        id: generate(),
        guildId: BigInt(server),
        channelId: BigInt(channel),
        name: 'filler',
        tokenEncrypted: Buffer.alloc(40),
      }));
      await db.insert(schema.webhooks).values(values);
      const result = await createWebhook(channel);
      expect(result.status).toBe(400);
      expect(result.body.code).toBe(ErrorCode.WEBHOOK_LIMIT_REACHED);
      expect(result.body.details).toEqual({ scope: 'channel', max: MAX_WEBHOOKS_PER_CHANNEL });
      // A row whose token can't be read isn't listed (no broken URL is handed out).
      const list = await asAna<Webhook[]>('GET', `/api/v1/channels/${channel}/webhooks`);
      expect(list.body).toEqual([]);
      await db.delete(schema.webhooks).where(eq(schema.webhooks.channelId, BigInt(channel)));
    });

    it('50 per server, counted with the rows locked: two at once don’t go over', async () => {
      const count = await db
        .select({ id: schema.webhooks.id })
        .from(schema.webhooks)
        .where(eq(schema.webhooks.guildId, BigInt(server)))
        .limit(MAX_WEBHOOKS_PER_GUILD);
      const channels = await Promise.all(
        Array.from({ length: 4 }, async (_, i) => {
          const made = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
            type: 'text',
            name: `cap-${String(i)}`,
          });
          return made.body.id;
        }),
      );
      const missing = MAX_WEBHOOKS_PER_GUILD - count.length - 1;
      await db.insert(schema.webhooks).values(
        Array.from({ length: missing }, (_, i) => ({
          id: generate(),
          guildId: BigInt(server),
          channelId: BigInt(channels[i % 2] ?? general),
          name: 'filler',
          tokenEncrypted: Buffer.alloc(40),
        })),
      );
      // One slot left, two at once in two channels: exactly one gets it.
      const [a, b] = await Promise.all([
        createWebhook(channels[2] ?? ''),
        createWebhook(channels[3] ?? ''),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 400]);
      const loser = a.status === 400 ? a : b;
      expect(loser.body.details).toEqual({ scope: 'guild', max: MAX_WEBHOOKS_PER_GUILD });
      await db.delete(schema.webhooks).where(eq(schema.webhooks.name, 'filler'));
    });

    it('regenerating the token: the old URL stops working at once', async () => {
      const webhook = (await createWebhook(general, 'Rotating')).body;
      expect((await hook(webhook.url, { body: { content: 'before' } })).status).toBe(204);
      const regenerated = await asAna<Webhook>('POST', `/api/v1/webhooks/${webhook.id}/token`);
      expect(regenerated.status).toBe(200);
      expect(regenerated.body.url).not.toBe(webhook.url);
      expect((await hook(webhook.url, { body: { content: 'old' } })).status).toBe(404);
      expect((await hook(regenerated.body.url, { body: { content: 'new' } })).status).toBe(204);
      const [log] = await db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, BigInt(webhook.id)))
        .orderBy(schema.auditLogs.id)
        .limit(5)
        .then((rows) => rows.filter((r) => r.action === 'webhook_update'));
      expect(log?.changes).toEqual({ tokenRegenerated: { before: false, after: true } });
    });

    it('its avatar, uploaded like a group icon; its messages publish with it', async () => {
      const webhook = (await createWebhook(general, 'With face')).body;
      const requested = await asAna<{ uploadUrl: string; key: string }>(
        'POST',
        `/api/v1/webhooks/${webhook.id}/avatar/upload`,
        { format: 'png', size: PNG.length },
      );
      expect(requested.status).toBe(200);
      expect(requested.body.key).toContain(`webhooks/${webhook.id}/`);
      const put = await fetch(requested.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(PNG),
      });
      expect(put.ok).toBe(true);
      const confirmed = await asAna<Webhook>('PUT', `/api/v1/webhooks/${webhook.id}/avatar`, {
        key: requested.body.key,
      });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.avatarUrl).toMatch(new RegExp(`/webhooks/${webhook.id}/\\d+\\.png$`));
      expect((await hook(webhook.url, { body: { content: 'smile' } })).status).toBe(204);
      const message = await latest(general);
      expect(message?.webhook?.avatarUrl).toBe(confirmed.body.avatarUrl);
      // Removing it: back to the default, and that message keeps the one it was sent with.
      const removed = await asAna<Webhook>('PATCH', `/api/v1/webhooks/${webhook.id}`, {
        avatar: null,
      });
      expect(removed.body.avatarUrl).toBeNull();
      expect((await read(general, message?.id ?? ''))?.webhook?.avatarUrl).toBe(
        confirmed.body.avatarUrl,
      );
    });

    it('deleting it: the URL is a 404 and what it published stays, painted as it was', async () => {
      const webhook = (await createWebhook(general, 'Doomed')).body;
      expect((await hook(webhook.url, { body: { content: 'last words' } })).status).toBe(204);
      const message = await latest(general);
      expect((await asAna('DELETE', `/api/v1/webhooks/${webhook.id}`)).status).toBe(204);
      expect((await hook(webhook.url, { body: { content: 'gone' } })).status).toBe(404);
      const after = await read(general, message?.id ?? '');
      expect(after?.content).toBe('last words');
      expect(after?.webhook).toEqual({ id: webhook.id, name: 'Doomed', avatarUrl: null });
    });
  });

  describe('publishing', () => {
    let webhook: Webhook;

    beforeAll(async () => {
      webhook = (await createWebhook(general, 'CI')).body;
    });

    it('without wait: 204, and a normal message of the channel, with no author and its webhook', async () => {
      events.length = 0;
      const result = await hook(webhook.url, { body: { content: 'Build #1 passed' } });
      expect(result.status).toBe(204);
      expect(result.body).toBeNull();
      // No CORS and no cookies on these routes.
      expect(result.headers.get('access-control-allow-origin')).toBeNull();
      expect(result.headers.get('set-cookie')).toBeNull();
      const message = await latest(general);
      expect(message).toMatchObject({
        content: 'Build #1 passed',
        author: null,
        type: 'default',
        webhook: { id: webhook.id, name: 'CI', avatarUrl: null },
      });
      await expect
        .poll(() =>
          events.some(
            (e) => e.event === 'MESSAGE_CREATE' && (e.data as Message).id === message?.id,
          ),
        )
        .toBe(true);
    });

    it('with wait=true: the message in Discord’s shape', async () => {
      const result = await hook(`${webhook.url}?wait=true`, {
        body: {
          content: 'with embeds',
          embeds: [
            {
              title: 'Deploy',
              url: 'https://ci.example.com/1',
              color: 0x2ecc71,
              fields: [{ name: 'Env', value: 'prod', inline: true }],
              image: { url: 'http://insecure.example.com/x.png' },
            },
          ],
        },
      });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        type: 0,
        content: 'with embeds',
        channel_id: compat(general),
        webhook_id: compat(webhook.id),
        author: { id: compat(webhook.id), username: 'CI', bot: true },
        embeds: [
          {
            type: 'rich',
            title: 'Deploy',
            url: 'https://ci.example.com/1',
            color: 0x2ecc71,
            fields: [{ name: 'Env', value: 'prod', inline: true }],
          },
        ],
        mention_everyone: false,
      });
      // The http image was dropped, the embed stayed.
      expect((result.body?.['embeds'] as Record<string, unknown>[])[0]).not.toHaveProperty('image');
      const stored = await read(general, internal(result.body?.['id']));
      expect(stored?.richEmbeds?.[0]).toMatchObject({ title: 'Deploy', color: 0x2ecc71 });
    });

    it('username and avatar_url for this message; an invalid one falls back to the webhook’s', async () => {
      await hook(webhook.url, {
        body: {
          content: 'custom',
          username: 'Release bot',
          avatar_url: 'https://cdn.example.com/bot.png',
        },
      });
      // Another site's avatar goes out through the image proxy when there is one (0.0.25).
      expect((await latest(general))?.webhook).toEqual({
        id: webhook.id,
        name: 'Release bot',
        avatarUrl:
          proxiedImageUrl('https://cdn.example.com/bot.png') ?? 'https://cdn.example.com/bot.png',
      });
      await hook(webhook.url, {
        body: { content: 'sneaky', username: 'Klang Staff', avatar_url: 'http://x.example/a.png' },
      });
      expect((await latest(general))?.webhook).toEqual({
        id: webhook.id,
        name: 'CI',
        avatarUrl: null,
      });
    });

    it('content or an embed is needed; Discord’s caps; no threads; the fields it doesn’t use are ignored', async () => {
      expect((await hook(webhook.url, { body: {} })).status).toBe(400);
      expect((await hook(webhook.url, { body: { content: '   ' } })).status).toBe(400);
      expect((await hook(webhook.url, { body: { content: 'x'.repeat(4001) } })).status).toBe(400);
      const eleven = Array.from({ length: 11 }, () => ({ title: 'x' }));
      expect((await hook(webhook.url, { body: { embeds: eleven } })).status).toBe(400);
      const heavy = [{ description: 'x'.repeat(4000) }, { description: 'y'.repeat(2001) }];
      expect((await hook(webhook.url, { body: { embeds: heavy } })).status).toBe(400);
      // Each of these counts in the webhook's bucket (5 every 2 s), like in Discord.
      await clearLimits();
      const thread = await hook(webhook.url, { body: { content: 'x', thread_name: 'New' } });
      expect(thread.status).toBe(400);
      expect(thread.body?.['code']).toBe(ErrorCode.WEBHOOK_UNSUPPORTED_REQUEST);
      const ignored = await hook(webhook.url, {
        body: { content: 'tts and components', tts: true, components: [{ type: 1 }], poll: {} },
      });
      expect(ignored.status).toBe(204);
    });

    it('multipart/form-data with payload_json, as some libraries send it', async () => {
      const form = new FormData();
      form.set('payload_json', JSON.stringify({ content: 'from a form' }));
      expect((await hook(webhook.url, { raw: form })).status).toBe(204);
      expect((await latest(general))?.content).toBe('from a form');
    });

    it('a missing webhook and a wrong token are the same 404', async () => {
      const wrongToken = webhook.url.replace(/[^/]+$/, 'A'.repeat(64));
      const unknownId = webhook.url.replace(/\/\d+\//, '/1/');
      const garbage = webhook.url.replace(/[^/]+$/, 'short');
      const responses = await Promise.all(
        [wrongToken, unknownId, garbage].map((url) => hook(url, { body: { content: 'x' } })),
      );
      for (const response of responses) {
        expect(response.status).toBe(404);
        expect(response.body).toEqual({
          code: ErrorCode.UNKNOWN_WEBHOOK,
          message: 'Unknown Webhook',
        });
      }
    });

    it('wrong URLs from one IP: 30 a minute, then 429', async () => {
      const wrongToken = webhook.url.replace(/[^/]+$/, 'B'.repeat(64));
      const statuses: number[] = [];
      for (let i = 0; i < 32; i++) {
        statuses.push((await hook(wrongToken, { body: { content: 'x' } })).status);
      }
      expect(statuses.slice(0, 30).every((s) => s === 404)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
    });

    it('5 every 2 s per webhook: then 429 with retry_after, global false and Retry-After', async () => {
      const results = [];
      for (let i = 0; i < 6; i++) {
        results.push(await hook(webhook.url, { body: { content: `burst ${String(i)}` } }));
      }
      expect(results.slice(0, 5).every((r) => r.status === 204)).toBe(true);
      const limited = results[5];
      expect(limited?.status).toBe(429);
      expect(limited?.body).toMatchObject({ code: ErrorCode.RATE_LIMITED, global: false });
      expect(typeof limited?.body?.['retry_after']).toBe('number');
      expect(Number(limited?.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    it('slowmode and a closed channel don’t stop it: the token is all', async () => {
      expect(
        (await asAna('PATCH', `/api/v1/channels/${other}`, { rateLimitPerUser: 60 })).status,
      ).toBe(200);
      await asAna('PUT', `/api/v1/channels/${other}/permissions/${everyoneRole}`, {
        targetType: 'role',
        allow: '0',
        deny: String(Permission.SEND_MESSAGES),
      });
      const inOther = (await createWebhook(other, 'Quiet channel')).body;
      expect((await hook(inOther.url, { body: { content: 'one' } })).status).toBe(204);
      expect((await hook(inOther.url, { body: { content: 'two' } })).status).toBe(204);
    });

    it('AutoMod checks its text and its embeds', async () => {
      const rule = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/automod/rules`, {
        name: 'No pineapple',
        type: 'keyword',
        config: { keywords: ['pineapple'] },
        actions: [{ type: 'block' }],
      });
      expect(rule.status).toBe(201);
      const inText = await hook(webhook.url, { body: { content: 'I love pineapple' } });
      expect(inText.status).toBe(403);
      expect(inText.body?.['code']).toBe(ErrorCode.AUTOMOD_BLOCKED);
      const inEmbed = await hook(webhook.url, {
        body: { embeds: [{ title: 'News', description: 'pineapple pizza' }] },
      });
      expect(inEmbed.status).toBe(403);
      await asAna('DELETE', `/api/v1/guilds/${server}/automod/rules/${rule.body.id}`);
    });

    it('a member with MANAGE_MESSAGES deletes it; nobody can edit it but its webhook', async () => {
      await hook(webhook.url, { body: { content: 'moderate me' } });
      const message = await latest(general);
      const id = message?.id ?? '';
      expect(
        (await asLuis('PATCH', `/api/v1/channels/${general}/messages/${id}`, { content: 'x' }))
          .status,
      ).toBe(403);
      expect((await asLuis('DELETE', `/api/v1/channels/${general}/messages/${id}`)).status).toBe(
        403,
      );
      expect((await asAna('DELETE', `/api/v1/channels/${general}/messages/${id}`)).status).toBe(
        204,
      );
    });
  });

  describe('mentions', () => {
    let webhook: Webhook;
    let mentionable: string;
    let quiet: string;

    beforeAll(async () => {
      webhook = (await createWebhook(general, 'Pinger')).body;
      mentionable = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
          name: 'oncall',
          mentionable: true,
        })
      ).body.id;
      quiet = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
          name: 'quiet',
          mentionable: false,
        })
      ).body.id;
    });

    async function send(body: Record<string, unknown>) {
      const result = await hook(`${webhook.url}?wait=true`, { body });
      expect(result.status).toBe(200);
      return read(general, internal(result.body?.['id']));
    }

    it('users in the server and mentionable roles; not the others', async () => {
      const message = await send({
        content: `<@${luis.id}> <@${'1'.repeat(18)}> <@&${mentionable}> <@&${quiet}>`,
      });
      expect(message?.mentionUserIds).toEqual([luis.id]);
      expect(message?.mentionRoleIds).toEqual([mentionable]);
    });

    it('@everyone only with can_mention_everyone on', async () => {
      expect((await send({ content: '@everyone deploy' }))?.mentionsEveryone).toBe(false);
      await asAna('PATCH', `/api/v1/webhooks/${webhook.id}`, { canMentionEveryone: true });
      expect((await send({ content: '@everyone deploy' }))?.mentionsEveryone).toBe(true);
      // And allowed_mentions can still keep it quiet.
      expect(
        (await send({ content: '@everyone deploy', allowed_mentions: { parse: [] } }))
          ?.mentionsEveryone,
      ).toBe(false);
      await asAna('PATCH', `/api/v1/webhooks/${webhook.id}`, { canMentionEveryone: false });
    });

    it('allowed_mentions narrows it as in Discord', async () => {
      const content = `<@${luis.id}> <@${carla.id}> <@&${mentionable}>`;
      const none = await send({ content, allowed_mentions: { parse: [] } });
      expect(none?.mentionUserIds).toEqual([]);
      expect(none?.mentionRoleIds).toEqual([]);
      const listed = await send({ content, allowed_mentions: { users: [carla.id] } });
      expect(listed?.mentionUserIds).toEqual([carla.id]);
      expect(listed?.mentionRoleIds).toEqual([]);
      const roles = await send({ content, allowed_mentions: { parse: ['roles'] } });
      expect(roles?.mentionUserIds).toEqual([]);
      expect(roles?.mentionRoleIds).toEqual([mentionable]);
    });

    it('a direct mention notifies the person, with the webhook in the notification', async () => {
      const message = await send({ content: `<@${carla.id}> look` });
      await expect
        .poll(async () => {
          const rows = await db
            .select()
            .from(schema.notifications)
            .where(eq(schema.notifications.userId, BigInt(carla.id)))
            .limit(50);
          return rows.find((n) => n.messageId === BigInt(message?.id ?? '0'));
        })
        .toMatchObject({ actorId: null, data: { webhook: { name: 'Pinger', avatarUrl: null } } });
    });
  });

  describe('editing and deleting by token', () => {
    let webhook: Webhook;
    let otherWebhook: Webhook;

    beforeAll(async () => {
      webhook = (await createWebhook(general, 'Editor')).body;
      otherWebhook = (await createWebhook(general, 'Someone else')).body;
    });

    it('edits its own message and gets it back in Discord’s shape', async () => {
      const sent = await hook(`${webhook.url}?wait=true`, { body: { content: 'v1' } });
      const id = internal(sent.body?.['id']);
      events.length = 0;
      const edited = await hook(`${webhook.url}/messages/${id}`, {
        method: 'PATCH',
        body: { content: 'v2', embeds: [{ title: 'Now with an embed' }] },
      });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({
        id: compat(id),
        content: 'v2',
        embeds: [{ title: 'Now with an embed' }],
      });
      expect(edited.body?.['edited_timestamp']).not.toBeNull();
      await expect
        .poll(() =>
          events.some((e) => e.event === 'MESSAGE_UPDATE' && (e.data as Message).id === id),
        )
        .toBe(true);
      // Only the embeds: the text stays.
      const embedsOnly = await hook(`${webhook.url}/messages/${id}`, {
        method: 'PATCH',
        body: { embeds: [] },
      });
      expect(embedsOnly.body).toMatchObject({ content: 'v2', embeds: [] });
    });

    it('only its own: another webhook’s or a person’s is a 404', async () => {
      const theirs = await hook(`${otherWebhook.url}?wait=true`, { body: { content: 'mine' } });
      const theirId = internal(theirs.body?.['id']);
      const person = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
        content: 'a person wrote this',
      });
      for (const id of [theirId, person.body.id, '123', 'abc']) {
        await clearLimits();
        const edit = await hook(`${webhook.url}/messages/${id}`, {
          method: 'PATCH',
          body: { content: 'hijack' },
        });
        expect(edit.status, id).toBe(404);
        const remove = await hook(`${webhook.url}/messages/${id}`, { method: 'DELETE' });
        expect(remove.status, id).toBe(404);
      }
      expect((await read(general, theirId))?.content).toBe('mine');
    });

    it('deletes its own: 204 and the usual tombstone', async () => {
      const sent = await hook(`${webhook.url}?wait=true`, { body: { content: 'bye' } });
      const id = internal(sent.body?.['id']);
      events.length = 0;
      const deleted = await hook(`${webhook.url}/messages/${id}`, { method: 'DELETE' });
      expect(deleted.status).toBe(204);
      await expect
        .poll(() =>
          events.some((e) => e.event === 'MESSAGE_DELETE' && (e.data as { id: string }).id === id),
        )
        .toBe(true);
      const tombstone = await read(general, id);
      expect(tombstone?.deletedAt).not.toBeNull();
      expect(tombstone?.content).toBe('');
      expect(tombstone?.richEmbeds).toBeUndefined();
    });

    it('GET with the token: the webhook, without its token', async () => {
      const result = await hook(webhook.url, { method: 'GET' });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        type: 1,
        id: compat(webhook.id),
        name: 'Editor',
        channel_id: compat(general),
        guild_id: compat(server),
      });
      expect(JSON.stringify(result.body)).not.toContain(webhook.url.split('/').at(-1) ?? '');
    });
  });

  describe('GitHub', () => {
    let webhook: Webhook;

    beforeAll(async () => {
      webhook = (await createWebhook(general, 'Repo')).body;
    });

    it('a push becomes an embed with its commits', async () => {
      const result = await hook(`${webhook.url}/github`, {
        body: pushPayload(2),
        headers: { 'x-github-event': 'push' },
      });
      expect(result.status).toBe(204);
      const message = await latest(general);
      expect(message?.webhook?.name).toBe('Repo');
      expect(message?.content).toBe('');
      expect(message?.richEmbeds?.[0]?.title).toBe('[octocat/Hello-World:main] 2 new commits');
    });

    it('an event Klang doesn’t publish: 204 and nothing posted', async () => {
      const before = (await latest(general))?.id;
      const result = await hook(`${webhook.url}/github`, {
        body: { action: 'completed' },
        headers: { 'x-github-event': 'check_run' },
      });
      expect(result.status).toBe(204);
      expect((await latest(general))?.id).toBe(before);
    });

    it('GitHub’s form encoding is a 400 that says what to choose', async () => {
      const result = await hook(`${webhook.url}/github`, {
        raw: new URLSearchParams({ payload: JSON.stringify(pushPayload(1)) }),
        headers: { 'x-github-event': 'push' },
      });
      expect(result.status).toBe(400);
      expect(result.body?.['code']).toBe(ErrorCode.WEBHOOK_UNSUPPORTED_REQUEST);
      expect(JSON.stringify(result.body?.['details'])).toContain('application/json');
    });

    it('with a wrong token, the same 404', async () => {
      const wrong = `${webhook.url.replace(/[^/]+$/, 'C'.repeat(64))}/github`;
      expect(
        (await hook(wrong, { body: pushPayload(1), headers: { 'x-github-event': 'push' } })).status,
      ).toBe(404);
    });
  });

  describe('in threads (?thread_id=)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    let webhook: Webhook;
    /** Another channel, with its own thread: a webhook of #general can't post there. */
    let elsewhere: string;
    let elsewhereThread: string;
    /** Removed afterwards: the server is near its cap of 50 for the tests below. */
    const ownWebhooks: string[] = [];
    /** Each person's channel, for the thread notices (`THREAD_MEMBER_UPDATE`). */
    const personal = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
    const toPeople: { channel: string; event: string; data: Record<string, unknown> }[] = [];

    async function openThread(name: string, channel = general): Promise<string> {
      const created = await asAna<Thread & WithError>(
        'POST',
        `/api/v1/channels/${channel}/threads`,
        { name },
      );
      expect(created.status).toBe(201);
      return created.body.id;
    }

    async function channelRow(id: string) {
      const [row] = await db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, BigInt(id)))
        .limit(1);
      return row;
    }

    async function followerIds(threadId: string): Promise<string[]> {
      const rows = await db
        .select({ userId: schema.threadMembers.userId })
        .from(schema.threadMembers)
        .where(eq(schema.threadMembers.threadId, BigInt(threadId)))
        .limit(100);
      return rows.map((row) => row.userId.toString()).sort();
    }

    async function readState(userId: string, channelId: string) {
      const [row] = await db
        .select()
        .from(schema.readStates)
        .where(
          and(
            eq(schema.readStates.userId, BigInt(userId)),
            eq(schema.readStates.channelId, BigInt(channelId)),
          ),
        )
        .limit(1);
      return row;
    }

    beforeAll(async () => {
      webhook = (await createWebhook(general, 'Threader')).body;
      ownWebhooks.push(webhook.id);
      elsewhere = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'text',
          name: 'elsewhere',
        })
      ).body.id;
      elsewhereThread = await openThread('Not yours', elsewhere);
      personal.on('message', (channel: string, message: string) => {
        const parsed = JSON.parse(message) as { event: string; data: Record<string, unknown> };
        toPeople.push({ channel, ...parsed });
      });
      await personal.subscribe(`user:${ana.id}`, `user:${luis.id}`, `user:${carla.id}`);
    });

    afterAll(async () => {
      personal.disconnect();
      await db.delete(schema.webhooks).where(inArray(schema.webhooks.id, ownWebhooks.map(BigInt)));
    });

    it('posts in a thread of its channel: counted there, to whoever sees the channel, and the webhook doesn’t follow it', async () => {
      const thread = await openThread('Deploys');
      const parentBefore = (await channelRow(general))?.lastMessageId;
      events.length = 0;

      const result = await hook(`${webhook.url}?thread_id=${thread}`, {
        body: { content: 'Deployed to staging' },
      });
      expect(result.status).toBe(204);

      const message = await latest(thread);
      expect(message).toMatchObject({
        channelId: thread,
        content: 'Deployed to staging',
        author: null,
        webhook: { id: webhook.id, name: 'Threader' },
      });
      const row = await channelRow(thread);
      expect(row?.messageCount).toBe(1);
      expect(row?.lastMessageId?.toString()).toBe(message?.id);
      // The channel's own last message doesn't move with its threads'.
      expect((await channelRow(general))?.lastMessageId).toBe(parentBefore);
      await expect
        .poll(() =>
          events.find(
            (e) => e.event === 'MESSAGE_CREATE' && (e.data as Message).id === message?.id,
          ),
        )
        .toMatchObject({ visibleIn: general });
      // Only its creator follows it: a webhook isn't an account.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await followerIds(thread)).toEqual([ana.id]);
      // The “N replies” of the thread, as for a person's message.
      const threads = await asAna<{ threads: Thread[] }>(
        'GET',
        `/api/v1/channels/${general}/threads?active=true`,
      );
      expect(threads.body.threads.find((t) => t.id === thread)).toMatchObject({
        messageCount: 1,
        lastMessageId: message?.id,
      });
    });

    it('with wait=true, the message carries the thread as channel_id, as in Discord', async () => {
      const thread = await openThread('Waiting');
      const result = await hook(`${webhook.url}?wait=true&thread_id=${thread}`, {
        body: { content: 'here' },
      });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        channel_id: compat(thread),
        guild_id: compat(server),
        webhook_id: compat(webhook.id),
        content: 'here',
      });
    });

    it('a thread of another channel, a channel that isn’t a thread or an unknown id: unknown channel, and nothing posted', async () => {
      const before = (await latest(general))?.id;
      for (const id of [elsewhereThread, general, elsewhere, '1234567890123']) {
        await clearLimits();
        const result = await hook(`${webhook.url}?thread_id=${id}`, { body: { content: 'lost' } });
        expect(result.status, id).toBe(404);
        expect(result.body?.['code'], id).toBe(ErrorCode.UNKNOWN_CHANNEL);
      }
      // Not a snowflake: a 400, as Discord's "not snowflake".
      await clearLimits();
      const malformed = await hook(`${webhook.url}?thread_id=abc`, { body: { content: 'lost' } });
      expect(malformed.status).toBe(400);
      expect((await latest(general))?.id).toBe(before);
      expect((await channelRow(elsewhereThread))?.messageCount).toBe(0);
    });

    it('a locked thread refuses it: a webhook has no MANAGE_THREADS', async () => {
      const thread = await openThread('Locked');
      expect((await asAna('PATCH', `/api/v1/channels/${thread}`, { locked: true })).status).toBe(
        200,
      );
      const result = await hook(`${webhook.url}?thread_id=${thread}`, {
        body: { content: 'let me in' },
      });
      expect(result.status).toBe(403);
      expect(result.body?.['code']).toBe(ErrorCode.THREAD_LOCKED);
      expect((await channelRow(thread))?.messageCount).toBe(0);
      // Unlocked, it posts again.
      expect((await asAna('PATCH', `/api/v1/channels/${thread}`, { locked: false })).status).toBe(
        200,
      );
      await clearLimits();
      expect(
        (await hook(`${webhook.url}?thread_id=${thread}`, { body: { content: 'thanks' } })).status,
      ).toBe(204);
    });

    it('an inactive thread comes back, told to its followers who see the channel, as when a person writes', async () => {
      const thread = await openThread('Asleep');
      expect((await asLuis('PUT', `/api/v1/channels/${thread}/members/@me`)).status).toBe(204);
      await db
        .update(schema.channels)
        .set({ lastMessageId: fromTimestamp(Date.now() - 8 * DAY) })
        .where(eq(schema.channels.id, BigInt(thread)));
      toPeople.length = 0;

      const result = await hook(`${webhook.url}?wait=true&thread_id=${thread}`, {
        body: { content: 'Nightly build passed' },
      });
      expect(result.status).toBe(200);
      const revivedFor = (userId: string) =>
        toPeople.filter(
          (e) =>
            e.channel === `user:${userId}` &&
            e.event === 'THREAD_MEMBER_UPDATE' &&
            e.data['threadId'] === thread &&
            e.data['revived'] === true,
        );
      await expect.poll(() => revivedFor(ana.id).length + revivedFor(luis.id).length).toBe(2);
      expect(revivedFor(luis.id)[0]?.data).toMatchObject({
        following: true,
        parentId: general,
        thread: { id: thread, lastMessageId: internal(result.body?.['id']), following: true },
      });
      // Carla doesn't follow it: nothing for her.
      expect(revivedFor(carla.id)).toHaveLength(0);
      // Active again, in the lists.
      const active = await asAna<{ threads: Thread[] }>(
        'GET',
        `/api/v1/channels/${general}/threads?active=true`,
      );
      expect(active.body.threads.map((t) => t.id)).toContain(thread);
    });

    it('unread for its followers, mentions by name make them follow, and @everyone only with can_mention_everyone, only for followers', async () => {
      const thread = await openThread('Alerts');
      expect((await asLuis('PUT', `/api/v1/channels/${thread}/members/@me`)).status).toBe(204);
      const unreadFor = async (userId: string): Promise<boolean | undefined> => {
        const followed = await followedThreadsOf(db, BigInt(userId), [BigInt(server)]);
        const entry = followed.get(server)?.find((f) => f.row.id.toString() === thread);
        if (entry === undefined) return undefined;
        return (entry.row.lastMessageId ?? 0n) > (entry.lastReadMessageId ?? 0n);
      };
      // Luis has read it up to now.
      const lastMessageId = (await channelRow(thread))?.lastMessageId?.toString() ?? '';
      expect(
        (
          await asLuis('PUT', `/api/v1/channels/${thread}/read-state`, {
            messageId: lastMessageId,
          })
        ).status,
      ).toBe(204);
      expect(await unreadFor(luis.id)).toBe(false);

      await hook(`${webhook.url}?thread_id=${thread}`, { body: { content: 'Disk at 91 %' } });
      expect(await unreadFor(luis.id)).toBe(true);

      // Without can_mention_everyone, @everyone is text: nobody's counter moves.
      await clearLimits();
      await hook(`${webhook.url}?thread_id=${thread}`, { body: { content: '@everyone look' } });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await readState(luis.id, thread))?.mentionCount ?? 0).toBe(0);

      // With it, it counts for whoever follows the thread, not for the whole channel.
      expect(
        (await asAna('PATCH', `/api/v1/webhooks/${webhook.id}`, { canMentionEveryone: true }))
          .status,
      ).toBe(200);
      await clearLimits();
      await hook(`${webhook.url}?thread_id=${thread}`, { body: { content: '@everyone now' } });
      await expect.poll(async () => (await readState(luis.id, thread))?.mentionCount).toBe(1);
      expect(await readState(carla.id, thread)).toBeUndefined();
      await asAna('PATCH', `/api/v1/webhooks/${webhook.id}`, { canMentionEveryone: false });

      // By name: Carla is counted and follows it, told in her channel.
      toPeople.length = 0;
      await clearLimits();
      await hook(`${webhook.url}?thread_id=${thread}`, { body: { content: `<@${carla.id}> ok?` } });
      await expect.poll(async () => (await readState(carla.id, thread))?.mentionCount).toBe(1);
      await expect.poll(() => followerIds(thread)).toEqual([ana.id, luis.id, carla.id].sort());
      await expect
        .poll(() =>
          toPeople.some(
            (e) =>
              e.channel === `user:${carla.id}` &&
              e.event === 'THREAD_MEMBER_UPDATE' &&
              e.data['threadId'] === thread &&
              e.data['following'] === true,
          ),
        )
        .toBe(true);
    });

    it('AutoMod checks it in the thread too; slowmode doesn’t stop it', async () => {
      const slow = (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'text',
          name: 'slow-threads',
        })
      ).body.id;
      expect(
        (await asAna('PATCH', `/api/v1/channels/${slow}`, { rateLimitPerUser: 60 })).status,
      ).toBe(200);
      const thread = await openThread('Slow', slow);
      const inSlow = (await createWebhook(slow, 'Slow hook')).body;
      ownWebhooks.push(inSlow.id);
      expect(
        (await hook(`${inSlow.url}?thread_id=${thread}`, { body: { content: 'one' } })).status,
      ).toBe(204);
      expect(
        (await hook(`${inSlow.url}?thread_id=${thread}`, { body: { content: 'two' } })).status,
      ).toBe(204);

      const rule = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/automod/rules`, {
        name: 'No durian',
        type: 'keyword',
        config: { keywords: ['durian'] },
        actions: [{ type: 'block' }],
      });
      expect(rule.status).toBe(201);
      const blocked = await hook(`${inSlow.url}?thread_id=${thread}`, {
        body: { content: 'durian time' },
      });
      expect(blocked.status).toBe(403);
      expect(blocked.body?.['code']).toBe(ErrorCode.AUTOMOD_BLOCKED);
      await asAna('DELETE', `/api/v1/guilds/${server}/automod/rules/${rule.body.id}`);
      await valkey.del(`rl:webhook-channel:${slow}`, `rl:webhook-execute:${inSlow.id}`);
    });

    it('GitHub takes thread_id too; a wrong one is unknown channel', async () => {
      const thread = await openThread('Repo');
      const result = await hook(`${webhook.url}/github?thread_id=${thread}`, {
        body: pushPayload(1),
        headers: { 'x-github-event': 'push' },
      });
      expect(result.status).toBe(204);
      const message = await latest(thread);
      expect(message?.channelId).toBe(thread);
      expect(message?.richEmbeds?.[0]?.title).toBe('[octocat/Hello-World:main] 1 new commit');
      await clearLimits();
      const wrong = await hook(`${webhook.url}/github?thread_id=${elsewhereThread}`, {
        body: pushPayload(1),
        headers: { 'x-github-event': 'push' },
      });
      expect(wrong.status).toBe(404);
      expect(wrong.body?.['code']).toBe(ErrorCode.UNKNOWN_CHANNEL);
    });

    it('edits and deletes its message in a thread with thread_id, and only with it', async () => {
      const thread = await openThread('Edits');
      const sent = await hook(`${webhook.url}?wait=true&thread_id=${thread}`, {
        body: { content: 'v1' },
      });
      const id = internal(sent.body?.['id']);

      // Without thread_id (or with another thread) the message isn't there, as in Discord.
      await clearLimits();
      expect(
        (await hook(`${webhook.url}/messages/${id}`, { method: 'PATCH', body: { content: 'x' } }))
          .status,
      ).toBe(404);
      expect(
        (
          await hook(`${webhook.url}/messages/${id}?thread_id=${elsewhereThread}`, {
            method: 'DELETE',
          })
        ).status,
      ).toBe(404);

      await clearLimits();
      events.length = 0;
      const edited = await hook(`${webhook.url}/messages/${id}?thread_id=${thread}`, {
        method: 'PATCH',
        body: { content: 'v2' },
      });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({
        id: compat(id),
        channel_id: compat(thread),
        content: 'v2',
      });
      await expect
        .poll(() =>
          events.find((e) => e.event === 'MESSAGE_UPDATE' && (e.data as Message).id === id),
        )
        .toMatchObject({ visibleIn: general });

      // Locked: no editing (it's writing), but deleting its own still works, as for a person.
      expect((await asAna('PATCH', `/api/v1/channels/${thread}`, { locked: true })).status).toBe(
        200,
      );
      await clearLimits();
      const locked = await hook(`${webhook.url}/messages/${id}?thread_id=${thread}`, {
        method: 'PATCH',
        body: { content: 'v3' },
      });
      expect(locked.status).toBe(403);
      expect(locked.body?.['code']).toBe(ErrorCode.THREAD_LOCKED);

      events.length = 0;
      const deleted = await hook(`${webhook.url}/messages/${id}?thread_id=${thread}`, {
        method: 'DELETE',
      });
      expect(deleted.status).toBe(204);
      await expect
        .poll(() =>
          events.find((e) => e.event === 'MESSAGE_DELETE' && (e.data as { id: string }).id === id),
        )
        .toMatchObject({ visibleIn: general, data: { channelId: thread } });
      expect((await channelRow(thread))?.messageCount).toBe(0);
      expect((await read(thread, id))?.deletedAt).not.toBeNull();
    });
  });

  describe('the token never reaches the log', () => {
    it('the request log writes the path as /api/webhooks/:id/***', async () => {
      const webhook = (await createWebhook(general, 'Logged')).body;
      const token = webhook.url.split('/').at(-1) ?? '';
      expect(token).toHaveLength(64);
      const lines: string[] = [];
      const { buildServer } = await import('./server.js');
      const app = buildServer({
        logLevel: 'trace',
        logStream: { write: (line) => lines.push(line) },
      });
      await app.ready();
      try {
        const path = new URL(webhook.url).pathname;
        const requests = [
          { method: 'POST' as const, url: path, payload: { content: 'logged?' } },
          { method: 'POST' as const, url: `${path}?wait=true`, payload: { content: 'logged?' } },
          { method: 'GET' as const, url: path },
          { method: 'POST' as const, url: `${path}/github`, payload: pushPayload(1) },
          { method: 'PATCH' as const, url: `${path}/messages/1`, payload: { content: 'x' } },
          { method: 'DELETE' as const, url: `${path}/messages/1` },
          // A broken body and an unsupported type: the error paths log too.
          {
            method: 'POST' as const,
            url: path,
            payload: '{broken',
            headers: { 'content-type': 'application/json' },
          },
          {
            method: 'POST' as const,
            url: path,
            payload: 'a=b',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
          },
        ];
        for (const request of requests) {
          const response = await app.inject({
            ...request,
            headers: { 'x-github-event': 'push', ...('headers' in request ? request.headers : {}) },
          });
          expect(response.statusCode).toBeLessThan(500);
        }
      } finally {
        await app.close();
      }
      const log = lines.join('');
      expect(log).toContain(`/api/webhooks/${compat(webhook.id)}/***`);
      expect(log).not.toContain(token);
      // A whole server built and started here, with eight requests: more than the default 5 s on
      // a CI runner.
    }, 30_000);
  });

  describe('the staff', () => {
    const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
    const NOTE = 'Checked the report and the context.';
    let moderator: User;

    /** The panel's requests: from its origin, as a staff member with 2FA passed. */
    function panel() {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape
      return async <T = WithError>(method: string, path: string, body?: unknown) => {
        const response = await fetch(`${API}${path}`, {
          method,
          headers: { ...ADMIN, 'content-type': 'application/json', cookie: moderator.cookie },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
      };
    }

    async function decisionOf(id: string) {
      const [row] = await db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(id)))
        .limit(1);
      return row;
    }

    async function report(messageId: string): Promise<string> {
      const filed = await asCarla<{ id: string }>('POST', '/api/v1/reports', {
        targetType: 'message',
        messageId,
        reason: 'spam',
      });
      expect(filed.status).toBe(201);
      return filed.body.id;
    }

    beforeAll(async () => {
      moderator = await createUser();
      const id = BigInt(moderator.id);
      await db.insert(schema.staffMembers).values({ userId: id, role: 'moderator' });
      await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
      await db
        .update(schema.sessions)
        .set({ twoFactorVerifiedAt: new Date() })
        .where(eq(schema.sessions.userId, id));
    });

    afterAll(async () => {
      await db
        .delete(schema.staffMembers)
        .where(eq(schema.staffMembers.userId, BigInt(moderator.id)));
    });

    it('a report about a webhook’s message: the copy and the panel say which webhook, where and who made it', async () => {
      const webhook = (await createWebhook(general, 'Spammy')).body;
      const sent = await hook(`${webhook.url}?wait=true`, {
        body: { content: 'buy now', embeds: [{ title: 'Cheap stuff' }] },
      });
      const reportId = await report(internal(sent.body?.['id']));
      const detail = await panel()<{
        snapshot: {
          messages: {
            reported: boolean;
            authorName: string;
            webhook?: unknown;
            richEmbeds?: unknown;
          }[];
        };
        webhook: unknown;
        target: unknown;
      }>('GET', `/api/admin/v1/reports/${reportId}`);
      expect(detail.status).toBe(200);
      const reported = detail.body.snapshot.messages.find((m) => m.reported);
      expect(reported).toMatchObject({
        authorName: 'Spammy',
        webhook: { id: webhook.id, name: 'Spammy' },
        richEmbeds: [{ title: 'Cheap stuff' }],
      });
      expect(detail.body.target).toBeNull();
      expect(detail.body.webhook).toMatchObject({
        id: webhook.id,
        name: 'Spammy',
        exists: true,
        guild: { id: server, name: 'Webhooks' },
        channel: { id: general },
        creator: { id: ana.id },
        owner: { id: ana.id },
      });
    });

    it('removing a webhook’s message tells whoever created the webhook, with the webhook in the facts', async () => {
      // Luis creates it (he manages #other), Ana owns the server.
      await asAna('PUT', `/api/v1/channels/${other}/permissions/${luis.id}`, {
        targetType: 'member',
        allow: String(Permission.MANAGE_WEBHOOKS),
        deny: '0',
      });
      const webhook = (await createWebhook(other, 'Luis bot', asLuis)).body;
      const sent = await hook(`${webhook.url}?wait=true`, { body: { content: 'bad stuff' } });
      const messageId = internal(sent.body?.['id']);
      const reportId = await report(messageId);
      const body = { reasonCode: 'spam', internalNote: NOTE, statement: '', reportId };

      const preview = await panel()<{
        recipient: { title: string; sections: { key: string; text: string }[] };
      }>('POST', '/api/admin/v1/sanctions/preview', {
        ...body,
        type: 'content_removal',
        guildId: server,
        messageIds: [messageId],
      });
      expect(preview.status).toBe(200);
      expect(preview.body.recipient.title).toContain('Luis bot');

      const removed = await panel()<{ decision: string }>('POST', '/api/admin/v1/messages/remove', {
        ...body,
        messageIds: [messageId],
      });
      expect(removed.status).toBe(201);
      const decision = await decisionOf(removed.body.decision);
      expect(decision).toMatchObject({
        type: 'content_removal',
        userId: BigInt(luis.id),
        noticeRecipientId: BigInt(luis.id),
      });
      expect(decision?.facts).toMatchObject({
        kind: 'webhook_message',
        webhook: 'Luis bot',
        count: 1,
      });
      expect(JSON.stringify(decision?.notice)).toContain('Luis bot');
      expect((await read(other, messageId))?.deletedAt).not.toBeNull();
    });

    it('if whoever created it is gone, the server’s owner is told', async () => {
      const webhook = (await createWebhook(general, 'Orphan')).body;
      await db
        .update(schema.webhooks)
        .set({ creatorId: null })
        .where(eq(schema.webhooks.id, BigInt(webhook.id)));
      const sent = await hook(`${webhook.url}?wait=true`, { body: { content: 'orphan spam' } });
      const removed = await panel()<{ decision: string }>('POST', '/api/admin/v1/messages/remove', {
        reasonCode: 'spam',
        internalNote: NOTE,
        statement: '',
        messageIds: [internal(sent.body?.['id'])],
      });
      expect(removed.status).toBe(201);
      const decision = await decisionOf(removed.body.decision);
      expect(decision).toMatchObject({
        guildId: BigInt(server),
        userId: null,
        noticeRecipientId: BigInt(ana.id),
      });
    });

    it('removing the webhook: its URL stops working, and it goes in the staff’s log', async () => {
      const webhook = (await createWebhook(general, 'To remove')).body;
      expect((await hook(webhook.url, { body: { content: 'still here' } })).status).toBe(204);
      expect(
        (await panel()('POST', `/api/admin/v1/webhooks/${webhook.id}/remove`, { reason: '' }))
          .status,
      ).toBe(400);
      const removed = await panel()('POST', `/api/admin/v1/webhooks/${webhook.id}/remove`, {
        reason: 'Spam integration',
      });
      expect(removed.status).toBe(204);
      expect((await hook(webhook.url, { body: { content: 'gone' } })).status).toBe(404);
      const [log] = await db
        .select()
        .from(schema.staffAuditLogs)
        .where(eq(schema.staffAuditLogs.targetId, BigInt(webhook.id)))
        .limit(1);
      expect(log).toMatchObject({
        action: 'webhook_remove',
        targetType: 'webhook',
        reason: 'Spam integration',
        staffId: BigInt(moderator.id),
      });
      expect(JSON.stringify(log?.details)).not.toContain(webhook.url.split('/').at(-1) ?? '');
      // Not for anyone but the staff.
      expect(
        (await asAna('POST', `/api/admin/v1/webhooks/${webhook.id}/remove`, { reason: 'x' }))
          .status,
      ).toBe(403);
    });

    it('the data export lists the webhooks one created, without their token', async () => {
      const webhook = (await createWebhook(general, 'Exported')).body;
      const { exportUserData } = await import('./export.js');
      let text = '';
      for await (const chunk of exportUserData(BigInt(ana.id), null)) text += chunk;
      const data = JSON.parse(text) as {
        webhooks: { id: string; name: string; server: unknown; channel: unknown }[];
      };
      const mine = data.webhooks.find((w) => w.id === webhook.id);
      expect(mine).toMatchObject({
        name: 'Exported',
        server: { id: server },
        channel: { id: general },
      });
      expect(text).not.toContain(webhook.url.split('/').at(-1) ?? '');
    });
  });
});
