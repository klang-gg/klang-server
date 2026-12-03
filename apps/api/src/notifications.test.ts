import { GatewayEvent } from '@klang/protocol';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The notification bell and what's already read (docs/02, notifications), against the real
 * API (the stack has to be running). A mention's notification is written after replying to
 * the send, and whoever has the channel open marks it as read as soon as the message reaches
 * them: if that read goes first, the notification has to be born read. And "Mark all as read"
 * notifies your sessions even if none was left, so that none of them is left with an
 * unbalanced count.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const ORIGIN = { origin: WEB, 'content-type': 'application/json' };
/** The highest snowflake: "I've read everything that reaches this channel". */
const UP_TO_THE_END = '9223372036854775807';

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface Notification {
  readonly id: string;
  readonly type: string;
  readonly messageId: string | null;
  readonly read: boolean;
  readonly data: { readonly excerpt?: string };
}

async function createUser(registered = false): Promise<User> {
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
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username: `c${suffix}`,
        displayName: 'Campanera',
        email: `c${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!registration.ok) {
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
    }
  }
  return { cookie, id: me.id };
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
      body: text === '' ? null : (JSON.parse(text) as unknown),
    };
  };
}

/** That message's notification, once it shows up: it's written after replying to the send. */
async function notificationFor(user: User, messageId: string): Promise<Notification> {
  for (let i = 0; i < 40; i++) {
    const list = (await actingAs(user)('GET', '/api/v1/users/@me/notifications'))
      .body as Notification[];
    const theirs = list.find((n) => n.messageId === messageId);
    if (theirs) return theirs;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('The notification did not arrive.');
}

describe('the notification bell and what’s already read', () => {
  let ana: User;
  let asAna: ReturnType<typeof actingAs>;
  let channel: string;
  let code: string;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: { channel: string; event: string; data: unknown }[] = [];

  async function joins(): Promise<User> {
    const person = await createUser();
    expect((await actingAs(person)('POST', `/api/v1/invites/${code}`)).status).toBe(200);
    return person;
  }

  async function mention(person: User): Promise<string> {
    const sent = await asAna('POST', `/api/v1/channels/${channel}/messages`, {
      content: `<@${person.id}> mira esto`,
    });
    expect(sent.status).toBe(201);
    return (sent.body as { id: string }).id;
  }

  beforeAll(async () => {
    ana = await createUser(true);
    asAna = actingAs(ana);
    const created = await asAna('POST', '/api/v1/guilds', { name: 'Campana' });
    channel = (created.body as { systemChannelId: string }).systemChannelId;
    const invite = await asAna('POST', `/api/v1/channels/${channel}/invites`, {});
    code = (invite.body as { code: string }).code;
    listener.on('message', (fromChannel: string, message: string) => {
      const { event, data } = JSON.parse(message) as { event: string; data: unknown };
      events.push({ channel: fromChannel, event, data });
    });
  }, 30_000);

  afterAll(() => {
    listener.disconnect();
  });

  it('a mention of something you have already read is born read', async () => {
    const luis = await joins();
    // They have the channel open: their read arrives before the notification.
    const read = await actingAs(luis)('PUT', `/api/v1/channels/${channel}/read-state`, {
      messageId: UP_TO_THE_END,
    });
    expect(read.status).toBe(204);

    const message = await mention(luis);
    expect((await notificationFor(luis, message)).read).toBe(true);
  }, 30_000);

  it('without having read it, it is born unread, and reading the channel marks it', async () => {
    const eva = await joins();
    const message = await mention(eva);
    expect((await notificationFor(eva, message)).read).toBe(false);

    await actingAs(eva)('PUT', `/api/v1/channels/${channel}/read-state`, { messageId: message });
    expect((await notificationFor(eva, message)).read).toBe(true);
  }, 30_000);

  it('"Mark all as read" notifies your sessions even if none are left', async () => {
    const leo = await joins();
    await listener.subscribe(`user:${leo.id}`);
    const asLeo = actingAs(leo);

    // With one unread and with none: both times the "all" notice arrives.
    const message = await mention(leo);
    await notificationFor(leo, message);
    for (let round = 0; round < 2; round++) {
      const before = events.length;
      expect((await asLeo('POST', '/api/v1/users/@me/notifications/read', {})).status).toBe(204);
      let notice: (typeof events)[number] | undefined;
      for (let i = 0; i < 40 && !notice; i++) {
        notice = events
          .slice(before)
          .find(
            (e) => e.channel === `user:${leo.id}` && e.event === GatewayEvent.NOTIFICATIONS_READ,
          );
        if (!notice) await new Promise((r) => setTimeout(r, 50));
      }
      expect(notice?.data).toEqual({ ids: null });
    }
    expect((await notificationFor(leo, message)).read).toBe(true);
  }, 30_000);

  it('the excerpt follows the message: rewritten when edited, gone when deleted', async () => {
    const mia = await joins();
    const message = await mention(mia);
    expect((await notificationFor(mia, message)).data.excerpt).toContain('mira esto');

    const edited = await asAna('PATCH', `/api/v1/channels/${channel}/messages/${message}`, {
      content: `<@${mia.id}> otra cosa`,
    });
    expect(edited.status).toBe(200);
    let excerpt: string | undefined;
    for (let i = 0; i < 40; i++) {
      excerpt = (await notificationFor(mia, message)).data.excerpt;
      if (excerpt?.includes('otra cosa') === true) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(excerpt).toContain('otra cosa');

    // Deleted: the text leaves the bell (and the GDPR export, which reads the same rows).
    expect((await asAna('DELETE', `/api/v1/channels/${channel}/messages/${message}`)).status).toBe(
      204,
    );
    const after = await notificationFor(mia, message);
    expect(after.data.excerpt).toBeUndefined();
    expect(JSON.stringify(after.data)).not.toContain('otra cosa');
  }, 30_000);
});
