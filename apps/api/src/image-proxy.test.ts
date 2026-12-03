import { createHmac } from 'node:crypto';

import { eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  base64UrlEncode,
  fromAnyId,
  toCompatId,
  type CreatedApplication,
  type Embed,
  type Message,
  type Notification,
  type RichEmbed,
  type Webhook,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import {
  imageProxySignature,
  proxiedAvatarUrl,
  proxiedImageUrl,
  proxiedPreview,
  proxiedRichEmbed,
  type ImageProxyConfig,
} from './image-proxy.js';
import { valkey } from './valkey.js';

/**
 * The image proxy (Klang 0.0.25, docs/09): the API hands out the images of other sites with their
 * signed address in `img.klangcdn.com` (`proxyUrl`, `proxyIconUrl`, and in place for a webhook's
 * avatar), in `/api/v1`, the gateway's events, the bell and `/api/v10` (`proxy_url`), and never
 * an image of Discord's CDNs.
 *
 * The first part is pure (a config of its own). The second runs against the API of the `.env`:
 * with `IMAGE_PROXY_URL` and `IMAGE_PROXY_KEY` there (as in `.env.example` and the CI) it checks
 * the signed addresses; without them, that the images go out as before.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PROXY_URL = process.env['IMAGE_PROXY_URL'];
const PROXY_KEY = process.env['IMAGE_PROXY_KEY'];

const CONFIG: ImageProxyConfig = {
  url: 'https://img.klangcdn.com',
  key: 'klang-dev-image-proxy-key-0001-not-for-production',
};

/** What the test expects for an image: its signed address computed here, or the URL itself. */
function expected(url: string): string | undefined {
  if (PROXY_URL === undefined || PROXY_KEY === undefined) return undefined;
  const signature = createHmac('sha256', PROXY_KEY)
    .update(url)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
  return `${PROXY_URL.replace(/\/+$/, '')}/${signature}/${Buffer.from(url).toString('base64url')}`;
}

describe('signing (pure)', () => {
  it('the pinned vector of @klang/shared and of the Worker', () => {
    expect(imageProxySignature(CONFIG.key, 'https://example.com/a.png')).toBe(
      'c2eZnZsDz69AY4lH_6C-JA',
    );
    expect(proxiedImageUrl('https://example.com/a.png', CONFIG)).toBe(
      'https://img.klangcdn.com/c2eZnZsDz69AY4lH_6C-JA/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw',
    );
    expect(base64UrlEncode(new TextEncoder().encode('https://example.com/a.png'))).toBe(
      'aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw',
    );
    // Without the proxy, nothing.
    expect(proxiedImageUrl('https://example.com/a.png', null)).toBeUndefined();
  });

  it('a rich embed: images and icons with their address, Discord’s CDNs dropped', () => {
    const embed: RichEmbed = {
      title: 't',
      author: { name: 'a', iconUrl: 'https://cdn.discordapp.com/avatars/1/a.png' },
      footer: { text: 'f', iconUrl: 'https://example.com/f.png' },
      image: { url: 'https://media.discordapp.net/attachments/1/2/a.png' },
      thumbnail: { url: 'https://example.com/t.png' },
    };
    expect(proxiedRichEmbed(embed, CONFIG)).toEqual({
      title: 't',
      author: { name: 'a' },
      footer: {
        text: 'f',
        iconUrl: 'https://example.com/f.png',
        proxyIconUrl: proxiedImageUrl('https://example.com/f.png', CONFIG),
      },
      thumbnail: {
        url: 'https://example.com/t.png',
        proxyUrl: proxiedImageUrl('https://example.com/t.png', CONFIG),
      },
    });
    // Without the proxy, the same rule and no addresses.
    expect(proxiedRichEmbed(embed, null)).toEqual({
      title: 't',
      author: { name: 'a' },
      footer: { text: 'f', iconUrl: 'https://example.com/f.png' },
      thumbnail: { url: 'https://example.com/t.png' },
    });
  });

  it('a preview’s image, and a webhook’s avatar in place (Klang’s own stays)', () => {
    const preview: Embed = {
      url: 'https://example.com/post',
      type: 'link',
      siteName: null,
      title: 'A post',
      description: null,
      color: null,
      author: null,
      image: { url: 'https://example.com/i.png', width: 10, height: 10, large: true },
      video: null,
    };
    expect(proxiedPreview(preview, CONFIG).image?.proxyUrl).toBe(
      proxiedImageUrl('https://example.com/i.png', CONFIG),
    );
    const discord = {
      ...preview,
      image: { ...preview.image, url: 'https://cdn.discordapp.com/a' },
    };
    expect(proxiedPreview(discord as Embed, CONFIG).image).toBeNull();

    expect(proxiedAvatarUrl('https://example.com/bot.png', CONFIG)).toBe(
      proxiedImageUrl('https://example.com/bot.png', CONFIG),
    );
    const own = `${process.env['R2_PUBLIC_BASE_URL'] ?? ''}/webhook-avatars/1/a.webp`;
    expect(proxiedAvatarUrl(own, CONFIG)).toBe(own);
    expect(proxiedAvatarUrl('https://cdn.discordapp.com/avatars/1/a.png', CONFIG)).toBeNull();
    expect(proxiedAvatarUrl(null, CONFIG)).toBeNull();
    expect(proxiedAvatarUrl('https://example.com/bot.png', null)).toBe(
      'https://example.com/bot.png',
    );
  });
});

// --- Against the API ---

interface User {
  readonly cookie: string;
  readonly id: string;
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
      username: `i${suffix}`,
      displayName: 'Image proxy tester',
      email: `i${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!registration.ok) throw new Error(`Could not register (${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function actingAs(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in webhooks.test
  return async <T>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function hook(url: string, body: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const SERVICE = {
  image: 'https://images.example.com/deploy.png',
  thumbnail: 'https://images.example.com/logo.png',
  author: 'https://images.example.com/author.png',
  footer: 'https://images.example.com/footer.png',
  avatar: 'https://images.example.com/bot.png',
};

describe('the messages the API hands out', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let server: string;
  let general: string;
  let webhook: Webhook;
  let token: string;
  /** The webhook's message with every kind of image, and its compatible id. */
  let messageId: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { event: string; data: unknown }[] = [];

  async function clearLimits(): Promise<void> {
    const keys = [
      ...(await valkey.keys('rl:bot-*')),
      `rl:webhook-execute:${webhook.id}`,
      `rl:webhook-channel:${general}`,
      ...[ana, luis].flatMap((user) => [`rl:global:${user.id}`, `rl:webhook-manage:${user.id}`]),
    ];
    await valkey.del(...keys);
  }

  async function read(id: string): Promise<Message | undefined> {
    const page = await asAna<Message[]>(
      'GET',
      `/api/v1/channels/${general}/messages?around=${id}&limit=1`,
    );
    return page.body.find((message) => message.id === id);
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser(), createUser()]);
    asAna = actingAs(ana);
    asLuis = actingAs(luis);
    const guild = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Image proxy' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    webhook = (await asAna<Webhook>('POST', `/api/v1/channels/${general}/webhooks`, { name: 'CI' }))
      .body;

    // A bot in the server, to read the same message through /api/v10.
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Proxy reader',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    token = created.body.token;
    // Without the intent, a bot reads others' messages without their embeds.
    const intents = await asAna('PATCH', `/api/v1/applications/${created.body.application.id}`, {
      intents: { messageContent: true },
    });
    expect(intents.status).toBe(200);
    const installed = await asAna('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: (
        DiscordPermission.VIEW_CHANNEL |
        DiscordPermission.SEND_MESSAGES |
        DiscordPermission.READ_MESSAGE_HISTORY
      ).toString(),
    });
    expect(installed.status).toBe(201);

    await listener.subscribe(`guild:${server}`, `user:${luis.id}`);
    listener.on('message', (_channel: string, message: string) => {
      events.push(JSON.parse(message) as { event: string; data: unknown });
    });
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  it('a webhook’s images: proxy_url in its answer, and Discord’s CDNs never stored', async () => {
    const result = await hook(`${webhook.url}?wait=true`, {
      content: `deployed, <@${luis.id}>`,
      avatar_url: SERVICE.avatar,
      embeds: [
        {
          title: 'Deploy',
          author: { name: 'CI', icon_url: SERVICE.author },
          footer: { text: 'main', icon_url: SERVICE.footer },
          image: { url: SERVICE.image },
          thumbnail: { url: SERVICE.thumbnail },
        },
        {
          title: 'From a library',
          author: { name: 'x', icon_url: 'https://cdn.discordapp.com/avatars/1/abc.png' },
          image: { url: 'https://media.discordapp.net/attachments/1/2/a.png' },
        },
      ],
    });
    expect(result.status).toBe(200);
    messageId = String(fromAnyId(BigInt(String(result.body['id']))));
    const [first, second] = result.body['embeds'] as Record<string, Record<string, unknown>>[];
    expect(first?.['image']).toEqual({
      url: SERVICE.image,
      ...(expected(SERVICE.image) === undefined ? {} : { proxy_url: expected(SERVICE.image) }),
    });
    expect(first?.['author']?.['proxy_icon_url']).toBe(expected(SERVICE.author));
    expect(second).toEqual({ type: 'rich', title: 'From a library', author: { name: 'x' } });

    const [row] = await db
      .select({ richEmbeds: schema.messages.richEmbeds })
      .from(schema.messages)
      .where(eq(schema.messages.id, BigInt(messageId)))
      .limit(1);
    // What's stored is the service's URL, never an address of ours.
    expect(JSON.stringify(row?.richEmbeds)).not.toContain('proxy');
    expect(JSON.stringify(row?.richEmbeds)).not.toContain('discordapp');
  });

  it('/api/v1 and the MESSAGE_CREATE: proxyUrl, proxyIconUrl and the avatar in place', async () => {
    const message = await read(messageId);
    const [embed] = message?.richEmbeds ?? [];
    expect(embed?.image).toEqual({ url: SERVICE.image, proxyUrl: expected(SERVICE.image) });
    // (`toEqual` takes a missing field as `undefined`: with the proxy, the address is there.)
    if (PROXY_URL !== undefined) expect(embed?.image?.proxyUrl?.startsWith(PROXY_URL)).toBe(true);
    else expect(embed?.image).not.toHaveProperty('proxyUrl');
    expect(embed?.thumbnail?.proxyUrl).toBe(expected(SERVICE.thumbnail));
    expect(embed?.author?.proxyIconUrl).toBe(expected(SERVICE.author));
    expect(embed?.footer?.proxyIconUrl).toBe(expected(SERVICE.footer));
    expect(message?.webhook?.avatarUrl).toBe(expected(SERVICE.avatar) ?? SERVICE.avatar);

    await expect
      .poll(() =>
        events.find((e) => e.event === 'MESSAGE_CREATE' && (e.data as Message).id === messageId),
      )
      .toBeDefined();
    const created = events.find(
      (e) => e.event === 'MESSAGE_CREATE' && (e.data as Message).id === messageId,
    )?.data as Message;
    expect(created.richEmbeds?.[0]?.image?.proxyUrl).toBe(expected(SERVICE.image));
    expect(created.webhook?.avatarUrl).toBe(expected(SERVICE.avatar) ?? SERVICE.avatar);
  });

  it('the bell: the webhook’s avatar through the proxy too', async () => {
    const list = await asLuis<Notification[]>('GET', '/api/v1/users/@me/notifications');
    const mention = list.body.find((n) => n.messageId === messageId);
    expect(mention?.data.webhook?.avatarUrl).toBe(expected(SERVICE.avatar) ?? SERVICE.avatar);
  });

  it('link previews: their image through the proxy; one stored before the rule, dropped', async () => {
    const preview = (image: string): Embed => ({
      url: 'https://example.com/post',
      type: 'link',
      siteName: 'Example',
      title: 'A post',
      description: null,
      color: null,
      author: null,
      image: { url: image, width: 1200, height: 630, large: true },
      video: null,
    });
    // As if computed: the API computes and stores them the same way (link-previews/index.ts).
    await db
      .update(schema.messages)
      .set({
        embeds: [preview(SERVICE.image), preview('https://cdn.discordapp.com/attachments/1/a.png')],
        // And an embed stored before Discord's CDNs were dropped.
        richEmbeds: [{ title: 'Old', image: { url: 'https://cdn.discordapp.com/icons/1/a.png' } }],
      })
      .where(eq(schema.messages.id, BigInt(messageId)));
    const message = await read(messageId);
    expect(message?.embeds?.[0]?.image).toEqual({
      url: SERVICE.image,
      width: 1200,
      height: 630,
      large: true,
      ...(expected(SERVICE.image) === undefined ? {} : { proxyUrl: expected(SERVICE.image) }),
    });
    expect(message?.embeds?.[1]?.image).toBeNull();
    expect(message?.richEmbeds).toEqual([{ title: 'Old' }]);
  });

  it('/api/v10: proxy_url on the previews’ images', async () => {
    const response = await fetch(
      `${API}/api/v10/channels/${toCompatId(BigInt(general)).toString()}/messages/${toCompatId(BigInt(messageId)).toString()}`,
      { headers: { authorization: `Bot ${token}` } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { embeds: Record<string, Record<string, unknown>>[] };
    const [old, page, discord] = body.embeds;
    expect(old).toEqual({ type: 'rich', title: 'Old' });
    expect(page?.['image']).toEqual({
      url: SERVICE.image,
      width: 1200,
      height: 630,
      ...(expected(SERVICE.image) === undefined ? {} : { proxy_url: expected(SERVICE.image) }),
    });
    expect(discord).not.toHaveProperty('image');
    expect(discord).not.toHaveProperty('thumbnail');
  });
});
