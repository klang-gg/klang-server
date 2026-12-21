import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { CloseCode, GatewayEvent, Opcode } from '@klang/protocol';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { freePorts } from './testing/ports.js';

/**
 * Phase 2 acceptance criterion (docs/07-roadmap.md):
 *
 *   "With two gateway instances running, a user connected to A receives the
 *    events of a user connected to B. You kill instance A: the client
 *    reconnects to B, does RESUME and neither loses nor duplicates any event."
 *
 * Two real instances are started, one is killed with SIGKILL —no clean shutdown, like a
 * real crash— and what arrives is checked frame by frame.
 *
 * Needs the infrastructure and the API running:
 *   docker compose -f infra/docker-compose.yml up -d
 *   node --env-file=.env apps/api/dist/index.js
 */
/** The API tested against: the one in `.env` (`BETTER_AUTH_URL` is its public URL). */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

// Two free ones given by the system: the fixed ones (3102 and 3103) were exactly those of a
// development stack with `GATEWAY_PORT=3102`, and the tests talked to that gateway.
const [PORT_A = 0, PORT_B = 0, METRICS_B = 0] = await freePorts(3);

const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  s?: number;
  d?: unknown;
}

function startGateway(port: number, extra: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(port),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(port)}`,
      LOG_LEVEL: 'warn',
      ...extra,
    },
    // The gateway's output, in sight: in CI it's the only thing that explains an odd failure.
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  return waitForHealth(port).then(() => child);
}

async function waitForHealth(port: number): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const response = await fetch(`http://localhost:${String(port)}/health`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The gateway on port ${String(port)} did not start.`);
}

async function signInAnonymously(): Promise<string> {
  const response = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!response.ok) throw new Error('Could not sign in anonymously.');

  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
}

async function ticketFor(cookie: string): Promise<string> {
  const response = await fetch(`${API}/api/v1/gateway/ticket`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: '{}',
  });
  const ticket = (await response.json()) as { token: string };
  return ticket.token;
}

async function renameTo(cookie: string, displayName: string): Promise<void> {
  await fetch(`${API}/api/v1/users/@me`, {
    method: 'PATCH',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({ displayName }),
  });
}

/** Minimal client that keeps everything that arrives, to be able to assert on it. */
class TestClient {
  readonly frames: Frame[] = [];
  closeCode: number | null = null;
  private readonly socket: WebSocket;

