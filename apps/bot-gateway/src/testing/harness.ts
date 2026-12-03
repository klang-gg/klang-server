/**
 * What the bot gateway's integration tests share (tests only, not in the build): a real bot
 * gateway from `dist/`, the API of the root `.env` to create people, servers, applications and
 * installs, and a minimal bot client that speaks the protocol and decompresses `zlib-stream` and
 * `zstd-stream` with `node:zlib`, as the libraries do.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  constants,
  createInflate,
  createZstdDecompress,
  type Inflate,
  type ZstdDecompress,
} from 'node:zlib';

import { createDatabase, schema } from '@klang/db';
import { DEVELOPER_TERMS_VERSION } from '@klang/shared';
import { botIdentifyLockKey } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';

export const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'a-long-enough-password';
const ENTRY = fileURLToPath(new URL('../../dist/index.js', import.meta.url));

export const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });
export const valkey = new Valkey(process.env['VALKEY_URL'] ?? '');

export async function closeHarness(): Promise<void> {
  await Promise.all([sql.end(), valkey.quit()]);
}

// --- The bot gateway ----------------------------------------------------------------------

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

export async function startBotGateway(
  port: number,
  extra: Record<string, string> = {},
): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      BOT_GATEWAY_PORT: String(port),
      BOT_GATEWAY_PUBLIC_URL: `ws://localhost:${String(port)}`,
      LOG_LEVEL: 'warn',
      ...extra,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const died = new Promise<never>((_, reject) => {
    child.once('exit', (code, signal) => {
      reject(new Error(`The bot gateway exited (${String(code ?? signal)}).`));
    });
  });
  died.catch(() => undefined);
  await Promise.race([waitForHealth(port), died]);
  return child;
}

async function waitForHealth(port: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const response = await fetch(`http://localhost:${String(port)}/health`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The bot gateway on port ${String(port)} did not start.`);
}

// --- People, servers and bots through the API -----------------------------------------------

export interface Person {
  readonly cookie: string;
  readonly id: string;
}

export async function createPerson(): Promise<Person> {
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
      username: `bg${suffix}`,
      displayName: 'Bot gateway tester',
      email: `bg${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

export function as(person: Person) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: person.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
    };
  };
}

export interface Bot {
  /** Internal id (also its user's). */
  readonly id: string;
  readonly compatId: string;
  token: string;
  readonly name: string;
}

/** A developer on the beta's list, with the terms accepted. */
export async function createDeveloper(): Promise<Person> {
  const person = await createPerson();
  await db
    .insert(schema.botDevelopers)
    .values({ userId: BigInt(person.id) })
    .onConflictDoNothing();
  const accepted = await as(person)('PUT', '/api/v1/users/@me/developer/terms', {
    version: DEVELOPER_TERMS_VERSION,
  });
  if (accepted.status !== 200) throw new Error(`Terms: HTTP ${String(accepted.status)}`);
  return person;
}

export async function createBot(
  owner: Person,
  intents: { guildMembers?: boolean; messageContent?: boolean } = {},
): Promise<Bot> {
  const name = `Bot ${Math.random().toString(36).slice(2, 8)}`;
  const created = await as(owner)('POST', '/api/v1/applications', { name });
  if (created.status !== 201) {
    throw new Error(`Application: HTTP ${String(created.status)} ${JSON.stringify(created.body)}`);
  }
  const application = created.body['application'] as { id: string; compatId: string };
  if (intents.guildMembers === true || intents.messageContent === true) {
    const patched = await as(owner)('PATCH', `/api/v1/applications/${application.id}`, {
      intents,
    });
    if (patched.status !== 200) throw new Error(`Intents: HTTP ${String(patched.status)}`);
  }
  return {
    id: application.id,
    compatId: application.compatId,
    token: created.body['token'] as string,
    name,
  };
}

export async function resetToken(owner: Person, bot: Bot): Promise<string> {
  const reset = await as(owner)('POST', `/api/v1/applications/${bot.id}/bot/reset-token`, {
    password: PASSWORD,
  });
  if (reset.status !== 200) {
    throw new Error(`Reset: HTTP ${String(reset.status)} ${JSON.stringify(reset.body)}`);
  }
  return reset.body['token'] as string;
}

export interface TestServer {
  readonly id: string;
  readonly general: string;
  readonly everyone: string;
}

export async function createGuild(owner: Person, name = 'Bots'): Promise<TestServer> {
  const server = (await as(owner)('POST', '/api/v1/guilds', { name })).body as {
    id: string;
    channels: { id: string; type: string }[];
    roles: { id: string; isEveryone: boolean }[];
  };
  return {
    id: server.id,
    general: server.channels.find((channel) => channel.type === 'text')?.id ?? '',
    everyone: server.roles.find((role) => role.isEveryone)?.id ?? '',
  };
}

/** Discord's VIEW_CHANNEL | SEND_MESSAGES | READ_MESSAGE_HISTORY. */
export const BASIC_PERMISSIONS = String((1n << 10n) | (1n << 11n) | (1n << 16n));

