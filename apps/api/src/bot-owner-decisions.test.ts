import { and, eq, isNull, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  ErrorCode,
  OWNER_BLOCKED_REASON,
  toCompatId,
  type CreatedApplication,
  type DecisionNotice,
  type DecisionNoticeContent,
  type Message,
} from '@klang/shared';
import { BOT_TOKEN_REVOKED_CHANNEL } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { accountStateKey } from './validity.js';
import { valkey } from './valkey.js';

/**
 * The 0.0.25 security review's follow-ups decided on 16 November 2026 (U20),
 * against the real API of the `.env`:
 *
 * - the owner's decisions reach their bots: a ban, a suspension or asking to delete the account
 *   suspends their applications (`owner_blocked`), lifting it lifts only those, a suspension
 *   that ran out is lifted when the bot comes back, and the owner's feature limits apply to the
 *   bot (`direct_messages`);
 * - removing a bot's messages, icon or name is a decision about its application: the notice
 *   goes to its owner, in their words, and they can appeal it;
 * - the reads of `/api/v10` have their own buckets, with Discord's headers.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const PASSWORD = 'a-long-enough-password';
const NOTE = 'Checked by the U20 tests';

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly email: string;
}

interface Answer<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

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
      username: `u${suffix}`,
      displayName: 'Owner tester',
      email: `u${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id, email: `u${suffix}@example.com` };
}

/** Signing in again with the password: a fresh session's cookie. */
async function signIn(user: User): Promise<User> {
  const response = await fetch(`${API}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: PASSWORD }),
  });
  if (!response.ok) throw new Error(`Could not sign in (HTTP ${String(response.status)}).`);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  return { ...user, cookie };
}

function as(user: { cookie: string }, origin: { origin: string } = WEB) {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...origin,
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

/** A request as a bot library sends it: `Authorization: Bot …`, no cookie, no origin. */
async function call<T = Json>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer<T>> {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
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
}

async function staffMember(role: 'moderator' | 'admin'): Promise<User> {
  const person = await createUser();
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

async function waitFor<T>(find: () => T | undefined, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = find();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('It did not arrive.');
}

async function applicationRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.applications)
    .where(eq(schema.applications.id, BigInt(id)))
    .limit(1);
  return row;
}

const BOT_PERMISSIONS =
  DiscordPermission.VIEW_CHANNEL |
  DiscordPermission.SEND_MESSAGES |
  DiscordPermission.READ_MESSAGE_HISTORY;

describe('the security review’s follow-ups (U20)', () => {
  let owner: User;
  let member: User;
  let moderator: User;
  let asOwner: ReturnType<typeof as>;
  let asMember: ReturnType<typeof as>;
  let panel: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let listener: Valkey;
  const revoked: string[] = [];

  /** An application of the owner's, installed in their server: its id, name and token. */
  async function newBot(name: string): Promise<{ id: string; name: string; token: string }> {
    const created = await asOwner<CreatedApplication>('POST', '/api/v1/applications', {
      name,
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    const installed = await asOwner('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: BOT_PERMISSIONS.toString(),
    });
    expect(installed.status).toBe(201);
    return { id: created.body.application.id, name, token: created.body.token };
  }

  async function clearLimits(): Promise<void> {
    const keys = await valkey.keys('rl:bot-*');
    if (keys.length > 0) await valkey.del(...keys);
  }

  beforeAll(async () => {
    [owner, member, moderator] = await Promise.all([
      createUser(),
      createUser(),
      staffMember('moderator'),
    ]);
    asOwner = as(owner);
    asMember = as(member);
    panel = as(moderator, ADMIN);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(owner.id) })
      .onConflictDoNothing();
    const guild = await asOwner<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Owner’s bots' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await asOwner<{ code: string }>(
      'POST',
      `/api/v1/channels/${general}/invites`,
      {},
    );
    expect((await asMember('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);

    listener = new Valkey(process.env['VALKEY_URL'] ?? '');
    listener.on('message', (channel: string, raw: string) => {
      if (channel !== BOT_TOKEN_REVOKED_CHANNEL) return;
      revoked.push((JSON.parse(raw) as { applicationId: string }).applicationId);
    });
    await listener.subscribe(BOT_TOKEN_REVOKED_CHANNEL);
  }, 60_000);

  beforeEach(clearLimits);

  /**
   * Whatever a test left on the owner (a ban or a limit it couldn't lift because it failed
   * halfway) goes, so each test stands on its own.
   */
  afterEach(async () => {
    await db
      .update(schema.platformSanctions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(schema.platformSanctions.userId, BigInt(owner.id)),
          isNull(schema.platformSanctions.revokedAt),
        ),
      );
    await valkey.del(accountStateKey(BigInt(owner.id)));
  });

  afterAll(async () => {
    await clearLimits();
    await listener.quit();
    await sql.end();
    valkey.disconnect();
  });

  describe('the owner’s decisions reach their bots', () => {
    it('a ban of the owner suspends their bots (owner_blocked) and lifting it lifts only those', async () => {
      const free = await newBot('Ownerbot');
      const staffs = await newBot('Staffbot');
      expect((await call(free.token, 'GET', '/users/@me')).status).toBe(200);
      // The staff's own suspension of the second one, before: it has to survive the owner's.
      const suspended = await panel('POST', `/api/admin/v1/applications/${staffs.id}/suspend`, {
        reasonCode: 'spam',
        internalNote: NOTE,
      });
      expect(suspended.status).toBe(200);

      const before = revoked.length;
      const ban = await panel<{ id: string }>('POST', '/api/admin/v1/sanctions', {
        type: 'ban',
        userId: owner.id,
        reasonCode: 'spam',
        internalNote: NOTE,
      });
      expect(ban.status).toBe(201);
      // Its token stopped at once: the bot gateways close with 4004, the REST answers 401.
      await waitFor(() => revoked.slice(before).find((id) => id === free.id));
      expect(revoked.slice(before)).not.toContain(staffs.id);
      expect(await applicationRow(free.id)).toMatchObject({
        suspensionReason: OWNER_BLOCKED_REASON,
      });
      expect((await applicationRow(staffs.id))?.suspensionReason).toBe('spam');
      expect((await call(free.token, 'GET', '/users/@me')).status).toBe(401);
      // Moderating through the API (U19) too: banning someone is a 401, not even a 403.
      expect(
        (await call(free.token, 'PUT', `/guilds/${server}/bans/${compat(member.id)}`, {})).status,
      ).toBe(401);
      // The staff's panel says why.
      const shown = await panel<{ suspension: { reason: string } | null }>(
        'GET',
        `/api/admin/v1/applications/${free.id}`,
      );
      expect(shown.body.suspension?.reason).toBe(OWNER_BLOCKED_REASON);
      // "Reactivate" isn't for this one: lifting the owner's decision is.
      const reactivate = await panel('POST', `/api/admin/v1/applications/${free.id}/unsuspend`, {
        reason: NOTE,
      });
      expect(reactivate.status).toBe(400);

      const lifted = await panel('POST', `/api/admin/v1/sanctions/${ban.body.id}/revoke`, {
        reason: NOTE,
      });
      expect(lifted.status).toBe(204);
      expect(await applicationRow(free.id)).toMatchObject({
        suspendedAt: null,
        suspensionReason: null,
      });
      // The staff's own stays.
      expect((await applicationRow(staffs.id))?.suspensionReason).toBe('spam');
      // The same token works again.
      expect((await call(free.token, 'GET', '/users/@me')).status).toBe(200);
      expect((await call(staffs.token, 'GET', '/users/@me')).status).toBe(401);
    }, 30_000);

    it('the token’s cache in Valkey carries its owner and still answers without Postgres', async () => {
      const bot = await newBot('Cachebot');
      expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(200);
      const [entry] = await valkey.keys(`bot-token:*`).then(async (keys) => {
        const values = await Promise.all(keys.map((key) => valkey.get(key)));
        return values.filter((value) => value?.includes(`"applicationId":"${bot.id}"`));
      });
      expect(JSON.parse(entry ?? '{}')).toMatchObject({ ownerId: owner.id });
      // This process forgets it (the notice alone, without touching the epoch) and Postgres
      // changes behind its back: an answer means it came from Valkey's entry.
      await valkey.publish(BOT_TOKEN_REVOKED_CHANNEL, JSON.stringify({ applicationId: bot.id }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      await db
        .update(schema.applications)
        .set({ suspendedAt: new Date(), suspensionReason: 'spam' })
        .where(eq(schema.applications.id, BigInt(bot.id)));
      try {
        expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(200);
      } finally {
        await db
          .update(schema.applications)
          .set({ suspendedAt: null, suspensionReason: null })
          .where(eq(schema.applications.id, BigInt(bot.id)));
      }
    });

    it('a suspension that ran out lifts the bot when it comes back, without any job', async () => {
      const bot = await newBot('Expirybot');
      const suspension = await panel<{ id: string }>('POST', '/api/admin/v1/sanctions', {
        type: 'suspension',
        userId: owner.id,
        reasonCode: 'spam',
        internalNote: NOTE,
        durationHours: 1,
      });
      expect(suspension.status).toBe(201);
      expect((await applicationRow(bot.id))?.suspensionReason).toBe(OWNER_BLOCKED_REASON);
      expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(401);

      // The hour goes by.
      await db
        .update(schema.platformSanctions)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.platformSanctions.id, BigInt(suspension.body.id)));
      await valkey.del(accountStateKey(BigInt(owner.id)));
      expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(200);
      expect(await applicationRow(bot.id)).toMatchObject({
        suspendedAt: null,
        suspensionReason: null,
      });
    }, 30_000);

    it('asking to delete the account stops their bots; cancelling it starts them again', async () => {
      // Someone without servers of their own (with people, they couldn't ask), and a bot
      // that isn't installed anywhere.
      const leaver = await createUser();
      await db
        .insert(schema.botDevelopers)
        .values({ userId: BigInt(leaver.id) })
        .onConflictDoNothing();
      const created = await as(leaver)<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Leavingbot',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(created.status).toBe(201);
      const bot = { id: created.body.application.id, token: created.body.token };
      expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(200);

      const before = revoked.length;
      const requested = await as(leaver)('POST', '/api/v1/users/@me/deletion', {
        password: PASSWORD,
      });
      expect(requested.status).toBe(200);
      await waitFor(() => revoked.slice(before).find((id) => id === bot.id));
      expect((await applicationRow(bot.id))?.suspensionReason).toBe(OWNER_BLOCKED_REASON);
      expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(401);

      // Asking closed every session: they sign in again to cancel it.
      const back = await signIn(leaver);
      const cancelled = await as(back)('DELETE', '/api/v1/users/@me/deletion');
      expect(cancelled.status).toBe(204);
      expect((await applicationRow(bot.id))?.suspendedAt).toBeNull();
      expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(200);
    }, 30_000);

    it('the owner’s DM limit is their bot’s too', async () => {
      const bot = await newBot('Dmbot');
      const open = () =>
        call(bot.token, 'POST', '/users/@me/channels', { recipient_id: compat(member.id) });
      const limit = await panel<{ id: string }>('POST', '/api/admin/v1/sanctions', {
        type: 'feature_limit',
        userId: owner.id,
        reasonCode: 'spam',
        internalNote: NOTE,
        durationHours: 24,
        limits: ['direct_messages'],
      });
      expect(limit.status).toBe(201);
      const refused = await open();
      expect(refused.status).toBe(403);
      // The bot keeps working everywhere else.
      expect((await call(bot.token, 'GET', '/users/@me')).status).toBe(200);
      expect(
        (await call(bot.token, 'POST', `/channels/${general}/messages`, { content: 'hi' })).status,
      ).toBe(200);

      await panel('POST', `/api/admin/v1/sanctions/${limit.body.id}/revoke`, { reason: NOTE });
      expect((await open()).status).toBe(200);
    }, 30_000);
  });

  describe('removing a bot’s content tells its owner', () => {
    async function ownerDecision(id: string): Promise<DecisionNotice> {
      const mine = await asOwner<{ items: DecisionNotice[] }>('GET', '/api/v1/users/@me/decisions');
      const found = mine.body.items.find((item) => item.id === id);
      if (found === undefined) throw new Error('The owner did not get the decision.');
      return found;
    }

    it('its messages: the decision is about the application, and its owner can appeal it', async () => {
      const bot = await newBot('Chatty');
      const sent = await call<{ id: string }>(bot.token, 'POST', `/channels/${general}/messages`, {
        content: 'Buy cheap followers',
      });
      expect(sent.status).toBe(200);
      const [message] = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.channelId, BigInt(general)),
            eq(schema.messages.authorId, BigInt(bot.id)),
          ),
        )
        .limit(1);
      expect(message).toBeDefined();

      // The preview already shows what its owner will get.
      const preview = await panel<{ recipient: DecisionNoticeContent }>(
        'POST',
        '/api/admin/v1/sanctions/preview',
        {
          type: 'content_removal',
          userId: bot.id,
          messageIds: [String(message?.id)],
          reasonCode: 'spam',
        },
      );
      expect(preview.status).toBe(200);
      expect(preview.body.recipient.title).toContain('Chatty');

      const removed = await panel<{ decision: string }>(
        'POST',
        `/api/admin/v1/messages/${String(message?.id)}/remove`,
        { reasonCode: 'spam', internalNote: NOTE },
      );
      expect(removed.status).toBe(201);
      const [row] = await db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(removed.body.decision)))
        .limit(1);
      expect(row).toMatchObject({
        userId: BigInt(bot.id),
        noticeRecipientId: BigInt(owner.id),
        type: 'content_removal',
      });
      const notice = await ownerDecision(removed.body.decision);
      expect(notice.notice?.title).toBe(
        'We’ve removed a message from the bot of your application Chatty',
      );
      const facts = notice.notice?.sections.find((section) => section.key === 'facts');
      expect(facts?.text).toContain('its bot wrote');

      const appeal = await asOwner(
        'POST',
        `/api/v1/users/@me/decisions/${removed.body.decision}/appeal`,
        { text: 'It was a test of the bot, not spam.' },
      );
      expect(appeal.status).toBe(204);
      expect((await ownerDecision(removed.body.decision)).appealed).toBe(true);
    }, 30_000);

    it('its icon and its name: the notice names the application', async () => {
      const bot = await newBot('Shiny');
      // An avatar as the icon would leave it (the upload itself is U5's test).
      await db
        .update(schema.users)
        .set({ avatarUrl: 'https://cdn.example.com/app-icons/x.png', displayName: 'Shiny star' })
        .where(eq(schema.users.id, BigInt(bot.id)));
      const avatar = await panel<{ decision: string }>(
        'POST',
        `/api/admin/v1/users/${bot.id}/avatar/remove`,
        { reasonCode: 'spam', internalNote: NOTE },
      );
      expect(avatar.status).toBe(201);
      expect((await ownerDecision(avatar.body.decision)).notice?.title).toBe(
        'We’ve removed the icon of your application Shiny',
      );
      const name = await panel<{ decision: string }>(
        'POST',
        `/api/admin/v1/users/${bot.id}/display-name/remove`,
        { reasonCode: 'spam', internalNote: NOTE },
      );
      expect(name.status).toBe(201);
      const notice = await ownerDecision(name.body.decision);
      expect(notice.notice?.title).toBe('We’ve reset the name of your application Shiny');
      expect(notice.notice?.sections.find((s) => s.key === 'effects')?.text).toContain(
        'Your application and its bot work as usual',
      );
    }, 30_000);

    it('the person’s own content still tells the person', async () => {
      const sent = await asMember<Message>('POST', `/api/v1/channels/${general}/messages`, {
        content: 'cheap followers here',
      });
      const removed = await panel<{ decision: string }>(
        'POST',
        `/api/admin/v1/messages/${sent.body.id}/remove`,
        { reasonCode: 'spam', internalNote: NOTE },
      );
      expect(removed.status).toBe(201);
      const [row] = await db
        .select({ recipient: schema.platformSanctions.noticeRecipientId })
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(removed.body.decision)))
        .limit(1);
      expect(row?.recipient).toBe(BigInt(member.id));
    });
  });

  describe('the reads’ buckets', () => {
    it('the member list: 10 every 10 s per bot, told with Discord’s headers, then 429', async () => {
      const bot = await newBot('Reader');
      const patched = await asOwner('PATCH', `/api/v1/applications/${bot.id}`, {
        intents: { guildMembers: true },
      });
      expect(patched.status).toBe(200);
      const first = await call(bot.token, 'GET', `/guilds/${server}/members?limit=10`);
      expect(first.status).toBe(200);
      expect(first.headers.get('x-ratelimit-limit')).toBe('10');
      expect(first.headers.get('x-ratelimit-remaining')).toBe('9');
      expect(first.headers.get('x-ratelimit-bucket')).toMatch(/^[0-9a-f]{32}$/);
      for (let i = 1; i < 10; i++) {
        expect((await call(bot.token, 'GET', `/guilds/${server}/members`)).status).toBe(200);
      }
      const over = await call<{ retry_after: number; global: boolean }>(
        bot.token,
        'GET',
        `/guilds/${server}/members`,
      );
      expect(over.status).toBe(429);
      expect(over.headers.get('x-ratelimit-scope')).toBe('user');
      expect(over.body.global).toBe(false);
      expect(over.body.retry_after).toBeGreaterThan(0);
      // Another server is the same bucket: what it protects is Postgres, per bot.
      const other = await asOwner<{ id: string }>('POST', '/api/v1/guilds', { name: 'Other' });
      expect((await call(bot.token, 'GET', `/guilds/${other.body.id}/members`)).status).toBe(429);
    }, 30_000);

    it('the ban list (U19) has its own: 10 every 10 s per bot', async () => {
      const bot = await newBot('Banreader');
      for (let i = 0; i < 10; i++) {
        // Without BAN_MEMBERS it's a 403, after spending the bucket.
        expect((await call(bot.token, 'GET', `/guilds/${server}/bans`)).status).toBe(403);
      }
      const over = await call(bot.token, 'GET', `/guilds/${server}/bans`);
      expect(over.status).toBe(429);
      expect(over.headers.get('x-ratelimit-scope')).toBe('user');
    });

    it('messages, a message, channels, roles and users have theirs', async () => {
      const bot = await newBot('Pager');
      const sent = await call<{ id: string }>(bot.token, 'POST', `/channels/${general}/messages`, {
        content: 'one',
      });
      const buckets = new Set<string>();
      for (const path of [
        `/channels/${general}/messages`,
        `/channels/${general}/messages/${sent.body.id}`,
        `/guilds/${server}/channels`,
        `/guilds/${server}/roles`,
        `/users/${compat(member.id)}`,
      ]) {
        const answer = await call(bot.token, 'GET', path);
        expect(answer.status, path).toBe(200);
        expect(answer.headers.get('x-ratelimit-limit'), path).not.toBeNull();
        buckets.add(answer.headers.get('x-ratelimit-bucket') ?? '');
      }
      // Channels and roles share one; the rest, each its own.
      expect(buckets.size).toBe(4);
      for (let i = 1; i < 10; i++) {
        expect((await call(bot.token, 'GET', `/channels/${general}/messages`)).status).toBe(200);
      }
      const over = await call(bot.token, 'GET', `/channels/${general}/messages`);
      expect(over.status).toBe(429);
      expect(over.headers.get('x-ratelimit-scope')).toBe('user');
      expect(ErrorCode.RATE_LIMITED).toBeTypeOf('number');
    }, 30_000);
  });
});