  constructor(port: number) {
    this.socket = new WebSocket(`ws://localhost:${String(port)}/?v=1&encoding=json`);
    this.socket.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
    });
    this.socket.addEventListener('close', (event) => {
      this.closeCode = (event as { code: number }).code;
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(): void {
    this.socket.close();
  }

  async waitFor(predicate: (frame: Frame) => boolean, label: string): Promise<Frame> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${label} did not arrive. Received: ${JSON.stringify(this.frames)}`);
  }

  dispatched(event: string): Frame[] {
    return this.frames.filter((frame) => frame.t === event);
  }

  sequences(): number[] {
    return this.frames.filter((frame) => frame.s !== undefined).map((frame) => frame.s ?? 0);
  }
}

async function userIdOf(cookie: string): Promise<string> {
  const response = await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } });
  return ((await response.json()) as { id: string }).id;
}

/** Friendship the real way: a request on one side and an acceptance on the other. */
async function becomeFriendsViaApi(cookieA: string, cookieB: string, idA: string): Promise<void> {
  const b = (await (
    await fetch(`${API}/api/v1/users/@me`, { headers: { cookie: cookieB } })
  ).json()) as { username: string };

  await fetch(`${API}/api/v1/users/@me/relationships`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: cookieA },
    body: JSON.stringify({ username: b.username }),
  });
  await fetch(`${API}/api/v1/users/@me/relationships/${idA}`, {
    method: 'PUT',
    headers: { ...ORIGIN, cookie: cookieB },
    body: JSON.stringify({ type: 'friend' }),
  });
}

/** The DM is what puts them in a shared guild, which is where the presence travels. */
async function openDmViaApi(cookie: string, recipientId: string): Promise<void> {
  await fetch(`${API}/api/v1/users/@me/channels`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({ recipientIds: [recipientId] }),
  });
}

/** Waits for the gateway to redeem the ticket, which is when the preparation starts. */
async function waitForTicketRedeemed(token: string): Promise<void> {
  // By time and not by number of attempts: with no pauses (publishing has to start as soon
  // as it is redeemed), 2000 queries were half a second locally and fell short on a loaded
  // CI machine.
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if ((await publisher.exists(`gw:ticket:${token}`)) === 0) return;
  }
  throw new Error('The gateway did not redeem the ticket.');
}

/** Publishes on the channel like the API would, but without going through it. */
async function publish(channel: string, event: GatewayEvent, data: unknown): Promise<void> {
  await publisher.publish(channel, JSON.stringify({ event, data }));
}

/** The mark a torn-down session leaves in its buffer (gateway-core's `markClosed`). */
const CLOSED_MARK = `{"gap":true,"s":${String(Number.MAX_SAFE_INTEGER)}}`;

async function isMarkedClosed(sessionId: string): Promise<boolean> {
  return (await publisher.lrange(`session:${sessionId}`, 0, -1)).includes(CLOSED_MARK);
}

/** Waits until the gateway has handled the close: its buffer carries the mark. */
async function waitForClosedMark(sessionId: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await isMarkedClosed(sessionId)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`The buffer of ${sessionId} was not marked closed.`);
}

/** Identifies on an instance and returns the client and its session. */
async function identifyOn(
  port: number,
  cookie: string,
): Promise<{ client: TestClient; sessionId: string }> {
  const client = new TestClient(port);
  const helloFrame = await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  const sessionId = (helloFrame.d as { sessionId: string }).sessionId;
  client.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookie) } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return { client, sessionId };
}

/**
 * A RESUME of a session whose connection already closed: what was published after the close
 * reached nobody, so it has to be INVALID_SESSION (and then a new READY), never a `RESUMED`
 * that silently lacks it.
 */
async function expectResumeRefused(
  port: number,
  cookie: string,
  sessionId: string,
  seq: number,
): Promise<void> {
  const client = new TestClient(port);
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO of the new one');
  client.send({ op: Opcode.RESUME, d: { token: await ticketFor(cookie), sessionId, seq } });

  const rejected = await client.waitFor(
    (frame) => frame.op === Opcode.INVALID_SESSION,
    'INVALID_SESSION',
  );
  expect(rejected.d).toBe(false);
  for (let attempt = 0; attempt < 40 && client.closeCode === null; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(client.closeCode).toBe(CloseCode.SESSION_EXPIRED);
  expect(client.frames.some((frame) => frame.t === GatewayEvent.RESUMED)).toBe(false);
  expect(client.dispatched(GatewayEvent.USER_UPDATE)).toEqual([]);
}

let gatewayA: ChildProcess | null = null;
let gatewayB: ChildProcess | null = null;
const publisher = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');

beforeAll(async () => {
  [gatewayA, gatewayB] = await Promise.all([
    startGateway(PORT_A),
    startGateway(PORT_B, {
      GATEWAY_METRICS_PORT: String(METRICS_B),
      GATEWAY_METRICS_HOST: '127.0.0.1',
    }),
  ]);
}, 30_000);

afterAll(async () => {
  gatewayA?.kill('SIGKILL');
  gatewayB?.kill('SIGKILL');
  await publisher.quit();
});

describe('gateway with two instances', () => {
  it('fans out through pubsub to sessions spread across different instances', async () => {
    const cookie = await signInAnonymously();

    const onA = new TestClient(PORT_A);
    await onA.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO on A');
    onA.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookie) } });
    await onA.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY on A');

    const onB = new TestClient(PORT_B);
    await onB.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO on B');
    onB.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookie) } });
    await onB.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY on B');

    await renameTo(cookie, 'Repartido');

    // The API publishes the event once; it reaches both instances through Valkey.
    for (const [client, label] of [
      [onA, 'A'],
      [onB, 'B'],
    ] as const) {
      const update = await client.waitFor(
        (frame) => frame.t === GatewayEvent.USER_UPDATE,
        `USER_UPDATE on ${label}`,
      );
      expect((update.d as { displayName: string }).displayName).toBe('Repartido');
    }

    onA.close();
    onB.close();
  }, 30_000);

  it('what is published while the READY is being prepared arrives, and arrives after it', async () => {
    // The READY is a snapshot of the state and taking it takes a few milliseconds. The
    // subscription is opened **before** taking it, so that nothing that happens in that
    // window is published with nobody listening; in exchange, events may arrive before
    // the client has the READY to interpret them with, so they are held and go out right
    // after it.
    //
    // Here we publish relentlessly during the whole preparation, starting as soon as the
    // gateway redeems the ticket. Whatever slips in during that window has to arrive, and
    // none of it may get ahead of the READY.
    const cookie = await signInAnonymously();
    const userId = await userIdOf(cookie);

    const client = new TestClient(PORT_A);
    await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');

    const token = await ticketFor(cookie);
    client.send({ op: Opcode.IDENTIFY, d: { token } });

    // The ticket is single-use and is deleted right when handling the IDENTIFY starts:
    // its disappearance marks the exact start of the preparation.
    await waitForTicketRedeemed(token);

    const until = Date.now() + 40;
    let published = 0;
    while (Date.now() < until) {
      published++;
      await publish(`user:${userId}`, GatewayEvent.USER_UPDATE, {
        id: userId,
        displayName: `Durante el arranque ${String(published)}`,
      });
    }

    await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');

    // Wait for the last one published, not the first to arrive: the queue takes a while to
    // drain and asserting on it half drained would say nothing.
    const last = `Durante el arranque ${String(published)}`;
    await client.waitFor(
      (frame) => (frame.d as { displayName?: string } | undefined)?.displayName === last,
      `the last of the ${String(published)} published during the preparation`,
    );

    // None ahead of the READY: before it the client doesn't even know who it is.
    const order = client.frames.map((frame) => frame.t);
    expect(order.indexOf(GatewayEvent.READY)).toBeLessThan(order.indexOf(GatewayEvent.USER_UPDATE));

    // And in the order they were published, without overtaking each other.
    const numbers = client
      .dispatched(GatewayEvent.USER_UPDATE)
      .map((frame) => Number((frame.d as { displayName: string }).displayName.split(' ').pop()));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));

    client.close();
  }, 30_000);

  it('when the last session closes, the others learn that they have left', async () => {
    // What everyone else saw was Postgres's `status` column, which says what the person
    // chose to appear as and doesn't notice they closed the window two hours ago. So
    // someone kept showing as "online" indefinitely.
    //
    // It takes two people who can see each other: the presence travels through the
    // channels of the shared guilds, which is where the people who care about it are.
    const cookieAna = await signInAnonymously();
    const cookieLuis = await signInAnonymously();
    const idAna = await userIdOf(cookieAna);
    const idLuis = await userIdOf(cookieLuis);

    await becomeFriendsViaApi(cookieAna, cookieLuis, idAna);
    await openDmViaApi(cookieAna, idLuis);

    const ana = new TestClient(PORT_A);
    await ana.waitFor((frame) => frame.op === Opcode.HELLO, "Ana's HELLO");
    ana.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookieAna) } });
    await ana.waitFor((frame) => frame.t === GatewayEvent.READY, "Ana's READY");

    // Luis comes in through the **other** instance: if this only worked within one, it
    // wouldn't work in production.
    const luis = new TestClient(PORT_B);
    await luis.waitFor((frame) => frame.op === Opcode.HELLO, "Luis's HELLO");
    luis.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookieLuis) } });
    await luis.waitFor((frame) => frame.t === GatewayEvent.READY, "Luis's READY");

    // Ana sees that Luis has connected.
    const joined = await ana.waitFor(
      (frame) =>
        frame.t === GatewayEvent.PRESENCE_UPDATE &&
        (frame.d as { userId: string }).userId === idLuis,
      "Luis's connection",
    );
    expect((joined.d as { status: string }).status).toBe('online');

    // And that he has left, which is what didn't happen.
    luis.close();
    const left = await ana.waitFor(
      (frame) =>
        frame.t === GatewayEvent.PRESENCE_UPDATE &&
        (frame.d as { userId: string }).userId === idLuis &&
        (frame.d as { status: string }).status === 'offline',
      "Luis's disconnection",
    );
    expect((left.d as { status: string }).status).toBe('offline');

    ana.close();
  }, 30_000);

  /**
   * A laptop that slept a couple of minutes: the sweep closed its connection, which took the
   * session's subscriptions with it, and the client comes back before the buffer's 180 s.
   * Before, the RESUME answered `RESUMED` without anything published in between.
   */
  it('resuming after the connection closed gets INVALID_SESSION, not a RESUMED missing events', async () => {
    const cookie = await signInAnonymously();
    const { client: old, sessionId } = await identifyOn(PORT_A, cookie);
    const seq = Math.max(...old.sequences());

    old.close();
    await waitForClosedMark(sessionId);
    // Published with the session torn down: no instance buffers it for that session.
    await renameTo(cookie, 'MientrasDormia');

    await expectResumeRefused(PORT_A, cookie, sessionId, seq);
  }, 30_000);

  it('the close on one instance also refuses the RESUME on the other one', async () => {
    const cookie = await signInAnonymously();
    const { client: old, sessionId } = await identifyOn(PORT_A, cookie);
    const seq = Math.max(...old.sequences());

    old.close();
    await waitForClosedMark(sessionId);
    await renameTo(cookie, 'EntreInstancias');

    await expectResumeRefused(PORT_B, cookie, sessionId, seq);
  }, 30_000);

  /**
   * The other side of the same rule: while the old connection is still open, the session is
   * still subscribed and buffering, so the RESUME replays what the client missed. And taking it
   * over doesn't mark it closed: the close of the old connection is no longer the session's.
   */
  it('resuming with the old connection still open replays what was missed and keeps the session resumable', async () => {
    const cookie = await signInAnonymously();
    const { client: old, sessionId } = await identifyOn(PORT_A, cookie);
    // The client processed up to the READY; what comes after was lost on the way.
    const seq = Math.max(...old.sequences());
    await renameTo(cookie, 'PerdidoEnElCamino');
    await old.waitFor(
      (frame) =>
        (frame.d as { displayName?: string } | undefined)?.displayName === 'PerdidoEnElCamino',
      'USER_UPDATE on the old one',
    );

    const fresh = new TestClient(PORT_A);
    await fresh.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO of the new one');
    fresh.send({ op: Opcode.RESUME, d: { token: await ticketFor(cookie), sessionId, seq } });
    await fresh.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED');
    expect(
      fresh
        .dispatched(GatewayEvent.USER_UPDATE)
        .map((frame) => (frame.d as { displayName: string }).displayName),
    ).toEqual(['PerdidoEnElCamino']);

    // The gateway closes the old one, and that close leaves no mark.
    for (let attempt = 0; attempt < 40 && old.closeCode === null; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(old.closeCode).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await isMarkedClosed(sessionId)).toBe(false);

    // So the session can be resumed again, with the old connection open, as many times as it takes.
    await renameTo(cookie, 'OtraVez');
    await fresh.waitFor(
      (frame) => (frame.d as { displayName?: string } | undefined)?.displayName === 'OtraVez',
      'USER_UPDATE on the new one',
    );
    const again = new TestClient(PORT_A);
    await again.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO of the third one');
    again.send({
      op: Opcode.RESUME,
      d: { token: await ticketFor(cookie), sessionId, seq: Math.max(...fresh.sequences()) },
    });
    await again.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED again');

    again.close();
    fresh.close();
  }, 30_000);

  it('when an instance dies, the client resumes on the other one without losing or duplicating', async () => {
    const cookie = await signInAnonymously();

    const first = new TestClient(PORT_A);
    const helloFrame = await first.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
    const sessionId = (helloFrame.d as { sessionId: string }).sessionId;

    first.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookie) } });
    await first.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');

    // Three more events: the client will say it only processed up to the first one.
    for (const name of ['Uno', 'Dos', 'Tres']) {
      await renameTo(cookie, name);
      await first.waitFor(
        (frame) => (frame.d as { displayName?: string } | undefined)?.displayName === name,
        `USER_UPDATE ${name}`,
      );
    }

    const beforeCrash = first.sequences();
    expect(beforeCrash).toEqual([1, 2, 3, 4]);

    // Hard crash of instance A, with no clean shutdown.
    gatewayA?.kill('SIGKILL');
    gatewayA = null;
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The client reconnects to B and says where it was: it processed up to s=2.
    const second = new TestClient(PORT_B);
    await second.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO after reconnecting');
    second.send({
      op: Opcode.RESUME,
      d: { token: await ticketFor(cookie), sessionId, seq: 2 },
    });

    await second.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED');

    const replayed = second.frames.filter(
      (frame) => frame.t === GatewayEvent.USER_UPDATE && frame.s !== undefined,
    );

    // Nothing lost: the two that were missing arrive.
    expect(replayed.map((frame) => frame.s)).toEqual([3, 4]);
    expect(replayed.map((frame) => (frame.d as { displayName: string }).displayName)).toEqual([
      'Dos',
      'Tres',
    ]);

    // No duplicates: nothing below the seq the client acknowledged.
    expect(second.sequences().filter((seq) => seq <= 2)).toEqual([]);

    // And the session is still alive on the new instance.
    await renameTo(cookie, 'DespuesDeReanudar');
    const after = await second.waitFor(
      (frame) =>
        (frame.d as { displayName?: string } | undefined)?.displayName === 'DespuesDeReanudar',
      'USER_UPDATE after resuming',
    );
    expect(after.s).toBeGreaterThan(4);

    second.close();
  }, 40_000);

  /**
   * After a network drop or a closed laptop, the client resumes before the sweep declares
   * the old connection dead. When that one went down, it took the already resumed session
   * with it: no subscriptions or heartbeats, and the client reconnecting all over again.
   */
  it('resuming with the old connection still open closes it and the new one stays alive', async () => {
    const cookie = await signInAnonymously();

    const old = new TestClient(PORT_B);
    const helloFrame = await old.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
    const sessionId = (helloFrame.d as { sessionId: string }).sessionId;
    old.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookie) } });
    await old.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');

    const fresh = new TestClient(PORT_B);
    await fresh.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO of the new one');
    fresh.send({
      op: Opcode.RESUME,
      d: { token: await ticketFor(cookie), sessionId, seq: Math.max(...old.sequences()) },
    });
    await fresh.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED');

    // The gateway closes the old one by itself…
    for (let attempt = 0; attempt < 40 && old.closeCode === null; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(old.closeCode).not.toBeNull();

    // …and that close doesn't touch the new one: it answers the heartbeat and keeps getting events.
    fresh.send({ op: Opcode.HEARTBEAT });
    await fresh.waitFor((frame) => frame.op === Opcode.HEARTBEAT_ACK, 'HEARTBEAT_ACK');
    await renameTo(cookie, 'TrasLaVieja');
    await fresh.waitFor(
      (frame) => (frame.d as { displayName?: string } | undefined)?.displayName === 'TrasLaVieja',
      'USER_UPDATE after the old one closed',
    );
    expect(fresh.closeCode).toBeNull();

    fresh.close();
  }, 30_000);

  it('the heartbeat keeps the session owner alive: it can be resumed after 3 minutes', async () => {
    const cookie = await signInAnonymously();

    const old = new TestClient(PORT_B);
    const helloFrame = await old.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
    const sessionId = (helloFrame.d as { sessionId: string }).sessionId;
    old.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookie) } });
    await old.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');

    // As if the 3 minutes since the IDENTIFY were about to be up: the owner expires now.
    await publisher.expire(`session:${sessionId}:user`, 2);
    old.send({ op: Opcode.HEARTBEAT });
    await old.waitFor((frame) => frame.op === Opcode.HEARTBEAT_ACK, 'HEARTBEAT_ACK');
    expect(await publisher.ttl(`session:${sessionId}:user`)).toBeGreaterThan(60);

    // Past the old deadline, resuming still works (before it gave INVALID_SESSION).
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const fresh = new TestClient(PORT_B);
    await fresh.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO of the new one');
    fresh.send({
      op: Opcode.RESUME,
      d: { token: await ticketFor(cookie), sessionId, seq: Math.max(...old.sequences()) },
    });
    await fresh.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED');

    old.close();
    fresh.close();
  }, 30_000);

  /**
   * How long the READY and the RESUME take, by phase (Klang 0.0.26, docs/01, "Medir el
   * READY"): the histograms in `/metrics`, one per phase plus the total.
   */
  it('measures the READY and the RESUME by phase in /metrics', async () => {
    const countOf = (text: string, metric: string, phase: string): number => {
      const line = text
        .split('\n')
        .find((row) => row.startsWith(`${metric}_count{phase="${phase}"} `));
      return line === undefined ? 0 : Number(line.split(' ')[1]);
    };
    const metricsOfB = async (): Promise<string> =>
      (await fetch(`http://127.0.0.1:${String(METRICS_B)}/metrics`)).text();
    const before = await metricsOfB();
    const cookie = await signInAnonymously();

    const first = new TestClient(PORT_B);
    const helloFrame = await first.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
    const sessionId = (helloFrame.d as { sessionId: string }).sessionId;
    first.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(cookie) } });
    await first.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');

    const second = new TestClient(PORT_B);
    await second.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO of the new one');
    second.send({
      op: Opcode.RESUME,
      d: { token: await ticketFor(cookie), sessionId, seq: Math.max(...first.sequences()) },
    });
    await second.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED');

    const after = await metricsOfB();
    for (const phase of [
      'ticket',
      'account',
      'subscribe',
      'queries',
      'presence',
      'session',
      'serialize',
      'write',
      'total',
    ]) {
      expect(countOf(after, 'dc_gateway_ready_seconds', phase), phase).toBe(
        countOf(before, 'dc_gateway_ready_seconds', phase) + 1,
      );
    }
    for (const phase of [
      'ticket',
      'account',
      'owner',
      'subscribe',
      'buffer',
      'replay',
      'session',
      'write',
      'total',
    ]) {
      expect(countOf(after, 'dc_gateway_resume_seconds', phase), phase).toBe(
        countOf(before, 'dc_gateway_resume_seconds', phase) + 1,
      );
    }
    expect(after).toContain('# TYPE dc_gateway_ready_seconds histogram');
    expect(after).toMatch(/dc_gateway_ready_seconds_bucket\{phase="total",le="1"\} \d+/);

    first.close();
    second.close();
  }, 30_000);

  it('rejects resuming a session that does not exist', async () => {
    const cookie = await signInAnonymously();

    const client = new TestClient(PORT_B);
    await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
    client.send({
      op: Opcode.RESUME,
      d: { token: await ticketFor(cookie), sessionId: 'sesion-que-no-existe', seq: 0 },
    });

    const rejected = await client.waitFor(
      (frame) => frame.op === Opcode.INVALID_SESSION,
      'INVALID_SESSION',
    );
    expect(rejected.d).toBe(false);

    for (let attempt = 0; attempt < 40 && client.closeCode === null; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(client.closeCode).toBe(CloseCode.SESSION_EXPIRED);
  }, 30_000);
});
