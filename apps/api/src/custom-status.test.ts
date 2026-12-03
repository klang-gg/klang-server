import { and, eq, isNull, schema } from '@klang/db';
import { ErrorCode, generate, type PublicUser } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * The global profile of Klang 0.0.28 (docs/07, U2) against the real API (the one in `.env`):
 * pronouns (P2), the two-colour theme with its plan check (P4, docs/15), the links (P5) and the
 * custom status (P1) with its emoji rule and its expiry. Needs the infrastructure and the API.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface PublishedEvent {
  readonly channel: string;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

interface ErrorBody {
  readonly code: number;
  readonly details?: Record<string, unknown>;
}

async function createUser(name: string): Promise<User> {
  const signup = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signup.ok) throw new Error(`Could not create the user (HTTP ${String(signup.status)}).`);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const username = `cs${suffix}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: name,
      email: `${username}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  const me = (await claim.json()) as PublicUser;
  return { cookie, id: me.id, username };
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in profile.test
async function request<T>(user: User, method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

describe('the global profile and the custom status (0.0.28)', () => {
  let ana: User;
  let luis: User;
  let guild: string;
  let emojiId: bigint;
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  const events: PublishedEvent[] = [];

  async function waitFor(condition: (event: PublishedEvent) => boolean): Promise<PublishedEvent> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const found = events.find(condition);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error('The expected event has not arrived.');
  }

  async function grantPlus(userId: string): Promise<void> {
    await db.insert(schema.planGrants).values({
      id: generate(),
      userId: BigInt(userId),
      plan: 'plus',
      reason: 'custom-status.test',
      createdBy: BigInt(userId),
    });
  }

  async function endPlan(userId: string): Promise<void> {
    await db
      .update(schema.planGrants)
      .set({ endedAt: new Date() })
      .where(and(eq(schema.planGrants.userId, BigInt(userId)), isNull(schema.planGrants.endedAt)));
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser('Ana'), createUser('Luis')]);
    const created = await request<{ id: string }>(ana, 'POST', '/api/v1/guilds', {
      name: 'Ana’s',
    });
    guild = created.body.id;
    // An emoji of Ana's server, written straight in: the upload isn't what's tested here.
    emojiId = generate();
    await db.insert(schema.guildEmojis).values({
      id: emojiId,
      guildId: BigInt(guild),
      name: 'party_ana',
      animated: true,
      userId: BigInt(ana.id),
    });

    listener.on('message', (channel: string, message: string) => {
      events.push({ channel, ...(JSON.parse(message) as Omit<PublishedEvent, 'channel'>) });
    });
    await listener.subscribe(`guild:${guild}`, `user:${ana.id}`);
  }, 30_000);

  afterAll(async () => {
    await db.delete(schema.guildEmojis).where(eq(schema.guildEmojis.id, emojiId));
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  it('pronouns and links: saved, validated and sent to whoever sees the profile', async () => {
    events.length = 0;
    const saved = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      pronouns: '  she/her  ',
      profileLinks: [
        { url: 'https://ana.example.com/blog', label: 'Blog' },
        { url: 'https://example.org', label: '' },
      ],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.pronouns).toBe('she/her');
    expect(saved.body.profileLinks).toEqual([
      { url: 'https://ana.example.com/blog', label: 'Blog' },
      { url: 'https://example.org', label: null },
    ]);
    expect(saved.body.profileColors).toBeNull();

    const toTheServer = await waitFor(
      (event) =>
        event.channel === `guild:${guild}` &&
        event.event === 'USER_PROFILE_UPDATE' &&
        event.data['pronouns'] === 'she/her',
    );
    expect(toTheServer.data['profileLinks']).toHaveLength(2);
    // The custom status never travels in the profile.
    expect(Object.keys(toTheServer.data)).not.toContain('customStatus');

    // Not https, more than three, a password inside, too long, or two lines: 400, nothing saved.
    for (const profileLinks of [
      [{ url: 'http://example.com' }],
      [{ url: 'javascript:alert(1)' }],
      [{ url: 'https://user:pass@example.com' }],
      [{ url: `https://example.com/${'a'.repeat(260)}` }],
      [{ url: 'https://localhost' }],
      [{ url: 'https://example.com', label: 'a'.repeat(33) }],
      Array.from({ length: 4 }, (_, i) => ({ url: `https://example.com/${String(i)}` })),
    ]) {
      const refused = await request<ErrorBody>(ana, 'PATCH', '/api/v1/users/@me', {
        profileLinks,
      });
      expect(refused.status, JSON.stringify(profileLinks).slice(0, 80)).toBe(400);
    }
    const long = await request<ErrorBody>(ana, 'PATCH', '/api/v1/users/@me', {
      pronouns: 'x'.repeat(41),
    });
    expect(long.status).toBe(400);

    // Removing: an empty text is none, an empty list no links.
    const removed = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      pronouns: '',
      profileLinks: [],
    });
    expect(removed.body.pronouns).toBeNull();
    expect(removed.body.profileLinks).toEqual([]);
  });

  it('P4: the two colours are refused without a plan, even if the client says it has one', async () => {
    const refused = await request<ErrorBody>(ana, 'PATCH', '/api/v1/users/@me', {
      profileColors: [0x5865f2, 0xeb459e],
      // What a modified client would add: it doesn't count.
      plan: 'pro',
      subscription: { plan: 'pro', status: 'active' },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);
    expect(refused.body.details).toHaveProperty('profileColors');
    const [row] = await db
      .select({ profileColors: schema.users.profileColors })
      .from(schema.users)
      .where(eq(schema.users.id, BigInt(ana.id)));
    expect(row?.profileColors).toBeNull();

    // With Plus, yes; and it travels to whoever sees her.
    await grantPlus(ana.id);
    events.length = 0;
    const saved = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      profileColors: [0x5865f2, 0xeb459e],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.profileColors).toEqual([0x5865f2, 0xeb459e]);
    await waitFor(
      (event) =>
        event.channel === `guild:${guild}` &&
        event.event === 'USER_PROFILE_UPDATE' &&
        JSON.stringify(event.data['profileColors']) === JSON.stringify([0x5865f2, 0xeb459e]),
    );

    // The plan ends: it stays (Q2), the same pair can be sent again, but not a new one.
    await endPlan(ana.id);
    const same = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      profileColors: [0x5865f2, 0xeb459e],
      bio: 'Still here',
    });
    expect(same.status).toBe(200);
    expect(same.body.profileColors).toEqual([0x5865f2, 0xeb459e]);
    const changed = await request<ErrorBody>(ana, 'PATCH', '/api/v1/users/@me', {
      profileColors: [0x000000, 0xffffff],
    });
    expect(changed.status).toBe(403);
    expect(changed.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    // Removing it, always.
    const removed = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      profileColors: null,
    });
    expect(removed.status).toBe(200);
    expect(removed.body.profileColors).toBeNull();

    // Out of range or not two: 400.
    for (const profileColors of [[0x1000000, 0], [1], [1, 2, 3]]) {
      const bad = await request<ErrorBody>(ana, 'PATCH', '/api/v1/users/@me', { profileColors });
      expect(bad.status).toBe(400);
    }
  });

  it('a custom status with a Unicode emoji, only to herself and with its expiry', async () => {
    events.length = 0;
    const before = Date.now();
    const set = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      customStatus: { text: 'On holiday', emoji: { name: '🏖️' }, expiresIn: '30m' },
    });
    expect(set.status).toBe(200);
    expect(set.body.customStatus).toMatchObject({ text: 'On holiday', emoji: { name: '🏖️' } });
    const expiresAt = Date.parse(set.body.customStatus?.expiresAt ?? '');
    expect(expiresAt).toBeGreaterThanOrEqual(before + 30 * 60_000 - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 30 * 60_000 + 1000);

    // Her USER_UPDATE carries it; the profile isn't announced (it isn't profile).
    const hers = await waitFor(
      (event) =>
        event.channel === `user:${ana.id}` &&
        event.event === 'USER_UPDATE' &&
        (event.data['customStatus'] as { text?: string } | null)?.text === 'On holiday',
    );
    expect(hers.data['id']).toBe(ana.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events.filter((event) => event.event === 'USER_PROFILE_UPDATE')).toHaveLength(0);

    // "Today" ends at the next midnight of her zone.
    const today = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      customStatus: { text: 'Today only', expiresIn: 'today', timeZone: 'Asia/Tokyo' },
    });
    const midnight = new Date(today.body.customStatus?.expiresAt ?? '');
    const inTokyo = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Tokyo',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(midnight);
    expect(inTokyo).toBe('00:00');
    expect(midnight.getTime() - Date.now()).toBeLessThanOrEqual(24 * 60 * 60_000);

    // Never: no expiry.
    const never = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      customStatus: { emoji: { name: '🎧' }, expiresIn: 'never' },
    });
    expect(never.body.customStatus).toEqual({
      text: null,
      emoji: { name: '🎧' },
      expiresAt: null,
    });

    // Nothing at all, two emoji, a made-up zone, a newline: 400.
    for (const customStatus of [
      { expiresIn: 'never' },
      { text: '   ', expiresIn: '1h' },
      { emoji: { name: '🎧🎧' }, expiresIn: '1h' },
      { emoji: { name: 'abc' }, expiresIn: '1h' },
      { text: 'Hi', expiresIn: 'today', timeZone: 'Mars/Olympus' },
      { text: 'two\nlines', expiresIn: '1h' },
      { text: 'x'.repeat(129), expiresIn: '1h' },
      { text: 'Hi', expiresIn: '2d' },
    ]) {
      const bad = await request<ErrorBody>(ana, 'PATCH', '/api/v1/users/@me', { customStatus });
      expect(bad.status, JSON.stringify(customStatus)).toBe(400);
    }

    // Removing it.
    const removed = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      customStatus: null,
    });
    expect(removed.status).toBe(200);
    expect(removed.body.customStatus).toBeNull();
  });

  it('a server emoji only if she can use it, with its real name', async () => {
    // Ana is in the emoji's server: yes, with the stored name and "animated", whatever she sends.
    const hers = await request<PublicUser>(ana, 'PATCH', '/api/v1/users/@me', {
      customStatus: {
        text: 'Party',
        emoji: { id: emojiId.toString(), name: 'renamed' },
        expiresIn: '1h',
      },
    });
    expect(hers.status).toBe(200);
    expect(hers.body.customStatus?.emoji).toEqual({
      id: emojiId.toString(),
      name: 'party_ana',
      animated: true,
    });

    // Luis isn't in it: refused, like a reaction.
    const his = await request<ErrorBody>(luis, 'PATCH', '/api/v1/users/@me', {
      customStatus: { emoji: { id: emojiId.toString(), name: 'party_ana' }, expiresIn: '1h' },
    });
    expect(his.status).toBe(404);
    expect(his.body.code).toBe(ErrorCode.UNKNOWN_EMOJI);
    const [row] = await db
      .select({ text: schema.users.customStatusText, emoji: schema.users.customStatusEmoji })
      .from(schema.users)
      .where(eq(schema.users.id, BigInt(luis.id)));
    expect(row).toEqual({ text: null, emoji: null });
  });

  it('one already expired isn’t read back, and nobody else gets it in her copy', async () => {
    await db
      .update(schema.users)
      .set({
        customStatusText: 'Old',
        customStatusEmoji: null,
        customStatusExpiresAt: new Date(Date.now() - 1000),
      })
      .where(eq(schema.users.id, BigInt(ana.id)));
    const me = await request<PublicUser>(ana, 'GET', '/api/v1/users/@me');
    expect(me.body.customStatus).toBeNull();

    await db
      .update(schema.users)
      .set({ customStatusExpiresAt: null })
      .where(eq(schema.users.id, BigInt(ana.id)));
    // Luis sees Ana as a member of nothing here: what counts is that her public copy (the one
    // in a members page or a message) never carries it. A friend request gives him her copy.
    const sent = await request(luis, 'POST', '/api/v1/users/@me/relationships', {
      username: ana.username,
    });
    expect(sent.status).toBeLessThan(300);
    const list = await request<{ user: PublicUser }[]>(
      luis,
      'GET',
      '/api/v1/users/@me/relationships',
    );
    const anaForLuis = list.body.find((relationship) => relationship.user.id === ana.id);
    expect(anaForLuis).toBeDefined();
    expect(Object.keys(anaForLuis?.user ?? {})).not.toContain('customStatus');
    expect(anaForLuis?.user).toHaveProperty('pronouns');
  });

  it('setting it has its own rate limit', async () => {
    let limited = false;
    for (let i = 0; i < 12 && !limited; i++) {
      const response = await request<ErrorBody>(luis, 'PATCH', '/api/v1/users/@me', {
        customStatus: { text: `Try ${String(i)}`, expiresIn: '1h' },
      });
      limited = response.status === 429;
    }
    expect(limited).toBe(true);
    // The profile alone doesn't spend it.
    const profile = await request(luis, 'PATCH', '/api/v1/users/@me', { pronouns: 'he/him' });
    expect(profile.status).toBe(200);
  });
});
