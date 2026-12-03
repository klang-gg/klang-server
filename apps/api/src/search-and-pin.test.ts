import { createDatabase, inArray, schema } from '@klang/db';
import { ComponentType, MessageFlag, generate, type MessageComponent } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Searching messages, pinning them and what two people have in common, against the real API
 * (the one in `.env`, like servers.test.ts). What matters here is the permission: search never
 * shows a channel that can't be seen, and pinning goes through PIN_MESSAGES.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

const VIEW_CHANNEL = 1n << 0n;
const PIN_MESSAGES = 1n << 14n;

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

/** Creating servers is for registered accounts (docs/00). */
async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `b${suffix}`,
      displayName: 'Buscadora',
      email: `b${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

function asUser(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
  };
}

interface Message {
  readonly id: string;
  readonly type: string;
  readonly channelId: string;
  readonly content: string;
  readonly replyToId: string | null;
  readonly pinnedAt: string | null;
}
interface SearchResult {
  readonly total: number | null;
  readonly capped: boolean;
  readonly messages: Message[];
  readonly nextCursor: string | null;
}

async function becomeFriends(a: User, b: User): Promise<void> {
  await asUser(b)('POST', '/api/v1/users/@me/relationships', { username: a.username });
  await asUser(a)('PUT', `/api/v1/users/@me/relationships/${b.id}`, { type: 'friend' });
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

afterAll(async () => {
  await sql.end();
});

describe('search and pin', () => {
  let ana: User;
  let luis: User;
  let marta: User;
  let asAna: ReturnType<typeof asUser>;
  let asLuis: ReturnType<typeof asUser>;
  let asMarta: ReturnType<typeof asUser>;
  /** Ana and Luis's DM, with its guild. */
  let dm: { channelId: string; guildId: string };
  /** Ana's server: an open channel and a private one Luis can't reach. */
  let server: { id: string; general: string; private: string };

  const send = async (
    who: ReturnType<typeof asUser>,
    channel: string,
    content: string,
  ): Promise<string> => {
    // Five every five seconds per channel (docs/01): this test has a few too many.
    let sent = await who('POST', `/api/v1/channels/${channel}/messages`, { content });
    for (let attempt = 0; sent.status === 429 && attempt < 10; attempt++) {
      await new Promise((done) => setTimeout(done, 1_000));
      sent = await who('POST', `/api/v1/channels/${channel}/messages`, { content });
    }
    expect(sent.status).toBe(201);
    return (sent.body as Message).id;
  };

  const search = async (
    who: ReturnType<typeof asUser>,
    guildId: string,
    params: Record<string, string>,
  ): Promise<{ status: number; body: SearchResult }> => {
    const response = await who(
      'GET',
      `/api/v1/guilds/${guildId}/messages/search?${new URLSearchParams(params).toString()}`,
    );
    return { status: response.status, body: response.body as SearchResult };
  };

  beforeAll(async () => {
    const anonymous = await createUser();
    await register(anonymous);
    // Registering changes her username, which is what her friends look her up by.
    const registered = (await asUser(anonymous)('GET', '/api/v1/users/@me')).body as {
      username: string;
    };
    ana = { ...anonymous, username: registered.username };
    luis = await createUser();
    marta = await createUser();
    asAna = asUser(ana);
    asLuis = asUser(luis);
    asMarta = asUser(marta);
    await becomeFriends(ana, luis);
    await becomeFriends(ana, marta);
    await becomeFriends(luis, marta);

    dm = (await asLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] })).body as {
      channelId: string;
      guildId: string;
    };

    const created = (await asAna('POST', '/api/v1/guilds', { name: 'Biblioteca' })).body as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    const everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
    const general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const privateChannel = (
      (
        await asAna('POST', `/api/v1/guilds/${created.id}/channels`, {
          type: 'text',
          name: 'secreto',
        })
      ).body as { id: string }
    ).id;
    // The private one: @everyone doesn't see it (and Ana, the owner, does).
    await asAna('PUT', `/api/v1/channels/${privateChannel}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: VIEW_CHANNEL.toString(),
    });
    server = { id: created.id, general, private: privateChannel };

    const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
      code: string;
    };
    expect((await asLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }, 60_000);

  describe('pin', () => {
    it('in a DM either of the two pins, it leaves a notice and shows up in the list', async () => {
      const message = await send(asAna, dm.channelId, 'apunta la dirección');

      expect((await asLuis('PUT', `/api/v1/channels/${dm.channelId}/pins/${message}`)).status).toBe(
        204,
      );
      const pinned = (await asAna('GET', `/api/v1/channels/${dm.channelId}/pins`))
        .body as Message[];
      expect(pinned.map((m) => m.id)).toContain(message);
      expect(pinned.find((m) => m.id === message)?.pinnedAt).not.toBeNull();

      // The notice: from Luis, of type pin, pointing at the pinned one.
      const page = (await asAna('GET', `/api/v1/channels/${dm.channelId}/messages?limit=5`))
        .body as (Message & { author: { id: string } })[];
      const notice = page.find((m) => m.type === 'pin');
      expect(notice?.replyToId).toBe(message);
      expect(notice?.author.id).toBe(luis.id);

      // Pinning again isn't an error, but doesn't leave another notice.
      expect((await asAna('PUT', `/api/v1/channels/${dm.channelId}/pins/${message}`)).status).toBe(
        204,
      );
      const again = (await asAna('GET', `/api/v1/channels/${dm.channelId}/messages?limit=5`))
        .body as Message[];
      expect(again.filter((m) => m.type === 'pin')).toHaveLength(1);

      // And Ana unpins it.
      expect(
        (await asAna('DELETE', `/api/v1/channels/${dm.channelId}/pins/${message}`)).status,
      ).toBe(204);
      const after = (await asAna('GET', `/api/v1/channels/${dm.channelId}/pins`)).body as Message[];
      expect(after.map((m) => m.id)).not.toContain(message);
    }, 30_000);

    it('a notice is not pinned, nor a message from another channel through this one’s URL', async () => {
      const message = await send(asAna, dm.channelId, 'para el aviso');
      await asAna('PUT', `/api/v1/channels/${dm.channelId}/pins/${message}`);
      const page = (await asAna('GET', `/api/v1/channels/${dm.channelId}/messages?limit=3`))
        .body as Message[];
      const notice = page.find((m) => m.type === 'pin')?.id ?? '';

      const withNotice = await asAna('PUT', `/api/v1/channels/${dm.channelId}/pins/${notice}`);
      expect(withNotice.status).toBe(400);
      expect((withNotice.body as { code: number }).code).toBe(2011);

      // Ana can do everything in her server; the message is from the DM. Pinning it there, no.
      expect(
        (await asAna('PUT', `/api/v1/channels/${server.general}/pins/${message}`)).status,
      ).toBe(404);
    }, 30_000);

    it('in a DM, whoever is blocked loses pinning', async () => {
      const message = await send(asAna, dm.channelId, 'esto no me lo fijas');
      await asAna('PUT', `/api/v1/users/@me/relationships/${luis.id}`, { type: 'blocked' });
      try {
        expect(
          (await asLuis('PUT', `/api/v1/channels/${dm.channelId}/pins/${message}`)).status,
        ).toBe(403);
      } finally {
        // Undone for the other tests: unblock and become friends again.
        await asAna('DELETE', `/api/v1/users/@me/relationships/${luis.id}`);
        await becomeFriends(ana, luis);
      }
    }, 30_000);

    it('in a server it goes through PIN_MESSAGES: without it no, with a role yes, and an overwrite removes it', async () => {
      const message = await send(asAna, server.general, 'normas del servidor');
      const route = `/api/v1/channels/${server.general}/pins/${message}`;

      expect((await asLuis('PUT', route)).status).toBe(403);

      const role = (
        (
          await asAna('POST', `/api/v1/guilds/${server.id}/roles`, {
            name: 'Fijadores',
            permissions: PIN_MESSAGES.toString(),
          })
        ).body as { id: string }
      ).id;
      expect(
        (await asAna('PUT', `/api/v1/guilds/${server.id}/members/${luis.id}/roles/${role}`)).status,
      ).toBe(204);
      expect((await asLuis('PUT', route)).status).toBe(204);
      expect((await asLuis('DELETE', route)).status).toBe(204);

      await asAna('PUT', `/api/v1/channels/${server.general}/permissions/${role}`, {
        targetType: 'role',
        allow: '0',
        deny: PIN_MESSAGES.toString(),
      });
      expect((await asLuis('PUT', route)).status).toBe(403);
      await asAna('DELETE', `/api/v1/channels/${server.general}/permissions/${role}`);

      // In a channel he doesn't see, it doesn't even exist for him.
      const secret = await send(asAna, server.private, 'lo del privado');
      expect(
        (await asLuis('PUT', `/api/v1/channels/${server.private}/pins/${secret}`)).status,
      ).toBe(404);
      expect((await asLuis('GET', `/api/v1/channels/${server.private}/pins`)).status).toBe(404);
    }, 30_000);

    it('50 per channel at most', async () => {
      // The 50 are seeded in the database: through the API, the edit limit would take a minute.
      const now = new Date();
      const rows = Array.from({ length: 50 }, (_, i) => ({
        id: generate(),
        channelId: BigInt(server.general),
        guildId: BigInt(server.id),
        authorId: BigInt(ana.id),
        content: `fijado ${String(i)}`,
        pinnedAt: now,
      }));
      await db.insert(schema.messages).values(rows);

      try {
        const other = await send(asAna, server.general, 'el que no cabe');
        const full = await asAna('PUT', `/api/v1/channels/${server.general}/pins/${other}`);
        expect(full.status).toBe(400);
        expect((full.body as { code: number }).code).toBe(6003);

        const list = (await asAna('GET', `/api/v1/channels/${server.general}/pins`))
          .body as Message[];
        expect(list).toHaveLength(50);
      } finally {
        await db
          .update(schema.messages)
          .set({ pinnedAt: null })
          .where(
            inArray(
              schema.messages.id,
              rows.map((row) => row.id),
            ),
          );
      }
    }, 30_000);

    it('deleting a pinned message unpins it', async () => {
      const message = await send(asAna, dm.channelId, 'me voy a borrar');
      await asAna('PUT', `/api/v1/channels/${dm.channelId}/pins/${message}`);
      expect(
        (await asAna('DELETE', `/api/v1/channels/${dm.channelId}/messages/${message}`)).status,
      ).toBe(204);
      const pinned = (await asAna('GET', `/api/v1/channels/${dm.channelId}/pins`))
        .body as Message[];
      expect(pinned.map((m) => m.id)).not.toContain(message);
    }, 30_000);
  });

  describe('search', () => {
    it('ignoring accents and case, by word prefix, and without deleted messages or notices', async () => {
      const song = await send(asAna, dm.channelId, 'Pon LA CANCIÓN del verano, porfa');
      const deleted = await send(asAna, dm.channelId, 'otra canción que se borra');
      await asAna('DELETE', `/api/v1/channels/${dm.channelId}/messages/${deleted}`);

      const { status, body } = await search(asLuis, dm.guildId, { content: 'cancion' });
      expect(status).toBe(200);
      expect(body.messages.map((m) => m.id)).toEqual([song]);
      expect(body.total).toBe(1);

      const byPrefix = await search(asLuis, dm.guildId, { content: 'canci veran' });
      expect(byPrefix.body.messages.map((m) => m.id)).toEqual([song]);

      // An exact phrase: `del verano` yes, `verano del` no.
      expect((await search(asLuis, dm.guildId, { content: '"del verano"' })).body.total).toBe(1);
      expect((await search(asLuis, dm.guildId, { content: '"verano del"' })).body.total).toBe(0);
    }, 30_000);

    it('in a server, only in the channels that can be seen', async () => {
      await send(asAna, server.general, 'el tesoro está en la playa');
      await send(asAna, server.private, 'el tesoro de verdad está en la montaña');

      const luisSees = await search(asLuis, server.id, { content: 'tesoro' });
      expect(luisSees.body.messages.map((m) => m.channelId)).toEqual([server.general]);

      // Asking for the private one by hand doesn't open it: no results, and without saying whether it exists.
      const byHand = await search(asLuis, server.id, {
        content: 'tesoro',
        channelId: server.private,
      });
      expect(byHand.status).toBe(200);
      expect(byHand.body.messages).toEqual([]);

      const anaSees = await search(asAna, server.id, { content: 'tesoro' });
      expect(new Set(anaSees.body.messages.map((m) => m.channelId))).toEqual(
        new Set([server.general, server.private]),
      );

      // Whoever isn't a member doesn't search: neither in the server nor in someone else's DM.
      expect((await search(asMarta, server.id, { content: 'tesoro' })).status).toBe(404);
      expect((await search(asMarta, dm.guildId, { content: 'cancion' })).status).toBe(404);
    }, 30_000);

    it('filters: author, mention, has, pinned and dates', async () => {
      const byLuisId = await send(asLuis, server.general, 'filtro https://ejemplo.com/a');
      const mention = await send(asAna, server.general, `filtro para <@${luis.id}>`);
      const gif = await send(
        asAna,
        server.general,
        'https://static.klipy.com/ii/abc/clip.mp4#480x270',
      );
      await asAna('PUT', `/api/v1/channels/${server.general}/pins/${mention}`);

      const ids = async (params: Record<string, string>) =>
        (await search(asAna, server.id, params)).body.messages.map((m) => m.id);

      expect(await ids({ content: 'filtro', authorId: luis.id })).toEqual([byLuisId]);
      expect(await ids({ content: 'filtro', mentionId: luis.id })).toEqual([mention]);
      expect(await ids({ content: 'filtro', has: 'link' })).toEqual([byLuisId]);
      expect(await ids({ has: 'embed', authorId: ana.id })).toContain(gif);
      // A GIF is an embed, not a link.
      expect(await ids({ has: 'link', authorId: ana.id })).not.toContain(gif);
      expect(await ids({ content: 'filtro', pinned: 'true' })).toEqual([mention]);

      const future = new Date(Date.now() + 60_000).toISOString();
      const past = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
      expect(await ids({ content: 'filtro', minDate: future })).toEqual([]);
      expect((await ids({ content: 'filtro', minDate: past, maxDate: future })).length).toBe(2);
    }, 30_000);

    it('sorts and paginates by cursor', async () => {
      const one = await send(asAna, dm.channelId, 'paginar primero');
      const two = await send(asAna, dm.channelId, 'paginar segundo paginar');

      const recent = await search(asAna, dm.guildId, { content: 'paginar', limit: '1' });
      expect(recent.body.messages.map((m) => m.id)).toEqual([two]);
      expect(recent.body.total).toBe(2);
      const next = await search(asAna, dm.guildId, {
        content: 'paginar',
        limit: '1',
        cursor: recent.body.nextCursor ?? '',
      });
      expect(next.body.messages.map((m) => m.id)).toEqual([one]);
      expect(next.body.nextCursor).toBeNull();

      const oldest = await search(asAna, dm.guildId, { content: 'paginar', sort: 'oldest' });
      expect(oldest.body.messages.map((m) => m.id)).toEqual([one, two]);

      // By relevance the one that repeats the word wins, and its cursor carries the score.
      const relevant = await search(asAna, dm.guildId, {
        content: 'paginar',
        sort: 'relevance',
        limit: '1',
      });
      expect(relevant.body.messages.map((m) => m.id)).toEqual([two]);
      expect(relevant.body.nextCursor).toMatch(/^[\d.e-]+:\d+$/);
      const nextRelevant = await search(asAna, dm.guildId, {
        content: 'paginar',
        sort: 'relevance',
        limit: '1',
        cursor: relevant.body.nextCursor ?? '',
      });
      expect(nextRelevant.body.messages.map((m) => m.id)).toEqual([one]);
    }, 30_000);

    it('finds a bot’s v2 message by the text of its components, with the same permissions (0.0.28)', async () => {
      // Seeded in the database as a bot writes them (no `content`, the text in text displays):
      // how it got there doesn't matter to the search. One in the open channel, one in the
      // private one, and a bot's answer to a command.
      const v2 = (text: string): MessageComponent[] => [
        {
          type: ComponentType.CONTAINER,
          components: [
            { type: ComponentType.TEXT_DISPLAY, content: '## Parte meteorológico' },
            {
              type: ComponentType.SECTION,
              components: [{ type: ComponentType.TEXT_DISPLAY, content: text }],
              accessory: {
                type: ComponentType.BUTTON,
                style: 1,
                label: 'Granizo',
                customId: 'more',
              },
            },
          ],
        },
      ];
      const row = (channel: string, text: string, type: 'default' | 'chat_input_command') => ({
        id: generate(),
        channelId: BigInt(channel),
        guildId: BigInt(server.id),
        authorId: BigInt(ana.id),
        type,
        content: '',
        flags: MessageFlag.IS_COMPONENTS_V2,
        components: v2(text),
      });
      const open = row(server.general, 'Mañana, borrasca en el norte', 'default');
      const hidden = row(server.private, 'Borrasca secreta en el sur', 'default');
      const answer = row(
        server.general,
        'Lluvia suave, sin borrasca a la vista',
        'chat_input_command',
      );
      await db.insert(schema.messages).values([open, hidden, answer]);
      const person = await send(asLuis, server.general, 'otra borrasca, de las de verdad');

      const ids = async (who: ReturnType<typeof asUser>, params: Record<string, string>) =>
        (await search(who, server.id, params)).body.messages.map((m) => m.id);

      // By a word of a text display (accents ignored, by prefix), next to a person's message.
      expect(await ids(asLuis, { content: 'borrasc' })).toEqual([
        person,
        answer.id.toString(),
        open.id.toString(),
      ]);
      expect(await ids(asLuis, { content: 'manana norte' })).toEqual([open.id.toString()]);
      expect(await ids(asLuis, { content: '"en el norte"' })).toEqual([open.id.toString()]);
      // What the person sees in the result: the stored components, untouched.
      const found = (await search(asLuis, server.id, { content: 'meteorologico' })).body;
      expect(found.total).toBe(2);
      // A button's label isn't text the message says (Discord doesn't index it either).
      expect(await ids(asLuis, { content: 'granizo' })).toEqual([]);
      // The private channel stays private; its owner finds hers.
      expect(await ids(asLuis, { content: 'secreta' })).toEqual([]);
      expect(await ids(asAna, { content: 'secreta' })).toEqual([hidden.id.toString()]);
      // The filters still apply, and relevance scores the components' text.
      expect(await ids(asLuis, { content: 'borrasca', authorId: luis.id })).toEqual([person]);
      expect(
        await ids(asLuis, { content: 'borrasca', sort: 'relevance', authorId: ana.id }),
      ).toHaveLength(2);
      const scored = await search(asLuis, server.id, {
        content: 'borrasca',
        sort: 'relevance',
        limit: '1',
      });
      expect(Number(scored.body.nextCursor?.split(':')[0])).toBeGreaterThan(0);
      // Deleted, it's gone from the search, like any message.
      await db
        .update(schema.messages)
        .set({ deletedAt: new Date() })
        .where(inArray(schema.messages.id, [open.id]));
      expect(await ids(asLuis, { content: 'norte' })).toEqual([]);
    }, 30_000);

    it('with nothing to search, 400', async () => {
      expect((await search(asAna, dm.guildId, {})).status).toBe(400);
      expect((await search(asAna, dm.guildId, { content: '¿?' })).status).toBe(400);
    }, 30_000);
  });

  describe('in common', () => {
    it('mutual servers and friends, only between people who already have something to do with each other', async () => {
      const mutual = (await asLuis('GET', `/api/v1/users/${ana.id}/mutuals`)).body as {
        mutualGuilds: { id: string }[];
        mutualFriends: { id: string }[];
      };
      expect(mutual.mutualGuilds.map((g) => g.id)).toContain(server.id);
      expect(mutual.mutualFriends.map((u) => u.id)).toEqual([marta.id]);

      const stranger = await createUser();
      expect((await asUser(stranger)('GET', `/api/v1/users/${ana.id}/mutuals`)).status).toBe(404);
    }, 30_000);
  });
});
