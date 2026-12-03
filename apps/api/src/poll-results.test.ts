import { and, eq, schema, sql as drizzleSql } from '@klang/db';
import type { Message, PollEndSummary } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { endExpiredPolls } from './polls.js';
import { valkey } from './valkey.js';

/**
 * A poll's end notice (Klang 0.0.24, docs/02, polls), against the real API (the one in `.env`):
 * when a poll ends, on its own (the sweep) or closed early by its creator, a `poll_result`
 * message lands in its channel (or thread), on its creator's behalf, replying to it and with its
 * result. Exactly one per poll, even with several sweeps at once; none for a deleted poll; and
 * it counts as unread without mentioning or notifying anyone.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

async function createUser(name: string): Promise<User> {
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({
      username: `p${suffix}`,
      displayName: name,
      email: `p${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

interface Response {
  readonly status: number;
  readonly body: unknown;
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<Response> => {
    // Sending and voting have their buckets (docs/01): if one runs out, wait and retry.
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${API}${path}`, {
        method,
        headers: { ...ORIGIN, cookie: user.cookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (response.status === 429 && attempt < 15) {
        await new Promise((done) => setTimeout(done, 1_000));
        continue;
      }
      return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
    }
  };
}

const DINNER = {
  question: '¿Qué cenamos?',
  answers: [{ text: 'Tacos', emoji: '🌮' }, { text: 'Pizza' }, { text: 'Sushi' }],
  allowMultiselect: false,
  duration: 24,
};

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('the notice of a poll that ended', () => {
  let ana: User;
  let luis: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let general: string;
  let dm: string;

  /** A new poll by whoever in that channel: its message's id. */
  const createPoll = async (
    who: ReturnType<typeof as>,
    channel: string,
    poll: object = DINNER,
  ): Promise<string> => {
    const created = await who('POST', `/api/v1/channels/${channel}/messages`, {
      content: '',
      poll,
    });
    expect(created.status).toBe(201);
    return (created.body as Message).id;
  };

  const vote = async (who: ReturnType<typeof as>, channel: string, poll: string, ids: number[]) => {
    const voted = await who('PUT', `/api/v1/channels/${channel}/polls/${poll}/answers/@me`, {
      answerIds: ids,
    });
    expect(voted.status).toBe(204);
  };

  const close = (who: ReturnType<typeof as>, channel: string, poll: string) =>
    who('POST', `/api/v1/channels/${channel}/polls/${poll}/expire`);

  /** The rows of the notices of a poll, straight from the database. */
  const noticesOf = (poll: string) =>
    db
      .select()
      .from(schema.messages)
      .where(
        and(eq(schema.messages.replyToId, BigInt(poll)), eq(schema.messages.type, 'poll_result')),
      )
      .limit(10);

  /** The notice as someone reads it in the channel's last page. */
  const readNotice = async (
    who: ReturnType<typeof as>,
    channel: string,
    poll: string,
  ): Promise<Message | undefined> => {
    const page = (await who('GET', `/api/v1/channels/${channel}/messages?limit=20`))
      .body as Message[];
    return page.find((m) => m.type === 'poll_result' && m.replyToId === poll);
  };

  /** Makes a poll expire now: the next sweep (any instance's) ends it. */
  const expire = (poll: string) =>
    db
      .update(schema.polls)
      .set({ expiresAt: drizzleSql`now() - interval '1 second'` })
      .where(eq(schema.polls.messageId, BigInt(poll)));

  /** Until the poll is ended, by this process's sweep or by the API's. */
  const untilEnded = async (poll: string): Promise<void> => {
    for (let i = 0; i < 40; i++) {
      const [row] = await db
        .select({ endedAt: schema.polls.endedAt })
        .from(schema.polls)
        .where(eq(schema.polls.messageId, BigInt(poll)))
        .limit(1);
      if (row?.endedAt != null) return;
      await endExpiredPolls();
      await wait(250);
    }
    throw new Error('The poll never ended.');
  };

  beforeAll(async () => {
    ana = await createUser('Ana');
    luis = await createUser('Luis');
    byAna = as(ana);
    byLuis = as(luis);
    await byLuis('POST', '/api/v1/users/@me/relationships', { username: ana.username });
    await byAna('PUT', `/api/v1/users/@me/relationships/${luis.id}`, { type: 'friend' });
    dm = (
      (await byLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] })).body as {
        channelId: string;
      }
    ).channelId;

    const created = (await byAna('POST', '/api/v1/guilds', { name: 'Cenas' })).body as {
      id: string;
      channels: { id: string; type: string }[];
    };
    general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const invite = (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
      code: string;
    };
    expect((await byLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await sql.end();
    valkey.disconnect();
  });

  it('closing early leaves one notice, on behalf of its creator and replying to it', async () => {
    const poll = await createPoll(byAna, general);
    await vote(byLuis, general, poll, [1]);
    expect((await close(byAna, general, poll)).status).toBe(204);
    // Again: already done, no second notice.
    expect((await close(byAna, general, poll)).status).toBe(204);

    const rows = await noticesOf(poll);
    expect(rows).toHaveLength(1);
    const notice = await readNotice(byLuis, general, poll);
    expect(notice).toMatchObject({
      type: 'poll_result',
      content: '',
      channelId: general,
      replyToId: poll,
      mentionsEveryone: false,
      mentionUserIds: [],
      mentionRoleIds: [],
    });
    expect(notice?.author?.id).toBe(ana.id);
    expect(notice?.pollEnd).toEqual({
      pollMessageId: poll,
      question: '¿Qué cenamos?',
      winners: [{ id: 1, text: 'Tacos', emoji: '🌮' }],
      winnerVotes: 1,
      voters: 1,
    } satisfies PollEndSummary);

    // A notice isn't edited (what someone wrote is).
    const edit = await byAna('PATCH', `/api/v1/channels/${general}/messages/${notice?.id ?? ''}`, {
      content: 'otra cosa',
    });
    expect(edit.status).not.toBe(200);
  });

  it('the sweep leaves exactly one, even with several sweeping at once', async () => {
    const poll = await createPoll(byAna, general);
    await vote(byLuis, general, poll, [2]);
    await vote(byAna, general, poll, [2]);
    await expire(poll);

    // Three sweeps at once from here (the API's may join them): one claim.
    await Promise.all([endExpiredPolls(), endExpiredPolls(), endExpiredPolls()]);
    await untilEnded(poll);
    await Promise.all([endExpiredPolls(), endExpiredPolls()]);

    const rows = await noticesOf(poll);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.authorId?.toString()).toBe(ana.id);
    expect(rows[0]?.pollEnd).toMatchObject({
      winners: [{ id: 2, text: 'Pizza', emoji: null }],
      winnerVotes: 2,
      voters: 2,
    });
  }, 30_000);

  it('a poll deleted before it ends leaves none', async () => {
    const poll = await createPoll(byAna, general);
    expect((await byAna('DELETE', `/api/v1/channels/${general}/messages/${poll}`)).status).toBe(
      204,
    );
    expect((await close(byAna, general, poll)).status).toBe(404);
    await endExpiredPolls();
    expect(await noticesOf(poll)).toHaveLength(0);
  });

  it('on a tie, every tied answer; without votes, none and zero voters', async () => {
    const tied = await createPoll(byAna, general);
    await vote(byAna, general, tied, [1]);
    await vote(byLuis, general, tied, [3]);
    await close(byAna, general, tied);
    expect((await readNotice(byAna, general, tied))?.pollEnd).toMatchObject({
      winners: [
        { id: 1, text: 'Tacos', emoji: '🌮' },
        { id: 3, text: 'Sushi', emoji: null },
      ],
      winnerVotes: 1,
      voters: 2,
    });

    const empty = await createPoll(byAna, general);
    await close(byAna, general, empty);
    expect((await readNotice(byAna, general, empty))?.pollEnd).toMatchObject({
      question: '¿Qué cenamos?',
      winners: [],
      winnerVotes: 0,
      voters: 0,
    });
  });

  it('with its creator deleted, the notice has no author, like their messages', async () => {
    const poll = await createPoll(byAna, general);
    // What deleting the account leaves on their messages (ON DELETE SET NULL).
    await db
      .update(schema.messages)
      .set({ authorId: null })
      .where(eq(schema.messages.id, BigInt(poll)));
    await expire(poll);
    await untilEnded(poll);
    const notice = await readNotice(byLuis, general, poll);
    expect(notice?.author).toBeNull();
    expect(notice?.pollEnd?.question).toBe('¿Qué cenamos?');
  }, 30_000);

  it('counts as unread but mentions and notifies nobody, in a server and in a DM', async () => {
    const readState = async (user: User, channel: string) =>
      (
        await db
          .select({ mentionCount: schema.readStates.mentionCount })
          .from(schema.readStates)
          .where(
            and(
              eq(schema.readStates.userId, BigInt(user.id)),
              eq(schema.readStates.channelId, BigInt(channel)),
            ),
          )
          .limit(1)
      )[0]?.mentionCount ?? 0;
    const lastMessageOf = async (channel: string) =>
      (
        await db
          .select({ lastMessageId: schema.channels.lastMessageId })
          .from(schema.channels)
          .where(eq(schema.channels.id, BigInt(channel)))
          .limit(1)
      )[0]?.lastMessageId?.toString();

    for (const channel of [general, dm]) {
      const poll = await createPoll(byAna, channel);
      // Luis votes, so he could be "replied to"; his read pointer stays where it was.
      await vote(byLuis, channel, poll, [1]);
      // The poll's own message counts in the DM (a person's message); let it settle.
      await wait(500);
      const before = await readState(luis, channel);
      const beforeAna = await readState(ana, channel);

      expect((await close(byAna, channel, poll)).status).toBe(204);
      const [notice] = await noticesOf(poll);
      // It moves the channel's last message: unread for whoever hasn't read it.
      expect(await lastMessageOf(channel)).toBe(notice?.id.toString());

      await wait(1_000);
      expect(await readState(luis, channel)).toBe(before);
      expect(await readState(ana, channel)).toBe(beforeAna);
      // Not even its creator has it read: it was written for them.
      const [anaRead] = await db
        .select({ last: schema.readStates.lastReadMessageId })
        .from(schema.readStates)
        .where(
          and(
            eq(schema.readStates.userId, BigInt(ana.id)),
            eq(schema.readStates.channelId, BigInt(channel)),
          ),
        )
        .limit(1);
      expect(anaRead?.last == null || anaRead.last < (notice?.id ?? 0n)).toBe(true);
      const notified = await db
        .select({ id: schema.notifications.id })
        .from(schema.notifications)
        .where(eq(schema.notifications.messageId, notice?.id ?? 0n))
        .limit(5);
      expect(notified).toHaveLength(0);
    }
  }, 60_000);

  it('in a thread, it lands in the thread and counts as one more of its messages', async () => {
    const thread = (await byAna('POST', `/api/v1/channels/${general}/threads`, { name: 'Cena' }))
      .body as { id: string };
    const poll = await createPoll(byAna, thread.id);
    await vote(byLuis, thread.id, poll, [3]);
    const [before] = await db
      .select({ count: schema.channels.messageCount })
      .from(schema.channels)
      .where(eq(schema.channels.id, BigInt(thread.id)))
      .limit(1);

    expect((await close(byAna, thread.id, poll)).status).toBe(204);
    const [notice] = await noticesOf(poll);
    expect(notice?.channelId.toString()).toBe(thread.id);
    const [after] = await db
      .select({ count: schema.channels.messageCount, last: schema.channels.lastMessageId })
      .from(schema.channels)
      .where(eq(schema.channels.id, BigInt(thread.id)))
      .limit(1);
    expect(after?.count).toBe((before?.count ?? 0) + 1);
    expect(after?.last?.toString()).toBe(notice?.id.toString());
    expect((await readNotice(byLuis, thread.id, poll))?.pollEnd?.winners).toEqual([
      { id: 3, text: 'Sushi', emoji: null },
    ]);
  });
});