/** Installs the bot with `permissions` (Discord's bits, decimal; the basic ones by default). */
export async function install(
  owner: Person,
  bot: Bot,
  guildId: string,
  permissions = BASIC_PERMISSIONS,
): Promise<void> {
  const installed = await as(owner)('POST', '/api/v1/oauth2/authorize', {
    clientId: bot.compatId,
    guildId,
    permissions,
    scope: 'bot',
  });
  if (installed.status !== 201 && installed.status !== 200) {
    throw new Error(`Install: HTTP ${String(installed.status)} ${JSON.stringify(installed.body)}`);
  }
}

/** Lets the bot identify again right away (one `IDENTIFY` every 5 s per application). */
export async function allowIdentify(bot: Bot): Promise<void> {
  await valkey.del(botIdentifyLockKey(bot.id));
}

// --- The bot client -------------------------------------------------------------------------

export interface Frame {
  op: number;
  t?: string | null;
  s?: number | null;
  d?: unknown;
}

/** Decompresses each message with the connection's context, as a library does. */
class Decoder {
  private readonly stream: Inflate | ZstdDecompress;
  private chunks: Buffer[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  /** Each compressed message as it arrived, to check zlib's suffix. */
  readonly raw: Buffer[] = [];

  constructor(private readonly kind: 'zlib-stream' | 'zstd-stream') {
    this.stream = kind === 'zlib-stream' ? createInflate() : createZstdDecompress();
    this.stream.on('data', (chunk: Buffer) => this.chunks.push(chunk));
  }

  decode(data: Buffer): Promise<string> {
    this.raw.push(data);
    const next = this.queue.then(
      () =>
        new Promise<string>((resolve, reject) => {
          this.stream.write(data);
          this.stream.flush(
            this.kind === 'zlib-stream' ? constants.Z_SYNC_FLUSH : constants.ZSTD_e_flush,
            () => {
              const text = Buffer.concat(this.chunks).toString('utf8');
              this.chunks = [];
              if (text === '') reject(new Error('nothing decompressed'));
              else resolve(text);
            },
          );
        }),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export class BotClient {
  readonly frames: Frame[] = [];
  closeCode: number | null = null;
  readonly decoder: Decoder | null;
  private readonly socket: WebSocket;
  private readonly closed: Promise<number>;

  /** `headers`: sent with the upgrade, as a proxy would (`X-Forwarded-For`). */
  constructor(port: number, query = '?v=10&encoding=json', headers: Record<string, string> = {}) {
    const compress = /compress=(zlib-stream|zstd-stream)/.exec(query)?.[1] as
      'zlib-stream' | 'zstd-stream' | undefined;
    this.decoder = compress === undefined ? null : new Decoder(compress);
    // Node's WebSocket (undici) takes headers as a second argument's field.
    this.socket = new WebSocket(`ws://localhost:${String(port)}/${query}`, { headers });
    this.socket.binaryType = 'arraybuffer';
    this.socket.addEventListener('message', (event) => {
      const data = (event as { data: unknown }).data;
      if (typeof data === 'string') {
        this.frames.push(JSON.parse(data) as Frame);
      } else if (this.decoder !== null) {
        void this.decoder.decode(Buffer.from(data as ArrayBuffer)).then((text) => {
          this.frames.push(JSON.parse(text) as Frame);
        });
      }
    });
    this.closed = new Promise((resolve) => {
      this.socket.addEventListener('close', (event) => {
        this.closeCode = (event as { code: number }).code;
        resolve(this.closeCode);
      });
    });
  }

  send(op: number, d: unknown): void {
    this.socket.send(JSON.stringify({ op, d }));
  }

  sendRaw(text: string): void {
    this.socket.send(text);
  }

  close(code = 4999): void {
    this.socket.close(code);
  }

  /** The highest `s` seen. */
  get seq(): number {
    return this.frames.reduce((max, frame) => Math.max(max, frame.s ?? 0), 0);
  }

  async waitFor(predicate: (frame: Frame) => boolean, label: string, ms = 5000): Promise<Frame> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(
      `${label} did not arrive. Got: ${this.frames.map((f) => f.t ?? `op${String(f.op)}`).join(', ')}`,
    );
  }

  /** Waits a moment and says whether anything matching arrived (for "nothing arrives"). */
  async arrives(predicate: (frame: Frame) => boolean, ms = 600): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return this.frames.some(predicate);
  }

  waitClose(ms = 5000): Promise<number> {
    return Promise.race([
      this.closed,
      new Promise<number>((_, reject) =>
        setTimeout(() => {
          reject(new Error('the connection did not close'));
        }, ms),
      ),
    ]);
  }

  dispatches(t: string): Frame[] {
    return this.frames.filter((frame) => frame.t === t);
  }
}

/** Every intent but the privileged ones. */
export const BASIC_INTENTS = (1 << 0) | (1 << 9) | (1 << 10) | (1 << 12);
export const GUILD_MEMBERS = 1 << 1;
export const MESSAGE_CONTENT = 1 << 15;

/** Connects, waits for HELLO and identifies. */
export async function identify(
  port: number,
  bot: Bot,
  intents: number,
  extra: Record<string, unknown> = {},
  query?: string,
): Promise<BotClient> {
  await allowIdentify(bot);
  const client = new BotClient(port, query);
  await client.waitFor((frame) => frame.op === 10, 'HELLO');
  client.send(2, {
    token: bot.token,
    intents,
    properties: { os: 'linux', browser: 'test', device: 'test' },
    ...extra,
  });
  return client;
}
