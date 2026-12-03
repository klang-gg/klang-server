import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { eq, schema } from '@klang/db';
import { GatewayEvent, Opcode } from '@klang/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { endedGame } from './activity.js';
import { db } from './db.js';
import { getTestPort } from './testing/ports.js';

/**
 * What each person has played (docs/02, `user_recent_games`): the gateway records it when
 * a session of at least a few minutes ends, and only if privacy allows it. Against a real
 * gateway (`dist`), the API and Postgres, like activity.test.ts.
 *
 * The start time is given by the client (`startedAt`), so a five-minute session is tested
 * without waiting five minutes.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_RECIENTES');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const MINUTE = 60_000;

interface Frame {
  op: number;
  t?: string;
}

let gateway: ChildProcess | null = null;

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

async function anonymous(): Promise<{ cookie: string; id: string }> {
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
  };
  return { cookie, id: me.id };
}

async function connect(cookie: string): Promise<{ socket: WebSocket; frames: Frame[] }> {
  const { token } = (await (
    await fetch(`${API}/api/v1/gateway/ticket`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: '{}',
    })
  ).json()) as { token: string };
  const socket = new WebSocket(`ws://localhost:${String(PORT)}/?v=1&encoding=json`);
  const frames: Frame[] = [];
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
  });
  const waitFor = async (what: (f: Frame) => boolean) => {
    for (let i = 0; i < 100; i++) {
      if (frames.some(what)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('What was expected did not arrive.');
  };
  await waitFor((f) => f.op === Opcode.HELLO);
  socket.send(JSON.stringify({ op: Opcode.IDENTIFY, d: { token } }));
  await waitFor((f) => f.t === GatewayEvent.READY);
  return { socket, frames };
}

function play(socket: WebSocket, activity: unknown): void {
  socket.send(JSON.stringify({ op: Opcode.PRESENCE_UPDATE, d: { activity } }));
}

function rows(userId: string) {
  return db
    .select({
      name: schema.userRecentGames.name,
      gameId: schema.userRecentGames.gameId,
      lastPlayedAt: schema.userRecentGames.lastPlayedAt,
    })
    .from(schema.userRecentGames)
    .where(eq(schema.userRecentGames.userId, BigInt(userId)))
    .limit(50);
}

/** Waits until there are `n` rows (the write doesn't wait for the presence). */
async function waitForRows(userId: string, n: number) {
  for (let i = 0; i < 60; i++) {
    const found = await rows(userId);
    if (found.length >= n) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return rows(userId);
}

/** For what must not be recorded: give it some slack and check there is still nothing. */
const slack = () => new Promise((resolve) => setTimeout(resolve, 600));

function settings(cookie: string, change: Record<string, boolean>): Promise<Response> {
  return fetch(`${API}/api/v1/users/@me/settings`, {
    method: 'PATCH',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify(change),
  });
}

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(() => {
  gateway?.kill('SIGKILL');
});

describe('endedGame', () => {
  const now = Date.parse('2026-10-10T12:00:00Z');
  const game = { name: 'Game', gameId: '1', startedAt: now - 10 * MINUTE };

  it('ends on stopping playing, on switching game and on closing the connection', () => {
    expect(endedGame(game, null, now)).toBe(game);
    expect(endedGame(game, { ...game, gameId: '2', name: 'Other' }, now)).toBe(game);
    expect(endedGame(game, undefined, now)).toBe(game);
  });

  it('the same game repeated ends nothing; reopened, it does', () => {
    expect(endedGame(game, { ...game }, now)).toBeNull();
    expect(endedGame(game, { ...game, startedAt: now - MINUTE }, now)).toBe(game);
  });

  it('less than three minutes does not count, nor with no game before', () => {
    expect(endedGame({ ...game, startedAt: now - 2 * MINUTE }, null, now)).toBeNull();
    expect(endedGame({ ...game, startedAt: now + MINUTE }, null, now)).toBeNull();
    expect(endedGame(null, game, now)).toBeNull();
  });
});

describe('recording what was played', () => {
  it('a session of more than three minutes is recorded when it ends; a short one, not', async () => {
    const ana = await anonymous();
    const { socket } = await connect(ana.cookie);

    play(socket, { name: 'Un momento', gameId: null, startedAt: Date.now() - MINUTE });
    play(socket, null);
    await slack();
    expect(await rows(ana.id)).toEqual([]);

    play(socket, { name: 'De verdad', gameId: null, startedAt: Date.now() - 5 * MINUTE });
    await slack();
    // While playing, nothing: it is recorded when it ends.
    expect(await rows(ana.id)).toEqual([]);
    play(socket, null);
    const [row] = await waitForRows(ana.id, 1);
    expect(row?.name).toBe('De verdad');
    expect(Date.now() - (row?.lastPlayedAt.getTime() ?? 0)).toBeLessThan(30_000);
    socket.close();
  });

  it('switching game ends the previous one; repeating it does not; one row per game', async () => {
    const luis = await anonymous();
    const { socket } = await connect(luis.cookie);
    const first = { name: 'Primero', gameId: null, startedAt: Date.now() - 10 * MINUTE };

    play(socket, first);
    play(socket, first);
    await slack();
    expect(await rows(luis.id)).toEqual([]);

    play(socket, { name: 'Segundo', gameId: null, startedAt: Date.now() - 4 * MINUTE });
    expect((await waitForRows(luis.id, 1)).map((f) => f.name)).toEqual(['Primero']);

    // Back to the first one and quits it: still one row, with the new time.
    play(socket, { ...first, startedAt: Date.now() - 6 * MINUTE });
    play(socket, null);
    const all = await waitForRows(luis.id, 2);
    expect(all.map((f) => f.name).sort()).toEqual(['Primero', 'Segundo']);
    socket.close();
  });

  it('closing the connection with a game open ends the session', async () => {
    const eva = await anonymous();
    const { socket } = await connect(eva.cookie);
    play(socket, { name: 'Hasta cerrar', gameId: null, startedAt: Date.now() - 5 * MINUTE });
    await slack();
    socket.close();
    expect((await waitForRows(eva.id, 1)).map((f) => f.name)).toEqual(['Hasta cerrar']);
  });

  it('with "Show what you’ve played" or "Show what you’re playing" off, nothing is recorded', async () => {
    const eva = await anonymous();
    expect((await settings(eva.cookie, { showRecentGames: false })).ok).toBe(true);
    const { socket } = await connect(eva.cookie);
    play(socket, { name: 'Secreto', gameId: null, startedAt: Date.now() - 5 * MINUTE });
    play(socket, null);
    await slack();
    expect(await rows(eva.id)).toEqual([]);

    expect((await settings(eva.cookie, { showRecentGames: true, showActivity: false })).ok).toBe(
      true,
    );
    play(socket, { name: 'Secreto', gameId: null, startedAt: Date.now() - 5 * MINUTE });
    play(socket, null);
    await slack();
    expect(await rows(eva.id)).toEqual([]);

    socket.close();

    // With both on, yes: what counts is the setting when it ends. On another connection:
    // op 3 has a cap of 5 every 20 s per connection.
    expect((await settings(eva.cookie, { showActivity: true })).ok).toBe(true);
    const another = await connect(eva.cookie);
    play(another.socket, { name: 'Ya no', gameId: null, startedAt: Date.now() - 5 * MINUTE });
    play(another.socket, null);
    expect((await waitForRows(eva.id, 1)).map((f) => f.name)).toEqual(['Ya no']);
    another.socket.close();
  });
});
