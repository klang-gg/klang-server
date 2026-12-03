import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { schema, eq } from '@klang/db';
import {
  CommandOptionType as T,
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  generate,
  interactionsChannel,
  toCompatId,
  type Application,
  type CommandOption,
  type CreatedApplication,
  type GuildBot,
  type Message,
} from '@klang/shared';
import { COMMANDS_INVALIDATION_CHANNEL } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Interactions delivered over HTTP (Klang 0.0.26, U5; docs/12, 6.2 and 12.4; docs/09, outbound
 * requests) against the API of the `.env`, which must have `INTERACTIONS_ALLOW_LOCAL=true`: the
 * bot is a plain HTTP server in this process that checks every request the way
 * `discord-interactions` does (WebCrypto's Ed25519 over `timestamp + body`), and answers what each
 * test tells it to. The person's events are read from Valkey's channels, which is what the
 * gateway forwards. Covers the key, the URL's check on saving (good, bad and half-good
 * endpoints, closed addresses), each answer in the body (4, 5, ephemeral, 8), the failures (an
 * error status, no answer, too slow, not JSON) and that the gateway gets nothing.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'a-long-enough-password';

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly body: T;
}
interface Event {
  readonly channel: string;
  readonly event: string;
  readonly data: Json;
}

/** A request the bot got, with whether its signature checked out. */
interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: Json;
  readonly verified: boolean;
}

/** What the bot answers a request: a status, a body (text as is, else JSON) and a delay. */
interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly delayMs?: number;
}

