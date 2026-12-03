import { inArray, schema } from '@klang/db';
import { ErrorCode, generate, type Bucket, type RichEmbed } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { messageTextForAutomod } from './automod/check.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { logger } from './logger.js';
import { narrowMentions, type Mentions } from './mentions.js';
import {
  accessAs,
  planHolderOf,
  type Actor,
  type BotActor,
  type ServiceContext,
} from './services/actor.js';
import {
  addOwnReactionAs,
  deleteMessageAs,
  editMessageAs,
  getMessageAs,
  listMessagesAs,
  removeOwnReactionAs,
  sendMessageAs,
  triggerTypingAs,
} from './services/messages.js';

/**
 * The message services with an explicit actor (docs/12, 12.2; docs/02, domain services).
 * `/api/v1` is covered by its usual tests, which go through these same functions; here, what
 * only a bot actor does (the one `/api/v10` will pass), called in this process: the
 * verification level doesn't apply to it, `allowed_mentions` narrows its mentions, and the
 * buckets and waits go through the route's context.
 *
 * Needs the infrastructure and the API running (the one in `.env`): the server and the person
 * are set up through it, and the bot user is written by hand (its installation is another
 * unit's).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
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
  if (registered) {
    const username = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username,
        displayName: 'Services',
        email: `${username}@example.com`,
        password: 'a-long-enough-password',
      }),
    });
    if (!registration.ok) {
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
    }
  }
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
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
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

/** A context that writes down what the service asks of the route, and never limits. */
function recordingContext() {
  const buckets: string[] = [];
  const waits: number[] = [];
  const ctx: ServiceContext = {
    log: logger,
    rateLimit: (bucket: Bucket, subject: string) => {
      buckets.push(`${bucket.name} ${subject}`);
      return Promise.resolve();
    },
    retryAfter: (seconds) => {
      waits.push(seconds);
    },
  };
  return { ctx, buckets, waits };
}

async function apiErrorCode(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
  throw new Error('It did not fail.');
}

const createdGuilds: bigint[] = [];
const createdUsers: bigint[] = [];

afterAll(async () => {
  if (createdGuilds.length > 0) {
    await db.delete(schema.guilds).where(inArray(schema.guilds.id, createdGuilds));
  }
  if (createdUsers.length > 0) {
    await db.delete(schema.users).where(inArray(schema.users.id, createdUsers));
  }
});

