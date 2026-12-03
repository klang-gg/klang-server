import { createDatabase, eq, schema } from '@klang/db';
import { ErrorCode, MessageFlag, type Embed, type Message } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The path of a message with fewer round trips (docs/01, a message's path):
 * sending is an `INSERT … RETURNING`, editing an `UPDATE … RETURNING` that already checks
 * it's yours, and reacting an `INSERT … SELECT` from the message. Here we check they say
 * the same as before: what they return, the errors (404 or 403) and the previews that stay
 * when editing. And that each send costs the queries the `Server-Timing` says.
 *
 * Needs the infrastructure and the API running (the one in `.env`).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

async function createUser(): Promise<User> {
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
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${API}${path}`, {
        method,
        headers: { ...ORIGIN, cookie: user.cookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      // The limits in docs/01: a 429 is not what is being tested here.
      if (response.status === 429 && attempt < 15) {
        await new Promise((done) => setTimeout(done, 1_000));
        continue;
      }
      return {
        status: response.status,
        timing: response.headers.get('server-timing') ?? '',
        body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      };
    }
  };
}

const queriesIn = (timing: string): number =>
  Number(/db;desc="(\d+) queries"/.exec(timing)?.[1] ?? Number.NaN);

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

afterAll(async () => {
  await sql.end();
});

describe('the path of a message', () => {
  let ana: User;
  let luis: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let dm: string;

  beforeAll(async () => {
    ana = await createUser();
    luis = await createUser();
    byAna = as(ana);
    byLuis = as(luis);
    await byAna('POST', '/api/v1/users/@me/relationships', { username: luis.username });
    await byLuis('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    dm = String(
      (await byAna('POST', '/api/v1/users/@me/channels', { recipientIds: [luis.id] })).body?.[
        'channelId'
      ],
    );
  }, 30_000);

  it('sending returns the whole message, with its nonce, and costs few queries', async () => {
    // The first one warms up the access cache.
    await byAna('POST', `/api/v1/channels/${dm}/messages`, { content: 'primero' });
    const sent = await byAna('POST', `/api/v1/channels/${dm}/messages`, {
      content: 'hola',
      nonce: 'n-1',
    });
    expect(sent.status).toBe(201);
    const message = sent.body as unknown as Message;
    expect(message.content).toBe('hola');
    expect(message.nonce).toBe('n-1');
    expect(message.author?.id).toBe(ana.id);
    expect(message.reactions).toEqual([]);
    expect(message.attachments).toEqual([]);
    expect(message.channelId).toBe(dm);
    // The session (two), the author and the INSERT. It used to be fifteen.
    expect(queriesIn(sent.timing)).toBeLessThanOrEqual(4);

    // And it's in Postgres as is, only once.
    const rows = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, BigInt(message.id)))
      .limit(2);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content).toBe('hola');

    // A reply to a message from another conversation, no.
    const foreign = await byAna('POST', `/api/v1/channels/${dm}/messages`, {
      content: 'respuesta',
      replyToId: '1',
    });
    expect(foreign.status).toBe(404);
    expect(foreign.body?.['code']).toBe(ErrorCode.UNKNOWN_MESSAGE);
    const reply = await byLuis('POST', `/api/v1/channels/${dm}/messages`, {
      content: 'respuesta',
      replyToId: message.id,
    });
    expect(reply.status).toBe(201);
    expect((reply.body as unknown as Message).type).toBe('reply');
  }, 60_000);

  it('editing: only your own, and the previews that remain keep their order', async () => {
    const sent = await byAna('POST', `/api/v1/channels/${dm}/messages`, {
      content: 'mira https://a.example/uno y https://b.example/dos',
    });
    const id = String(sent.body?.['id']);
    const route = `/api/v1/channels/${dm}/messages/${id}`;
    const preview = (url: string): Embed => ({ type: 'link', url, title: url }) as Embed;
    const setPreviews = (embeds: Embed[] | null, flags = 0) =>
      db
        .update(schema.messages)
        .set({ embeds, flags })
        .where(eq(schema.messages.id, BigInt(id)));
    const stored = async () =>
      (
        await db
          .select({ embeds: schema.messages.embeds })
          .from(schema.messages)
          .where(eq(schema.messages.id, BigInt(id)))
          .limit(1)
      )[0]?.embeds;

    // The real previews are computed in the background when sending (and here they fail:
    // the domains don't exist). We wait for them to finish so as not to step on them.
    await expect.poll(stored, { timeout: 10_000 }).not.toBeNull();
    await setPreviews([preview('https://a.example/uno'), preview('https://b.example/dos')]);
    // The text order changes and one is removed: the remaining one stays.
    let edited = await byAna('PATCH', route, { content: 'solo https://b.example/dos' });
    expect(edited.status).toBe(200);
    expect((edited.body as unknown as Message).embeds?.map((e) => e.url)).toEqual([
      'https://b.example/dos',
    ]);
    expect((await stored())?.map((e) => e.url)).toEqual(['https://b.example/dos']);

    // Both, in the order they were stored.
    await setPreviews([preview('https://a.example/uno'), preview('https://b.example/dos')]);
    edited = await byAna('PATCH', route, {
      content: 'https://b.example/dos y https://a.example/uno',
    });
    expect((edited.body as unknown as Message).embeds?.map((e) => e.url)).toEqual([
      'https://a.example/uno',
      'https://b.example/dos',
    ]);

    // Without links, none; not computed yet, still not computed; suppressed, none.
    edited = await byAna('PATCH', route, { content: 'sin enlaces' });
    expect((edited.body as unknown as Message).embeds).toEqual([]);
    await setPreviews(null);
    edited = await byAna('PATCH', route, { content: 'otra https://a.example/uno' });
    expect((edited.body as unknown as Message).embeds).toBeNull();
    await setPreviews([preview('https://a.example/uno')], MessageFlag.SUPPRESS_EMBEDS);
    edited = await byAna('PATCH', route, { content: 'y otra https://a.example/uno' });
    expect((edited.body as unknown as Message).embeds).toEqual([]);
    await setPreviews(null);

    // Someone else's: 403. What doesn't exist or is deleted: 404.
    const byOther = await byLuis('PATCH', route, { content: 'no es mío' });
    expect(byOther.status).toBe(403);
    expect(byOther.body?.['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
    expect(
      (await byAna('PATCH', `/api/v1/channels/${dm}/messages/1`, { content: 'x' })).status,
    ).toBe(404);
    expect((await byAna('DELETE', route)).status).toBe(204);
    expect((await byAna('PATCH', route, { content: 'borrado' })).status).toBe(404);
    // And the content didn't change: the tombstone is still empty.
    const [tombstone] = await db
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .where(eq(schema.messages.id, BigInt(id)))
      .limit(1);
    expect(tombstone?.content).toBe('');
  }, 60_000);

  it('reacting: once per emoji, and never on what does not exist or is deleted', async () => {
    const id = String(
      (await byAna('POST', `/api/v1/channels/${dm}/messages`, { content: 'reacciona' })).body?.[
        'id'
      ],
    );
    const reaction = (message: string) =>
      `/api/v1/channels/${dm}/messages/${message}/reactions/${encodeURIComponent('👍')}/@me`;

    expect((await byLuis('PUT', reaction(id))).status).toBe(204);
    expect((await byLuis('PUT', reaction(id))).status).toBe(204);
    const added = await db
      .select()
      .from(schema.reactions)
      .where(eq(schema.reactions.messageId, BigInt(id)))
      .limit(10);
    expect(added).toHaveLength(1);

    expect((await byLuis('PUT', reaction('1'))).status).toBe(404);
    expect((await byLuis('DELETE', reaction(id))).status).toBe(204);
    expect((await byLuis('DELETE', reaction(id))).status).toBe(204);
    expect((await byLuis('DELETE', reaction('1'))).status).toBe(404);

    // A message from another channel through this one's URL: 404, and nothing is added.
    const otherDmUser = await createUser();
    await as(otherDmUser)('POST', '/api/v1/users/@me/relationships', { username: ana.username });
    await byAna('PUT', `/api/v1/users/@me/relationships/${otherDmUser.id}`, { type: 'friend' });
    const foreignChannel = String(
      (await byAna('POST', '/api/v1/users/@me/channels', { recipientIds: [otherDmUser.id] }))
        .body?.['channelId'],
    );
    const foreign = String(
      (await byAna('POST', `/api/v1/channels/${foreignChannel}/messages`, { content: 'privado' }))
        .body?.['id'],
    );
    expect((await byLuis('PUT', reaction(foreign))).status).toBe(404);
    const onTheForeign = await db
      .select()
      .from(schema.reactions)
      .where(eq(schema.reactions.messageId, BigInt(foreign)))
      .limit(10);
    expect(onTheForeign).toHaveLength(0);

    // Deleted: not either.
    expect((await byAna('DELETE', `/api/v1/channels/${dm}/messages/${id}`)).status).toBe(204);
    expect((await byLuis('PUT', reaction(id))).status).toBe(404);
  }, 60_000);
});