const compat = (id: string | bigint): string => toCompatId(BigInt(id)).toString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
      username: `h${suffix}`,
      displayName: 'HTTP tester',
      email: `h${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) throw new Error(`Could not register (${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User) {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        'accept-language': 'es-ES',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function asBot<T = Json>(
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
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

/** A request as the libraries send it to the interaction routes: no `Authorization`. */
async function asApp(method: string, path: string, body?: unknown): Promise<Answer<Json>> {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as Json };
}

/**
 * What `discord-interactions`' `verifyKey` does, by hand: the public key imported raw from hex,
 * the hex signature, Ed25519 over the timestamp's bytes followed by the body's.
 */
async function verifyLikeTheLibrary(
  publicKeyHex: string,
  signatureHex: string,
  timestamp: string,
  body: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(publicKeyHex, 'hex'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      Buffer.from(signatureHex, 'hex'),
      Buffer.from(timestamp + body, 'utf8'),
    );
  } catch {
    return false;
  }
}

async function insertCommand(
  applicationId: string,
  seed: { name: string; options?: CommandOption[] },
): Promise<string> {
  const id = generate();
  await db.insert(schema.applicationCommands).values({
    id,
    applicationId: BigInt(applicationId),
    guildId: null,
    type: 1,
    name: seed.name,
    description: 'A command',
    options: seed.options ?? [],
    version: generate(),
  });
  return id.toString();
}

describe('interactions over HTTP', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let botId: string;
  let botToken: string;
  let verifyKey: string;
  const commands: Record<string, string> = {};
  let listener: Valkey;
  const byGateway: Json[] = [];
  const events: Event[] = [];

  // --- The bot ---
  let bot: Server;
  let botUrl: string;
  const received: Received[] = [];
  /** How the bot answers: by default, as a correct bot (PONG, 401 when the signature is bad). */
  let answer: (request: Received) => Reply | Promise<Reply> = correct;

  function correct(request: Received): Reply {
    if (!request.verified) return { status: 401, body: 'invalid request signature' };
    if (request.body['type'] === 1) return { status: 200, body: { type: 1 } };
    return { status: 200, body: { type: 4, data: { content: '🎲 4' } } };
  }

  async function versionOf(id: string): Promise<string> {
    const [row] = await db
      .select({ version: schema.applicationCommands.version })
      .from(schema.applicationCommands)
      .where(eq(schema.applicationCommands.id, BigInt(id)))
      .limit(1);
    return row?.version.toString() ?? '';
  }

  /** Ana uses a command; the interaction as the bot got it. */
  async function use(command: string, extra: Json = {}): Promise<{ id: string; payload: Json }> {
    const nonce = `n-${Math.random().toString(36).slice(2, 10)}`;
    const used = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
      kind: 'command',
      commandId: commands[command],
      commandVersion: await versionOf(commands[command] ?? '0'),
      channelId: general,
      nonce,
      ...extra,
    });
    expect(used.status).toBe(201);
    const id = used.body.id;
    await expect
      .poll(() => received.some((r) => r.body['id'] === compat(id)), { timeout: 3000 })
      .toBe(true);
    const request = received.find((r) => r.body['id'] === compat(id));
    return { id, payload: request?.body ?? {} };
  }

  function eventsOf(id: string): Event[] {
    return events.filter(
      (e) =>
        e.data['id'] === id || (e.data['interactionMetadata'] as Json | undefined)?.['id'] === id,
    );
  }

  async function waitForEvent(id: string, event: string, timeout = 3000): Promise<Event> {
    await expect.poll(() => eventsOf(id).some((e) => e.event === event), { timeout }).toBe(true);
    const found = eventsOf(id).find((e) => e.event === event);
    if (found === undefined) throw new Error(`no ${event}`);
    return found;
  }

  async function setUrl(url: string | null) {
    return asAna<Application & { code?: number; details?: Json }>(
      'PUT',
      `/api/v1/applications/${botId}/interactions-endpoint`,
      { url },
    );
  }

  async function clearLimits(): Promise<void> {
    await valkey.del(
      `rl:global:${ana.id}`,
      `rl:interaction:${ana.id}`,
      `rl:interaction-autocomplete:${ana.id}`,
      `rl:application-manage:${ana.id}`,
      `rl:interactions-url-check:${botId}`,
    );
  }

  beforeAll(async () => {
    bot = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        void (async () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const verified = await verifyLikeTheLibrary(
            verifyKey,
            String(request.headers['x-signature-ed25519'] ?? ''),
            String(request.headers['x-signature-timestamp'] ?? ''),
            text,
          );
          const got: Received = {
            headers: request.headers,
            body: JSON.parse(text) as Json,
            verified,
          };
          received.push(got);
          const reply = await answer(got);
          if (reply.delayMs !== undefined) await sleep(reply.delayMs);
          const body =
            reply.body === undefined
              ? ''
              : typeof reply.body === 'string'
                ? reply.body
                : JSON.stringify(reply.body);
          response.writeHead(reply.status, {
            'content-type': typeof reply.body === 'string' ? 'text/plain' : 'application/json',
          });
          response.end(body);
        })().catch(() => {
          response.destroy();
        });
      });
    });
    await new Promise<void>((resolve) => bot.listen(0, '127.0.0.1', resolve));
    botUrl = `http://127.0.0.1:${String((bot.address() as AddressInfo).port)}/interactions`;

    [ana, luis] = await Promise.all([createUser(), createUser()]);
    asAna = as(ana);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const guild = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'HTTP bots' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';

    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Dado HTTP',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    botId = created.body.application.id;
    botToken = created.body.token;
    verifyKey = created.body.application.verifyKey;
    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: String(DiscordPermission.VIEW_CHANNEL | DiscordPermission.SEND_MESSAGES),
    });
    expect(installed.status).toBe(201);

    commands['dado'] = await insertCommand(botId, {
      name: 'dado',
      options: [{ type: T.INTEGER, name: 'caras', description: 'Caras', required: true }],
    });
    commands['buscar'] = await insertCommand(botId, {
      name: 'buscar',
      options: [{ type: T.STRING, name: 'texto', description: 'Texto', autocomplete: true }],
    });
    await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify({ applicationId: botId }));
    await sleep(100);

    listener = new Valkey(process.env['VALKEY_URL'] ?? '');
    listener.on('message', (channel: string, raw: string) => {
      if (channel === interactionsChannel(botId)) {
        byGateway.push((JSON.parse(raw) as { d: Json }).d);
        return;
      }
      const parsed = JSON.parse(raw) as { event: string; data: Json };
      events.push({ channel, event: parsed.event, data: parsed.data });
    });
    await listener.subscribe(interactionsChannel(botId), `user:${ana.id}`, `guild:${server}`);
    await clearLimits();
  }, 60_000);

  beforeEach(async () => {
    answer = correct;
    await clearLimits();
  });

  afterAll(async () => {
    await listener.quit();
    await new Promise((resolve) => bot.close(resolve));
    await sql.end();
    valkey.disconnect();
  });

  describe('the key', () => {
    it('every application has one from the start, the same in the portal and in /api/v10', async () => {
      expect(verifyKey).toMatch(/^[0-9a-f]{64}$/);
      const again = await asAna<Application>('GET', `/api/v1/applications/${botId}`);
      expect(again.body.verifyKey).toBe(verifyKey);
      expect(again.body.interactionsEndpointUrl).toBeNull();
      for (const path of ['/applications/@me', '/oauth2/applications/@me']) {
        const read = await asBot(botToken, 'GET', path);
        expect(read.status).toBe(200);
        expect(read.body['verify_key']).toBe(verifyKey);
        expect(read.body['interactions_endpoint_url']).toBeNull();
      }
    });

    it('an application of 0.0.25, without a pair, gets one the first time it’s shown', async () => {
      await db
        .update(schema.applications)
        .set({ verifyKey: null, signingKeyEncrypted: null })
        .where(eq(schema.applications.id, BigInt(botId)));
      const [first, second] = await Promise.all([
        asAna<Application>('GET', `/api/v1/applications/${botId}`),
        asBot(botToken, 'GET', '/applications/@me'),
      ]);
      expect(first.body.verifyKey).toMatch(/^[0-9a-f]{64}$/);
      // Two at once made one: both read the winner's.
      expect(second.body['verify_key']).toBe(first.body.verifyKey);
      const [row] = await db
        .select({
          key: schema.applications.verifyKey,
          blob: schema.applications.signingKeyEncrypted,
        })
        .from(schema.applications)
        .where(eq(schema.applications.id, BigInt(botId)))
        .limit(1);
      expect(row?.key).toBe(first.body.verifyKey);
      expect(row?.blob).not.toBeNull();
      verifyKey = first.body.verifyKey;
    });
  });

  describe('saving the URL: Discord’s check', () => {
    it('a correct bot: a signed PING gets PONG, a badly signed one 401; saved', async () => {
      received.length = 0;
      const saved = await setUrl(botUrl);
      expect(saved.status).toBe(200);
      expect(saved.body.interactionsEndpointUrl).toBe(botUrl);
      expect(received).toHaveLength(2);
      const [good, bad] = received;
      expect(good?.verified).toBe(true);
      expect(good?.body).toMatchObject({ type: 1, application_id: compat(botId), version: 1 });
      expect(bad?.verified).toBe(false);
      expect(good?.headers['content-type']).toBe('application/json');
      expect(good?.headers['user-agent']).toMatch(/^Klang-Interactions\//);
      expect(good?.headers['x-signature-ed25519']).toMatch(/^[0-9a-f]{128}$/);
      expect(Number(good?.headers['x-signature-timestamp'])).toBeCloseTo(Date.now() / 1000, -1);
      // The bot sees it too, as Discord's libraries read it.
      const read = await asBot(botToken, 'GET', '/applications/@me');
      expect(read.body['interactions_endpoint_url']).toBe(botUrl);
    });

    it('half-good: one that answers PONG without checking the signature is refused', async () => {
      answer = (request) =>
        request.body['type'] === 1 ? { status: 200, body: { type: 1 } } : { status: 204 };
      const refused = await setUrl(`${botUrl}?lazy`);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe(2120);
      expect(refused.body.details).toEqual({ check: 'bad_signature', status: 200 });
      // The saved one stays.
      const current = await asAna<Application>('GET', `/api/v1/applications/${botId}`);
      expect(current.body.interactionsEndpointUrl).toBe(botUrl);
    });

    it('bad: an error, something that isn’t a PONG, too slow', async () => {
      answer = () => ({ status: 500, body: 'oops' });
      expect((await setUrl(`${botUrl}?a`)).body.details).toEqual({ check: 'ping', status: 500 });
      answer = () => ({ status: 200, body: { type: 4 } });
      expect((await setUrl(`${botUrl}?b`)).body.details).toEqual({ check: 'ping', status: 200 });
      answer = () => ({ status: 200, body: 'pong' });
      expect((await setUrl(`${botUrl}?c`)).body.details).toEqual({ check: 'ping', status: 200 });
      answer = () => ({ status: 200, body: { type: 1 }, delayMs: 6000 });
      expect((await setUrl(`${botUrl}?d`)).body.details).toEqual({ check: 'timeout' });
    }, 20_000);

    it('closed addresses and URLs Klang never sends to, before asking anything', async () => {
      received.length = 0;
      const cases: [string, string][] = [
        ['https://10.0.0.5/interactions', 'closed_address'],
        ['https://169.254.169.254/latest/meta-data/', 'closed_address'],
        ['https://192.168.1.20/i', 'closed_address'],
        ['https://100.100.100.200/i', 'closed_address'],
        ['https://[fd00::1]/i', 'closed_address'],
        ['http://bot.example.com/i', 'invalid_url'],
        ['http://10.0.0.5:8080/i', 'invalid_url'],
        ['https://user:secret@bot.example.com/i', 'invalid_url'],
        ['https://93.184.215.14:8443/i', 'invalid_url'],
        ['ftp://bot.example.com/i', 'invalid_url'],
        ['not a url', 'invalid_url'],
        ['https://intranet/i', 'invalid_url'],
      ];
      for (const [url, check] of cases) {
        const refused = await setUrl(url);
        expect(refused.status, url).toBe(400);
        expect(refused.body.details, url).toEqual({ check });
      }
      expect(received).toHaveLength(0);
    });

    it('only its owner; a name that doesn’t resolve is unreachable; 10 checks every 10 minutes', async () => {
      const luisTries = await as(luis)(
        'PUT',
        `/api/v1/applications/${botId}/interactions-endpoint`,
        {
          url: botUrl,
        },
      );
      expect(luisTries.status).toBe(403);
      const nowhere = await setUrl('https://nothing-here.invalid/i');
      expect(nowhere.body.details).toEqual({ check: 'unreachable' });
      // A host with "port" in its name is still a host that didn't resolve, not a bad port.
      const support = await setUrl('https://support.nothing-here.invalid/i');
      expect(support.body.details).toEqual({ check: 'unreachable' });
      await valkey.del(`rl:interactions-url-check:${botId}`);
      answer = () => ({ status: 500 });
      for (let i = 0; i < 10; i++) {
        expect((await setUrl(`${botUrl}?${String(i)}`)).status).toBe(400);
      }
      const limited = await setUrl(`${botUrl}?11`);
      expect(limited.status).toBe(429);
      // Clearing it isn't a check: it never waits.
      await valkey.del(`rl:application-manage:${ana.id}`);
      expect((await setUrl(null)).status).toBe(200);
      expect((await setUrl(botUrl)).status).toBe(429);
    }, 20_000);

    it('by PATCH /api/v10/applications/@me, with the same check and Discord’s 50035', async () => {
      answer = (request) =>
        request.body['type'] === 1 ? { status: 200, body: { type: 1 } } : { status: 200 };
      const refused = await asBot(botToken, 'PATCH', '/applications/@me', {
        interactions_endpoint_url: `${botUrl}?lazy`,
      });
      expect(refused.status).toBe(400);
      expect(refused.body['code']).toBe(50035);
      expect(refused.body['errors']).toMatchObject({
        interactions_endpoint_url: {
          _errors: [{ code: 'APPLICATION_INTERACTIONS_ENDPOINT_URL_INVALID' }],
        },
      });
      answer = correct;
      const saved = await asBot(botToken, 'PATCH', '/applications/@me', {
        interactions_endpoint_url: botUrl,
      });
      expect(saved.status).toBe(200);
      expect(saved.body['interactions_endpoint_url']).toBe(botUrl);
      expect(saved.body['verify_key']).toBe(verifyKey);
      const other = await asBot(botToken, 'PATCH', '/applications/@me', { description: 'x' });
      expect(other.status).toBe(400);
      const cleared = await asBot(botToken, 'PATCH', '/applications/@me', {
        interactions_endpoint_url: null,
      });
      expect(cleared.body['interactions_endpoint_url']).toBeNull();
      expect((await setUrl(botUrl)).status).toBe(200);
    });
  });

  describe('delivering an interaction', () => {
    beforeAll(async () => {
      await clearLimits();
      expect((await setUrl(botUrl)).status).toBe(200);
      await sleep(100);
    });

    it('signed, in Discord’s shape, and the gateway gets nothing; 4 in the body is the answer', async () => {
      byGateway.length = 0;
      const { id, payload } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const request = received.find((r) => r.body['id'] === compat(id));
      expect(request?.verified).toBe(true);
      expect(payload).toMatchObject({
        type: 2,
        application_id: compat(botId),
        data: { name: 'dado', options: [{ name: 'caras', value: 6 }] },
        channel_id: compat(general),
        guild_id: compat(server),
      });
      expect(String(payload['token'])).toHaveLength(96);

      const created = await waitForEvent(id, 'MESSAGE_CREATE');
      const message = created.data as unknown as Message;
      expect(created.channel).toBe(`guild:${server}`);
      expect(message.content).toBe('🎲 4');
      expect(message.author?.id).toBe(botId);
      await waitForEvent(id, 'INTERACTION_SUCCESS');
      expect(eventsOf(id).some((e) => e.event === 'INTERACTION_FAILURE')).toBe(false);
      await sleep(200);
      expect(byGateway).toHaveLength(0);
    });

    it('5 in the body: thinking, then @original with the token', async () => {
      answer = () => ({ status: 200, body: { type: 5 } });
      const { id, payload } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const deferred = await waitForEvent(id, 'INTERACTION_DEFERRED');
      expect(deferred.data['ephemeral']).toBe(false);
      const edited = await asApp(
        'PATCH',
        `/webhooks/${compat(botId)}/${String(payload['token'])}/messages/@original`,
        { content: '🎲 2' },
      );
      expect(edited.status).toBe(200);
      const created = await waitForEvent(id, 'MESSAGE_CREATE');
      expect((created.data as unknown as Message).content).toBe('🎲 2');
    });

    it('an ephemeral 4: only to Ana, never stored', async () => {
      answer = () => ({ status: 200, body: { type: 4, data: { content: 'solo tú', flags: 64 } } });
      const { id } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const ephemeral = await waitForEvent(id, 'EPHEMERAL_MESSAGE_CREATE');
      expect(ephemeral.channel).toBe(`user:${ana.id}`);
      expect(eventsOf(id).some((e) => e.event === 'MESSAGE_CREATE')).toBe(false);
      const [row] = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(eq(schema.messages.id, BigInt(String(ephemeral.data['id']))))
        .limit(1);
      expect(row).toBeUndefined();
    });

    it('8 in the body of an autocomplete: the suggestions', async () => {
      answer = (request) =>
        request.body['type'] === 4
          ? { status: 200, body: { type: 8, data: { choices: [{ name: 'uno', value: '1' }] } } }
          : correct(request);
      const used = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
        kind: 'autocomplete',
        commandId: commands['buscar'],
        commandVersion: await versionOf(commands['buscar'] ?? '0'),
        channelId: general,
        options: [{ name: 'texto', value: 'u', focused: true }],
      });
      expect(used.status).toBe(201);
      const result = await waitForEvent(used.body.id, 'INTERACTION_AUTOCOMPLETE_RESULT');
      expect(result.data['choices']).toEqual([{ name: 'uno', value: '1' }]);
    });

    it('an error status: the app didn’t respond, at once', async () => {
      answer = () => ({ status: 500, body: 'oops' });
      const started = Date.now();
      const { id } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const failure = await waitForEvent(id, 'INTERACTION_FAILURE');
      expect(failure.data['reason']).toBe('failed');
      expect(failure.channel).toBe(`user:${ana.id}`);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('not a callback: not JSON, or a type it can’t take, fails it', async () => {
      answer = () => ({ status: 200, body: 'ok' });
      const first = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      expect((await waitForEvent(first.id, 'INTERACTION_FAILURE')).data['reason']).toBe('failed');
      answer = () => ({ status: 200, body: { type: 1 } });
      const second = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      expect((await waitForEvent(second.id, 'INTERACTION_FAILURE')).data['reason']).toBe('failed');
    });

    it('slower than 3 s: the app didn’t respond, and its late answer writes nothing', async () => {
      answer = () => ({
        status: 200,
        body: { type: 4, data: { content: 'tarde' } },
        delayMs: 3500,
      });
      const started = Date.now();
      const { id } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const failure = await waitForEvent(id, 'INTERACTION_FAILURE', 5000);
      expect(['timeout', 'failed']).toContain(failure.data['reason']);
      expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
      expect(Date.now() - started).toBeLessThan(4500);
      await sleep(800);
      expect(eventsOf(id).some((e) => e.event === 'MESSAGE_CREATE')).toBe(false);
      expect(eventsOf(id).filter((e) => e.event === 'INTERACTION_FAILURE')).toHaveLength(1);
    }, 15_000);

    it('a 202 with no body and the callback (Discord’s other way): answered, not failed', async () => {
      answer = async (request) => {
        if (request.body['type'] !== 2) return correct(request);
        const done = await asApp(
          'POST',
          `/interactions/${String(request.body['id'])}/${String(request.body['token'])}/callback`,
          { type: 4, data: { content: 'por el callback' } },
        );
        expect(done.status).toBe(204);
        return { status: 202 };
      };
      const { id } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const created = await waitForEvent(id, 'MESSAGE_CREATE');
      expect((created.data as unknown as Message).content).toBe('por el callback');
      await sleep(3500);
      expect(eventsOf(id).some((e) => e.event === 'INTERACTION_FAILURE')).toBe(false);
    }, 15_000);

    it('a 200 with no body and no callback: the timeout at the 3 seconds', async () => {
      answer = () => ({ status: 200 });
      const { id } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const failure = await waitForEvent(id, 'INTERACTION_FAILURE', 5000);
      expect(failure.data['reason']).toBe('timeout');
    }, 15_000);

    it('answered twice (the callback and the body): one message, no failure', async () => {
      answer = async (request) => {
        if (request.body['type'] !== 2) return correct(request);
        await asApp(
          'POST',
          `/interactions/${String(request.body['id'])}/${String(request.body['token'])}/callback`,
          { type: 4, data: { content: 'primero' } },
        );
        return { status: 200, body: { type: 4, data: { content: 'segundo' } } };
      };
      const { id } = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      await waitForEvent(id, 'MESSAGE_CREATE');
      await sleep(500);
      const messages = eventsOf(id).filter((e) => e.event === 'MESSAGE_CREATE');
      expect(messages).toHaveLength(1);
      expect((messages[0]?.data as unknown as Message).content).toBe('primero');
      expect(eventsOf(id).some((e) => e.event === 'INTERACTION_FAILURE')).toBe(false);
    });

    it('back to the gateway when the URL is cleared', async () => {
      expect((await setUrl(null)).status).toBe(200);
      await sleep(100);
      byGateway.length = 0;
      const before = received.length;
      const used = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
        kind: 'command',
        commandId: commands['dado'],
        commandVersion: await versionOf(commands['dado'] ?? '0'),
        channelId: general,
        options: [{ name: 'caras', value: 6 }],
      });
      expect(used.status).toBe(201);
      await expect.poll(() => byGateway.some((d) => d['id'] === compat(used.body.id))).toBe(true);
      expect(received.length).toBe(before);
    });
  });
});