describe('message services with a bot actor', () => {
  let ana: User;
  let luis: User;
  let general: string;
  let slow: string;
  let bot: BotActor;

  beforeAll(async () => {
    ana = await createUser(true);
    luis = await createUser();
    const asAna = actingAs(ana);
    const server = (await asAna('POST', '/api/v1/guilds', { name: 'Services' })).body as {
      id: string;
      channels: { id: string; type: string }[];
    };
    createdGuilds.push(BigInt(server.id));
    general = server.channels.find((c) => c.type === 'text')?.id ?? '';
    slow = String(
      (
        await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
          type: 'text',
          name: 'slow',
        })
      ).body?.['id'],
    );
    expect(
      (await asAna('PATCH', `/api/v1/channels/${slow}`, { rateLimitPerUser: 30 })).status,
    ).toBeLessThan(300);
    const code = String(
      (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    expect((await actingAs(luis)('POST', `/api/v1/invites/${code}`)).status).toBe(200);

    // The bot user, as an installation leaves it (docs/02, bots and applications): no roles
    // here, so only the actor kind keeps it out of the verification level.
    const botId = generate();
    createdUsers.push(botId);
    await db.insert(schema.users).values({
      id: botId,
      username: `bot${botId.toString(36)}`,
      displayName: 'Service bot',
      email: `${botId.toString()}@bots.invalid`,
      bot: true,
    });
    await db.insert(schema.guildMembers).values({ guildId: BigInt(server.id), userId: botId });
    bot = { kind: 'bot', userId: botId, applicationId: botId, account: { limits: [] } };

    // Email verified to write: Luis (anonymous) can't, and the bot (no email) wouldn't either.
    expect(
      (await asAna('PATCH', `/api/v1/guilds/${server.id}`, { verificationLevel: 'email' })).status,
    ).toBeLessThan(300);
  }, 30_000);

  it('a bot writes where the verification level stops a person', async () => {
    const asLuis = actingAs(luis);
    const blocked = await asLuis('POST', `/api/v1/channels/${general}/messages`, {
      content: 'hello',
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body?.['code']).toBe(ErrorCode.VERIFICATION_REQUIRED);

    // The same service, with Luis as a person: the same answer.
    const luisActor: Actor = { kind: 'user', userId: BigInt(luis.id), account: { limits: [] } };
    expect(
      await apiErrorCode(
        sendMessageAs(luisActor, BigInt(general), { content: 'hello' }, recordingContext().ctx),
      ),
    ).toBe(ErrorCode.VERIFICATION_REQUIRED);

    const { ctx, buckets } = recordingContext();
    const message = await sendMessageAs(
      bot,
      BigInt(general),
      { content: 'beep', nonce: 'bot-nonce-1' },
      ctx,
    );
    expect(message).toMatchObject({
      channelId: general,
      content: 'beep',
      nonce: 'bot-nonce-1',
      author: { id: bot.userId.toString() },
    });
    // The per-channel bucket of every author (docs/12, 12.5: the same one as people).
    expect(buckets).toEqual([`message ${general}:${bot.userId.toString()}`]);
  });

  it('allowed_mentions narrows what a bot mentions, and never widens it', async () => {
    const text = `hi <@${ana.id}> and <@${luis.id}>`;
    const all = await sendMessageAs(
      bot,
      BigInt(general),
      { content: text },
      recordingContext().ctx,
    );
    expect([...all.mentionUserIds].sort()).toEqual([ana.id, luis.id].sort());

    const none = await sendMessageAs(
      bot,
      BigInt(general),
      { content: text, allowedMentions: { parse: [] } },
      recordingContext().ctx,
    );
    expect(none.mentionUserIds).toEqual([]);

    const onlyAna = await sendMessageAs(
      bot,
      BigInt(general),
      { content: text, allowedMentions: { users: [ana.id], parse: ['everyone'] } },
      recordingContext().ctx,
    );
    expect(onlyAna.mentionUserIds).toEqual([ana.id]);
    // `@everyone` stays text without MENTION_EVERYONE, whatever `parse` says.
    const everyone = await sendMessageAs(
      bot,
      BigInt(general),
      { content: '@everyone', allowedMentions: { parse: ['everyone'] } },
      recordingContext().ctx,
    );
    expect(everyone.mentionsEveryone).toBe(false);
  });

  it('slowmode tells the route how long to wait', async () => {
    const first = recordingContext();
    await sendMessageAs(bot, BigInt(slow), { content: 'one' }, first.ctx);
    expect(first.waits).toEqual([]);

    const second = recordingContext();
    expect(
      await apiErrorCode(sendMessageAs(bot, BigInt(slow), { content: 'two' }, second.ctx)),
    ).toBe(ErrorCode.SLOWMODE_ACTIVE);
    expect(second.waits).toHaveLength(1);
    expect(second.waits[0]).toBeGreaterThanOrEqual(1);
    expect(second.waits[0]).toBeLessThanOrEqual(30);
  });

  it('edits, reacts, types, reads and deletes as the bot', async () => {
    const { ctx, buckets } = recordingContext();
    const sent = await sendMessageAs(bot, BigInt(general), { content: 'first' }, ctx);
    const id = BigInt(sent.id);

    const edited = await editMessageAs(bot, BigInt(general), id, { content: 'second' }, ctx);
    expect(edited).toMatchObject({ id: sent.id, content: 'second' });
    expect(edited.editedAt).not.toBeNull();

    expect(await addOwnReactionAs(bot, BigInt(general), id, '👍', ctx)).toBe(true);
    expect(await addOwnReactionAs(bot, BigInt(general), id, '👍', ctx)).toBe(false);
    const read = await getMessageAs(bot, BigInt(general), id);
    expect(read.reactions).toEqual([expect.objectContaining({ emoji: '👍', count: 1, me: true })]);
    expect(await removeOwnReactionAs(bot, BigInt(general), id, '👍')).toBe(true);
    expect(await removeOwnReactionAs(bot, BigInt(general), id, '👍')).toBe(false);

    await triggerTypingAs(bot, BigInt(general), ctx);

    const page = await listMessagesAs(bot, BigInt(general), { limit: 50 });
    expect(page.map((m) => m.id)).toContain(sent.id);
    const around = await listMessagesAs(bot, BigInt(general), { around: id, limit: 3 });
    expect(around.map((m) => m.id)).toContain(sent.id);

    await deleteMessageAs(bot, BigInt(general), id, ctx);
    expect(await apiErrorCode(getMessageAs(bot, BigInt(general), id))).toBe(
      ErrorCode.UNKNOWN_MESSAGE,
    );
    // A message from another channel doesn't come through this one's URL.
    const elsewhere = await sendMessageAs(bot, BigInt(general), { content: 'here' }, ctx);
    expect(await apiErrorCode(getMessageAs(bot, BigInt(slow), BigInt(elsewhere.id)))).toBe(
      ErrorCode.UNKNOWN_MESSAGE,
    );

    expect(buckets).toEqual([
      `message ${general}:${bot.userId.toString()}`,
      `message-edit ${bot.userId.toString()}`,
      `reaction ${bot.userId.toString()}`,
      `reaction ${bot.userId.toString()}`,
      `typing ${general}:${bot.userId.toString()}`,
      `message-edit ${bot.userId.toString()}`,
      `message ${general}:${bot.userId.toString()}`,
    ]);
  });

  it('a bot that is not in the server sees no channel there', async () => {
    const outsider = generate();
    const stranger: Actor = { ...bot, userId: outsider, applicationId: outsider };
    expect(
      await apiErrorCode(
        sendMessageAs(stranger, BigInt(general), { content: 'x' }, recordingContext().ctx),
      ),
    ).toBe(ErrorCode.UNKNOWN_CHANNEL);
    expect(await apiErrorCode(listMessagesAs(stranger, BigInt(general), {}))).toBe(
      ErrorCode.UNKNOWN_CHANNEL,
    );
  });
});

describe('the actor hooks', () => {
  it('only a bot skips the verification level, and has no plan', () => {
    const access = { verification: { level: 'email' } } as unknown as Parameters<
      typeof accessAs
    >[1];
    const person: Actor = { kind: 'user', userId: 1n, account: { limits: [] } };
    const bot: Actor = { kind: 'bot', userId: 2n, applicationId: 2n, account: { limits: [] } };
    expect(accessAs(person, access)).toBe(access);
    expect(accessAs(bot, access).verification).toBeNull();
    expect(access.verification).not.toBeNull();
    expect(planHolderOf(person)).toBe(1n);
    expect(planHolderOf(bot)).toBeNull();
  });
});

describe('narrowMentions', () => {
  const resolved: Mentions = { userIds: [1n, 2n], roleIds: [3n], everyone: true };

  it('without allowed_mentions, nothing changes', () => {
    expect(narrowMentions(resolved, undefined)).toBe(resolved);
    expect(narrowMentions(resolved, null)).toBe(resolved);
  });

  it('parse keeps whole kinds; the lists keep those named', () => {
    expect(narrowMentions(resolved, { parse: ['users', 'roles', 'everyone'] })).toEqual(resolved);
    expect(narrowMentions(resolved, {})).toEqual({ userIds: [], roleIds: [], everyone: false });
    expect(narrowMentions(resolved, { users: ['2', '9'], roles: ['3'] })).toEqual({
      userIds: [2n],
      roleIds: [3n],
      everyone: false,
    });
  });

  it('never adds what did not count', () => {
    const none: Mentions = { userIds: [], roleIds: [], everyone: false };
    expect(narrowMentions(none, { parse: ['everyone'], users: ['1'] })).toEqual(none);
  });
});

describe('messageTextForAutomod', () => {
  it('the text alone, as is', () => {
    expect(messageTextForAutomod({ content: '' })).toBe('');
    expect(messageTextForAutomod({ content: ' hi ' })).toBe(' hi ');
    expect(messageTextForAutomod({ content: 'hi', richEmbeds: [] })).toBe('hi');
  });

  it("a poll's question and answers, and the embeds' texts", () => {
    expect(
      messageTextForAutomod({
        content: '',
        poll: {
          question: 'Q',
          answers: [{ text: 'a' }, { text: 'b' }],
          allowMultiselect: false,
          duration: 24,
        },
      }),
    ).toBe('Q\na\nb');
    const embed: RichEmbed = {
      title: 'T',
      description: 'D',
      author: { name: 'A' },
      footer: { text: 'F' },
      fields: [{ name: 'N', value: 'V', inline: false }],
    };
    expect(messageTextForAutomod({ content: 'c', richEmbeds: [embed] })).toBe(
      'c\nT\nD\nA\nF\nN\nV',
    );
  });
});
