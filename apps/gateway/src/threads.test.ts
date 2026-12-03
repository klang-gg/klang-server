import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GatewayEvent, Opcode } from '@klang/protocol';
import { Permission } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getTestPort } from './testing/ports.js';

/**
 * Public threads in the gateway (Klang 0.0.24, docs/03, threads): their events reach whoever
 * sees their channel (the envelope's `visibleIn`) and nobody else, and the `READY` brings the
 * followed ones. Like permissions.test.ts: a real gateway of its own, the API in `.env`.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };
// Its own free one: so it doesn't clash with another test's nor with that of a development
// stack running on the same machine.
const PORT = await getTestPort('GATEWAY_TEST_PORT_THREADS');

const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  s?: number;
  d?: unknown;
}

function startGateway(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(port),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(port)}`,
      // `info`: in CI, if it doesn't start, you can see how far it got (leasing, listening).
      LOG_LEVEL: 'info',
    },
    // The gateway's output, in sight: in CI it's the only thing that explains an odd failure.
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const died = new Promise<never>((_, reject) => {
    child.once('exit', (code, signal) => {
      reject(new Error(`The gateway on port ${String(port)} exited (${String(code ?? signal)}).`));
    });
  });

  // Killing it in `afterAll` also makes it exit: that's no longer a failure.
  died.catch(() => undefined);
  return Promise.race([waitForHealth(port), died]).then(() => child);
}

async function waitForHealth(port: number): Promise<void> {
  // Up to 20 s: in CI it starts while the API tests are running at the same time.
  for (let attempt = 0; attempt < 200; attempt++) {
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

interface User {
  readonly cookie: string;
  readonly id: string;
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
  };

  return { cookie, id: me.id };
}

/** Creating servers requires a registered account (docs/00). */
async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `g${suffix}`,
      displayName: 'Probador',
      email: `g${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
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

async function ticketFor(cookie: string): Promise<string> {
  const response = await fetch(`${API}/api/v1/gateway/ticket`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: '{}',
  });
  return ((await response.json()) as { token: string }).token;
}

/** Minimal client that keeps everything that arrives, to be able to assert on it. */
class TestClient {
  readonly frames: Frame[] = [];
  private readonly socket: WebSocket;

  constructor(port: number) {
    this.socket = new WebSocket(`ws://localhost:${String(port)}/?v=1&encoding=json`);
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

  async waitFor(predicate: (frame: Frame) => boolean, label: string): Promise<Frame> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${label} did not arrive.`);
  }

  /** Everything received from a given channel. */
  fromChannel(channelId: string): Frame[] {
    return this.frames.filter(
      (frame) => (frame.d as { channelId?: string } | undefined)?.channelId === channelId,
    );
  }
}

let gateway: ChildProcess | null = null;

beforeAll(async () => {
  gateway = await startGateway(PORT);
}, 30_000);

afterAll(() => {
  gateway?.kill('SIGKILL');
});

async function connect(user: User): Promise<{ client: TestClient; ready: Frame }> {
  const client = new TestClient(PORT);
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token: await ticketFor(user.cookie) } });
  const ready = await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return { client, ready };
}

describe('threads (docs/03, threads)', () => {
  it('a thread’s events reach whoever sees its channel, and nobody else', async () => {
    const ana = await createUser();
    await register(ana);
    const luis = await createUser();
    const asAna = actingAs(ana);
    const asLuis = actingAs(luis);

    const server = (await asAna('POST', '/api/v1/guilds', { name: 'Hilos' })).body as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
    const everyone = server.roles.find((role) => role.isEveryone)?.id ?? '';
    const hidden = String(
      (
        await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
          type: 'text',
          name: 'hidden',
        })
      ).body?.['id'],
    );
    const code = String(
      (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    await asLuis('POST', `/api/v1/invites/${code}`);
    await asAna('PUT', `/api/v1/channels/${hidden}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.VIEW_CHANNEL.toString(),
    });

    const { client } = await connect(luis);

    // A thread in each channel.
    const open = String(
      (await asAna('POST', `/api/v1/channels/${general}/threads`, { name: 'Open' })).body?.['id'],
    );
    const secret = String(
      (await asAna('POST', `/api/v1/channels/${hidden}/threads`, { name: 'Secret' })).body?.['id'],
    );
    await asAna('POST', `/api/v1/channels/${secret}/messages`, { content: 'not for Luis' });
    await asAna('POST', `/api/v1/channels/${open}/messages`, { content: 'for everyone' });

    await client.waitFor(
      (frame) => frame.t === GatewayEvent.THREAD_CREATE && (frame.d as { id?: string }).id === open,
      'the open thread’s THREAD_CREATE',
    );
    const message = await client.waitFor(
      (frame) =>
        frame.t === GatewayEvent.MESSAGE_CREATE &&
        (frame.d as { content?: string }).content === 'for everyone',
      'the open thread’s message',
    );
    expect((message.d as { channelId: string }).channelId).toBe(open);
    // The envelope's `visibleIn` stays in the gateway.
    expect(JSON.stringify(message)).not.toContain('visibleIn');

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(client.frames.some((frame) => JSON.stringify(frame.d ?? {}).includes('Secret'))).toBe(
      false,
    );
    expect(
      client.frames.some((frame) => JSON.stringify(frame.d ?? {}).includes('not for Luis')),
    ).toBe(false);
    expect(client.fromChannel(secret)).toHaveLength(0);
    client.close();
  }, 60_000);

  it('the READY brings the active threads you follow, of channels you see, with their read state', async () => {
    const ana = await createUser();
    await register(ana);
    const asAna = actingAs(ana);
    const server = (await asAna('POST', '/api/v1/guilds', { name: 'Seguidos' })).body as {
      id: string;
      channels: { id: string; type: string }[];
    };
    const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
    const thread = String(
      (await asAna('POST', `/api/v1/channels/${general}/threads`, { name: 'Followed' })).body?.[
        'id'
      ],
    );
    await asAna('POST', `/api/v1/channels/${thread}/messages`, { content: 'hello' });

    const { client, ready } = await connect(ana);
    const payload = ready.d as {
      guilds: { id: string; threads?: { id: string; following?: boolean; parentId: string }[] }[];
      readStates: { channelId: string }[];
    };
    const guild = payload.guilds.find((g) => g.id === server.id);
    expect(guild?.threads?.map((t) => [t.id, t.parentId, t.following])).toEqual([
      [thread, general, true],
    ]);
    expect(payload.readStates.some((state) => state.channelId === thread)).toBe(true);
    client.close();
  }, 60_000);
});
