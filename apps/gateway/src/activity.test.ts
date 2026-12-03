import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { eq, schema } from '@klang/db';
import { GatewayEvent, Opcode } from '@klang/protocol';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { publicActivity } from './activity.js';
import { db } from './db.js';
import { getTestPort } from './testing/ports.js';

/**
 * What each person is playing (op 3 with `activity`), against a real gateway (`dist`), the
 * API and Valkey:
 *
 * - The game reaches whoever can see you, with its time, and shows up in their READY and
 *   in the members page.
 * - Invisible: nobody sees it. On coming back, they do.
 * - Privacy › "Show what you’re playing" off: the gateway neither fans it out nor stores it,
 *   even if the client keeps sending it. On turning it on, it shows up without the client
 *   repeating it.
 * - If the connection that saw it (the desktop) closes and another one remains, it goes
 *   away with it.
 *
 * Needs the infrastructure and the API running, like status.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_ACTIVIDAD');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  d?: unknown;
}

interface Presence {
  userId: string;
  status: string;
  activity: { name: string; gameId: string | null; startedAt: string } | null;
}

let gateway: ChildProcess | null = null;
const valkey = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');

async function start(): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(PORT),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(PORT)}`,
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      if ((await fetch(`http://localhost:${String(PORT)}/health`)).ok) return child;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The gateway did not start.');
}

async function anonymous(): Promise<{ cookie: string; id: string; username: string }> {
  const response = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

async function ticket(cookie: string): Promise<string> {
  const response = await fetch(`${API}/api/v1/gateway/ticket`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: '{}',
  });
  return ((await response.json()) as { token: string }).token;
}

class Client {
  readonly frames: Frame[] = [];
  private readonly socket = new WebSocket(`ws://localhost:${String(PORT)}/?v=1&encoding=json`);

  constructor() {
    this.socket.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(): void {
    this.socket.close();
  }

  /** Forgets what was received: the next thing waited for has to arrive from here on. */
  forget(): void {
    this.frames.length = 0;
  }

  async waitFor(predicate: (frame: Frame) => boolean, what: string): Promise<Frame> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${what} did not arrive. Received: ${JSON.stringify(this.frames)}`);
  }
}

async function connect(token: string): Promise<Client> {
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return client;
}

/** A presence of `userId` that satisfies `matches`. */
const presence =
  (userId: string, matches: (p: Presence) => boolean) =>
  (frame: Frame): boolean =>
    frame.t === GatewayEvent.PRESENCE_UPDATE &&
    (frame.d as Presence).userId === userId &&
    matches(frame.d as Presence);

const playing = (name: string) => (p: Presence) => p.activity?.name === name;
const noGame = (p: Presence) => p.activity === null;

const waitABit = () => new Promise((resolve) => setTimeout(resolve, 300));

/** Ana and Luis, friends and with a DM, which is the guild the presence travels through. */
async function pair() {
  const ana = await anonymous();
  const luis = await anonymous();
  await fetch(`${API}/api/v1/users/@me/relationships`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: ana.cookie },
    body: JSON.stringify({ username: luis.username }),
  });
  await fetch(`${API}/api/v1/users/@me/relationships/${ana.id}`, {
    method: 'PUT',
    headers: { ...ORIGIN, cookie: luis.cookie },
    body: JSON.stringify({ type: 'friend' }),
  });
  const dm = (await (
    await fetch(`${API}/api/v1/users/@me/channels`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie: ana.cookie },
      body: JSON.stringify({ recipientIds: [luis.id] }),
    })
  ).json()) as { guildId: string };
  return { ana, luis, dm };
}

function showGame(cookie: string, showActivity: boolean): Promise<Response> {
  return fetch(`${API}/api/v1/users/@me/settings`, {
    method: 'PATCH',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({ showActivity }),
  });
}

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await valkey.quit();
});

describe('publicActivity', () => {
  const now = Date.parse('2026-10-10T12:00:00Z');

  it("keeps the client's time when possible", () => {
    expect(
      publicActivity({ name: 'Game', gameId: null, startedAt: now - 25 * 60_000 }, now),
    ).toEqual({ name: 'Game', gameId: null, startedAt: '2026-10-10T11:35:00.000Z', cover: null });
  });

  it('neither in the future nor more than a week ago', () => {
    expect(
      publicActivity({ name: 'G', gameId: null, startedAt: now + 60_000 }, now).startedAt,
    ).toBe('2026-10-10T12:00:00.000Z');
    expect(publicActivity({ name: 'G', gameId: null, startedAt: 0 }, now).startedAt).toBe(
      '2026-10-03T12:00:00.000Z',
    );
  });
});

describe('what you are playing', () => {
  it('reaches whoever can see you, with its time, and shows up in their READY and in the members pages', async () => {
    const { ana, luis, dm } = await pair();
    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));

    const since = Date.now() - 25 * 60_000;
    anaClient.send({
      op: Opcode.PRESENCE_UPDATE,
      d: { activity: { name: 'Dead by Daylight', gameId: '357607133254254632', startedAt: since } },
    });
    const arrived = await luisClient.waitFor(
      presence(ana.id, playing('Dead by Daylight')),
      "Ana's game to Luis",
    );
    expect((arrived.d as Presence).status).toBe('online');
    expect((arrived.d as Presence).activity).toEqual({
      name: 'Dead by Daylight',
      gameId: '357607133254254632',
      startedAt: new Date(since).toISOString(),
      cover: null,
    });

    // A new connection of Luis brings it in its READY.
    const anotherLuisClient = await connect(await ticket(luis.cookie));
    const ready = anotherLuisClient.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { activities: unknown[] }).activities).toEqual([
      {
        userId: ana.id,
        name: 'Dead by Daylight',
        gameId: '357607133254254632',
        startedAt: new Date(since).toISOString(),
        cover: null,
      },
    ]);

    // And the members page (here, the DM's, which is also a guild).
    anotherLuisClient.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId: dm.guildId, nonce: 'm' } });
    const page = await anotherLuisClient.waitFor(
      (frame) => frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK,
      'the members page',
    );
    expect((page.d as { activities: { userId: string; name: string }[] }).activities).toEqual([
      expect.objectContaining({ userId: ana.id, name: 'Dead by Daylight' }),
    ]);

    // Stopping playing counts too.
    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { activity: null } });
    await luisClient.waitFor(presence(ana.id, noGame), 'Ana having stopped playing');

    for (const client of [anaClient, luisClient, anotherLuisClient]) client.close();
  });

  it("the cover is set by the gateway: the catalog's, a custom game's, never the client's", async () => {
    const { ana, luis } = await pair();
    const suffix = Date.now().toString(36);
    const gameId = BigInt(`8${String(Date.now())}`);
    // Already checked in IGDB, like anything with a cover: otherwise a covers pass running
    // at the same time (the API test, with turbo) would take it as pending, look it up in
    // its simulated IGDB and remove its cover halfway through this test.
    await db.insert(schema.games).values({
      id: gameId,
      name: `Con portada ${suffix}`,
      executables: [],
      igdbId: 1,
      igdbCover: 'coprueba1',
      igdbCheckedAt: new Date(),
    });
    const added = await fetch(`${API}/api/v1/users/@me/games`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie: ana.cookie },
      body: JSON.stringify({ name: `Mío ${suffix}`, executable: `mio-${suffix}.exe` }),
    });
    const { id: custom } = (await added.json()) as { id: string };
    // If the API has IGDB, it looks up its cover in the background and stores it (null:
    // there is none). Wait for it to finish so it doesn't overwrite the one the test sets.
    for (let round = 0; round < 20; round += 1) {
      const [row] = await db
        .select({ checked: schema.userGames.igdbCheckedAt })
        .from(schema.userGames)
        .where(eq(schema.userGames.id, BigInt(custom)))
        .limit(1);
      if (row?.checked) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // And checked, for the same reason as the catalog one (without IGDB in the API it stays
    // unchecked).
    await db
      .update(schema.userGames)
      .set({ igdbCover: 'copropio1', igdbCheckedAt: new Date() })
      .where(eq(schema.userGames.id, BigInt(custom)));

    try {
      const anaClient = await connect(await ticket(ana.cookie));
      const luisClient = await connect(await ticket(luis.cookie));

      // From the catalog, even if the client tries to set another one.
      anaClient.send({
        op: Opcode.PRESENCE_UPDATE,
        d: {
          activity: {
            name: `Con portada ${suffix}`,
            gameId: gameId.toString(),
            startedAt: Date.now(),
            cover: 'comentira',
          },
        },
      });
      const fromCatalog = await luisClient.waitFor(
        presence(ana.id, playing(`Con portada ${suffix}`)),
        'the catalog game',
      );
      expect((fromCatalog.d as Presence & { activity: { cover: string } }).activity.cover).toBe(
        'coprueba1',
      );

      // A custom one, by its name.
      anaClient.send({
        op: Opcode.PRESENCE_UPDATE,
        d: { activity: { name: `Mío ${suffix}`, gameId: null, startedAt: Date.now() } },
      });
      const theirs = await luisClient.waitFor(
        presence(ana.id, playing(`Mío ${suffix}`)),
        'the custom game',
      );
      expect((theirs.d as Presence & { activity: { cover: string } }).activity.cover).toBe(
        'copropio1',
      );

      // One that is nowhere: no cover.
      anaClient.send({
        op: Opcode.PRESENCE_UPDATE,
        d: { activity: { name: `Nada ${suffix}`, gameId: null, startedAt: Date.now() } },
      });
      const nothing = await luisClient.waitFor(
        presence(ana.id, playing(`Nada ${suffix}`)),
        'the game with no cover',
      );
      expect(
        (nothing.d as Presence & { activity: { cover: string | null } }).activity.cover,
      ).toBeNull();

      // Staff changes its cover: the API notifies and the gateway forgets the one it had in
      // memory (without the notice, it would keep it for an hour).
      await db
        .update(schema.games)
        .set({ igdbCover: 'coprueba2' })
        .where(eq(schema.games.id, gameId));
      await valkey.publish('games:covers', gameId.toString());
      await new Promise((r) => setTimeout(r, 100));
      anaClient.send({
        op: Opcode.PRESENCE_UPDATE,
        d: {
          activity: {
            name: `Con portada ${suffix}`,
            gameId: gameId.toString(),
            startedAt: Date.now(),
          },
        },
      });
      // (The first presence with that game, the earlier one, is also among what was received.)
      await luisClient.waitFor(
        presence(
          ana.id,
          (p) =>
            playing(`Con portada ${suffix}`)(p) &&
            (p.activity as { cover?: string | null }).cover === 'coprueba2',
        ),
        'the catalog game with the new cover',
      );

      for (const client of [anaClient, luisClient]) client.close();
    } finally {
      await db.delete(schema.games).where(eq(schema.games.id, gameId));
    }
  });

  it('invisible: nobody sees your game; on coming back, they do', async () => {
    const { ana, luis } = await pair();
    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));

    anaClient.send({
      op: Opcode.PRESENCE_UPDATE,
      d: { activity: { name: 'VALORANT', gameId: null, startedAt: Date.now() } },
    });
    await luisClient.waitFor(presence(ana.id, playing('VALORANT')), "Ana's game");

    luisClient.forget();
    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'invisible' } });
    const gone = await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'offline'),
      'Ana offline',
    );
    expect((gone.d as Presence).activity).toBeNull();

    // Not even in the READY of someone who connects in the meantime.
    const anotherLuisClient = await connect(await ticket(luis.cookie));
    const ready = anotherLuisClient.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { activities: unknown[] }).activities).toEqual([]);

    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'online' } });
    await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'online' && p.activity?.name === 'VALORANT'),
      'Ana back, playing',
    );

    for (const client of [anaClient, luisClient, anotherLuisClient]) client.close();
  });

  it('with "Show what you’re playing" off, the gateway does not fan it out even if it is sent', async () => {
    const { ana, luis } = await pair();
    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));

    anaClient.send({
      op: Opcode.PRESENCE_UPDATE,
      d: { activity: { name: 'Minecraft', gameId: null, startedAt: Date.now() } },
    });
    await luisClient.waitFor(presence(ana.id, playing('Minecraft')), "Ana's game");

    // Turning it off withdraws it right away, without the desktop doing anything.
    expect((await showGame(ana.cookie, false)).ok).toBe(true);
    await luisClient.waitFor(presence(ana.id, noGame), "Ana's game being withdrawn");
    await anaClient.waitFor(
      (frame) =>
        frame.t === GatewayEvent.USER_SETTINGS_UPDATE &&
        !(frame.d as { showActivity: boolean }).showActivity,
      'her new settings, to Ana',
    );

    // A client that keeps sending it gets nowhere.
    luisClient.forget();
    anaClient.send({
      op: Opcode.PRESENCE_UPDATE,
      d: { activity: { name: 'Minecraft', gameId: null, startedAt: Date.now() } },
    });
    await waitABit();
    expect(luisClient.frames.some(presence(ana.id, (p) => p.activity !== null))).toBe(false);
    expect(await valkey.hget(`presence:${ana.id}`, 'activity')).toBeNull();
    const anotherLuisClient = await connect(await ticket(luis.cookie));
    const ready = anotherLuisClient.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { activities: unknown[] }).activities).toEqual([]);

    // Turning it on publishes it with the last thing sent, without waiting for the next op 3.
    expect((await showGame(ana.cookie, true)).ok).toBe(true);
    await luisClient.waitFor(presence(ana.id, playing('Minecraft')), "Ana's game again");

    for (const client of [anaClient, luisClient, anotherLuisClient]) client.close();
  });

  it('goes away with the connection that saw it, even if others remain', async () => {
    const { ana, luis } = await pair();
    const desktop = await connect(await ticket(ana.cookie));
    const browser = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));

    desktop.send({
      op: Opcode.PRESENCE_UPDATE,
      d: { activity: { name: 'Factorio', gameId: null, startedAt: Date.now() } },
    });
    await luisClient.waitFor(presence(ana.id, playing('Factorio')), "Ana's game");

    // The browser changes status: the game stays.
    luisClient.forget();
    browser.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'idle' } });
    await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'idle' && p.activity?.name === 'Factorio'),
      'Ana idle, playing',
    );

    luisClient.forget();
    desktop.close();
    const withoutIt = await luisClient.waitFor(presence(ana.id, noGame), 'the game going away');
    // Still connected (the browser): only the game has gone.
    expect((withoutIt.d as Presence).status).toBe('idle');

    for (const client of [browser, luisClient]) client.close();
  });
});
