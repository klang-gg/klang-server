import { createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import {
  createServer as createHttp2Server,
  type Http2Server,
  type IncomingHttpHeaders,
} from 'node:http2';
import type { AddressInfo } from 'node:net';

import { eq, inArray, schema } from '@klang/db';
import { SESSION_TOKEN_HEADER, liveSessionKey, timestampOf, type Message } from '@klang/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { ApnsClient, apnsProviderToken } from './push/apns.js';
import { BURST_SECONDS, PER_MINUTE, handlePushJob, type Transports } from './push/consumer.js';
import { FcmClient } from './push/fcm.js';
import { pushJobOf } from './push/queue.js';
import type { PushNotification } from './push/types.js';
import { valkey } from './valkey.js';

/**
 * The phone's notifications (docs/19, M2): the transports against fake APNs and FCM servers in
 * this process (never the real ones), the device routes, and the consumer's decision with real
 * accounts, messages and a gateway connection. The integration part needs the API and the gateway
 * running (the ones in `.env`); the API doesn't need push configured: the consumer is called here.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const GATEWAY = process.env['GATEWAY_PUBLIC_URL'] ?? 'ws://localhost:3002';
const PASSWORD = 'a-long-enough-password';

// --- Fake APNs: HTTP/2 without TLS, as `APNS_URL=http://…` would point the API at ---

interface ApnsCall {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

function fakeApns(): {
  readonly server: Http2Server;
  readonly calls: ApnsCall[];
  answer: (call: ApnsCall) => { status: number; reason?: string };
  url: () => string;
} {
  const calls: ApnsCall[] = [];
  const fake = {
    server: createHttp2Server(),
    calls,
    answer: (_call: ApnsCall): { status: number; reason?: string } => ({ status: 200 }),
    url: () => `http://127.0.0.1:${String((fake.server.address() as AddressInfo).port)}`,
  };
  fake.server.on('stream', (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      const call: ApnsCall = {
        path: String(headers[':path']),
        headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      };
      calls.push(call);
      const { status, reason } = fake.answer(call);
      stream.respond({ ':status': status, 'content-type': 'application/json' });
      stream.end(reason === undefined ? '' : JSON.stringify({ reason }));
    });
  });
  return fake;
}

// --- Fake FCM: its token endpoint and messages:send, over HTTP/1.1 like Google's ---

interface FcmCall {
  readonly path: string;
  readonly authorization: string;
  readonly body: string;
}

function fakeFcm(): {
  readonly server: Server;
  readonly calls: FcmCall[];
  answer: (call: FcmCall) => { status: number; body?: unknown };
  url: () => string;
  tokensIssued: number;
} {
  const calls: FcmCall[] = [];
  const fake = {
    server: createHttpServer(),
    calls,
    tokensIssued: 0,
    answer: (_call: FcmCall): { status: number; body?: unknown } => ({ status: 200, body: {} }),
    url: () => `http://127.0.0.1:${String((fake.server.address() as AddressInfo).port)}`,
  };
  fake.server.on('request', (request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      const call: FcmCall = {
        path: request.url ?? '',
        authorization: request.headers.authorization ?? '',
        body,
      };
      calls.push(call);
      if (call.path === '/token') {
        fake.tokensIssued += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ access_token: `access-${String(fake.tokensIssued)}`, expires_in: 3600 }),
        );
        return;
      }
      const { status, body: answer } = fake.answer(call);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer ?? {}));
    });
  });
  return fake;
}

function listen(server: Server | Http2Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function jwtParts(token: string): {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  input: string;
  signature: Buffer;
} {
  const [header = '', claims = '', signature = ''] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >,
    input: `${header}.${claims}`,
    signature: Buffer.from(signature, 'base64url'),
  };
}

const NOTIFICATION: PushNotification = {
  title: 'Ana',
  body: '¿Vienes luego?',
  badge: 3,
  sound: true,
  group: '1234',
  data: { channelId: '1234', messageId: '5678', guildId: '91011' },
};

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (key: KeyObject): string => key.export({ type: 'pkcs8', format: 'pem' }).toString();

describe('APNs, against a fake one (HTTP/2)', () => {
  const apns = fakeApns();
  let client: ApnsClient;

  beforeAll(async () => {
    await listen(apns.server);
    client = new ApnsClient({
      keyId: 'ABC123DEFG',
      teamId: 'TEAM123456',
      privateKey: pem(ec.privateKey),
      bundleId: 'gg.klang.app',
      url: apns.url(),
    });
  });

  afterAll(() => {
    client.close();
    apns.server.close();
  });

  beforeEach(() => {
    apns.calls.length = 0;
    apns.answer = () => ({ status: 200 });
  });

  it('sends the alert with its badge, group and data, signed with an ES256 provider token', async () => {
    expect(await client.send('a'.repeat(64), NOTIFICATION)).toEqual({ ok: true });
    const [call] = apns.calls;
    expect(call?.path).toBe(`/3/device/${'a'.repeat(64)}`);
    expect(call?.headers['apns-topic']).toBe('gg.klang.app');
    expect(call?.headers['apns-push-type']).toBe('alert');
    expect(call?.headers['apns-priority']).toBe('10');
    expect(call?.headers['apns-collapse-id']).toBe('1234');
    expect(call?.body).toEqual({
      aps: {
        alert: { title: 'Ana', body: '¿Vienes luego?' },
        badge: 3,
        sound: 'default',
        'thread-id': '1234',
      },
      channelId: '1234',
      messageId: '5678',
      guildId: '91011',
    });

    const token = String(call?.headers.authorization).replace(/^bearer /, '');
    const { header, claims, input, signature } = jwtParts(token);
    expect(header).toEqual({ alg: 'ES256', kid: 'ABC123DEFG' });
    expect(claims['iss']).toBe('TEAM123456');
    expect(
      verify(
        'sha256',
        Buffer.from(input),
        { key: createPublicKey(ec.privateKey), dsaEncoding: 'ieee-p1363' },
        signature,
      ),
    ).toBe(true);
  });

  it('a quiet one has no sound; the provider token is reused', async () => {
    await client.send('b'.repeat(64), { ...NOTIFICATION, sound: false });
    await client.send('b'.repeat(64), NOTIFICATION);
    expect((apns.calls[0]?.body['aps'] as Record<string, unknown>)['sound']).toBeUndefined();
    expect(apns.calls[0]?.headers.authorization).toBe(apns.calls[1]?.headers.authorization);
  });

  it('410 and BadDeviceToken mean the token is gone; anything else is not', async () => {
    apns.answer = () => ({ status: 410, reason: 'Unregistered' });
    expect(await client.send('c'.repeat(64), NOTIFICATION)).toMatchObject({
      ok: false,
      invalidToken: true,
      status: 410,
    });
    apns.answer = () => ({ status: 400, reason: 'BadDeviceToken' });
    expect(await client.send('c'.repeat(64), NOTIFICATION)).toMatchObject({ invalidToken: true });
    apns.answer = () => ({ status: 429, reason: 'TooManyRequests' });
    expect(await client.send('c'.repeat(64), NOTIFICATION)).toMatchObject({
      invalidToken: false,
      reason: 'TooManyRequests',
    });
  });

  it('an expired provider token is signed again and the notification retried once', async () => {
    let first = true;
    apns.answer = () => {
      if (!first) return { status: 200 };
      first = false;
      return { status: 403, reason: 'ExpiredProviderToken' };
    };
    // The cached token is from the previous tests: the retry must carry a newer one.
    const later = new ApnsClient(
      {
        keyId: 'ABC123DEFG',
        teamId: 'TEAM123456',
        privateKey: pem(ec.privateKey),
        bundleId: 'gg.klang.app',
        url: apns.url(),
      },
      (() => {
        let now = Date.now();
        return () => (now += 1000);
      })(),
    );
    expect(await later.send('d'.repeat(64), NOTIFICATION)).toEqual({ ok: true });
    expect(apns.calls).toHaveLength(2);
    expect(apns.calls[0]?.headers.authorization).not.toBe(apns.calls[1]?.headers.authorization);
    later.close();
  });

  it('the provider token is a valid JWT for any time given', () => {
    const token = apnsProviderToken(ec.privateKey, 'KEY1234567', 'TEAM765432', 1_700_000_000_000);
    expect(jwtParts(token).claims).toEqual({ iss: 'TEAM765432', iat: 1_700_000_000 });
  });
});

describe('FCM, against a fake one (HTTP v1 and its OAuth token)', () => {
  const fcm = fakeFcm();
  let client: FcmClient;

  beforeAll(async () => {
    await listen(fcm.server);
    client = new FcmClient({
      account: {
        projectId: 'klang-test',
        clientEmail: 'push@klang-test.iam.gserviceaccount.com',
        privateKey: pem(rsa.privateKey),
        tokenUri: 'https://oauth2.googleapis.com/token',
      },
      url: fcm.url(),
      tokenUrl: `${fcm.url()}/token`,
    });
  });

  afterAll(() => {
    fcm.server.close();
  });

  beforeEach(() => {
    fcm.calls.length = 0;
    fcm.answer = () => ({ status: 200, body: { name: 'projects/klang-test/messages/1' } });
  });

  it('asks for an access token with an RS256 assertion and sends with it', async () => {
    expect(await client.send('fcm-token-1', NOTIFICATION)).toEqual({ ok: true });
    const [token, send] = fcm.calls;
    const assertion = new URLSearchParams(token?.body).get('assertion') ?? '';
    expect(new URLSearchParams(token?.body).get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    );
    const { header, claims, input, signature } = jwtParts(assertion);
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(claims).toMatchObject({
      iss: 'push@klang-test.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
    });
    expect(verify('sha256', Buffer.from(input), createPublicKey(rsa.privateKey), signature)).toBe(
      true,
    );

    expect(send?.path).toBe('/v1/projects/klang-test/messages:send');
    expect(send?.authorization).toBe('Bearer access-1');
    expect(JSON.parse(send?.body ?? '{}')).toEqual({
      message: {
        token: 'fcm-token-1',
        notification: { title: 'Ana', body: '¿Vienes luego?' },
        data: { channelId: '1234', messageId: '5678', guildId: '91011' },
        android: {
          priority: 'HIGH',
          ttl: '86400s',
          collapse_key: '1234',
          notification: { tag: '1234', channel_id: 'messages', notification_count: 3 },
        },
      },
    });
  });

  it('reuses the access token, and a quiet one goes to the quiet channel', async () => {
    await client.send('fcm-token-1', { ...NOTIFICATION, sound: false });
    expect(fcm.calls.map((c) => c.path)).toEqual(['/v1/projects/klang-test/messages:send']);
    const body = JSON.parse(fcm.calls[0]?.body ?? '{}') as {
      message: { android: { notification: { channel_id: string } } };
    };
    expect(body.message.android.notification.channel_id).toBe('messages-quiet');
  });

  it('UNREGISTERED means the token is gone; a 401 asks for a new access token once', async () => {
    fcm.answer = () => ({
      status: 404,
      body: {
        error: {
          status: 'NOT_FOUND',
          details: [
            {
              '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
              errorCode: 'UNREGISTERED',
            },
          ],
        },
      },
    });
    expect(await client.send('gone', NOTIFICATION)).toMatchObject({
      ok: false,
      invalidToken: true,
      reason: 'UNREGISTERED',
    });

    let refused = false;
    fcm.answer = () => {
      if (refused) return { status: 200, body: {} };
      refused = true;
      return { status: 401, body: { error: { status: 'UNAUTHENTICATED' } } };
    };
    const before = fcm.tokensIssued;
    expect(await client.send('fcm-token-1', NOTIFICATION)).toEqual({ ok: true });
    expect(fcm.tokensIssued).toBe(before + 1);
  });
});

// --- The routes and the consumer, with the API running ---

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Record<string, unknown> | null;
}

/** A request as the app makes it (docs/19 §5): no Origin, no cookies, the bearer token. */
function native(method: string, path: string, token?: string, body?: unknown): Promise<Answer> {
  const url = new URL(path, API);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = {
    ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: url.port, path: url.pathname, method, headers },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const created: bigint[] = [];

interface Person {
  readonly id: string;
  readonly token: string;
  readonly username: string;
}

async function clearSignUpLimits(): Promise<void> {
  for (const bucket of ['signup', 'login', 'login-ip', 'login-account', 'push-device']) {
    const keys = await valkey.keys(`rl:${bucket}:*`);
    if (keys.length > 0) await valkey.del(...keys);
  }
}

async function signUp(prefix: string): Promise<Person> {
  await clearSignUpLimits();
  const username = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const answer = await native('POST', '/api/auth/sign-up/email', undefined, {
    email: `${username}@example.com`,
    password: PASSWORD,
    name: prefix,
    username,
  });
  expect(answer.status).toBe(200);
  const id = (answer.body?.['user'] as { id: string }).id;
  created.push(BigInt(id));
  const token = answer.headers[SESSION_TOKEN_HEADER];
  return { id, username, token: Array.isArray(token) ? (token[0] ?? '') : (token ?? '') };
}

async function call(person: Person, method: string, path: string, body?: unknown) {
  for (let attempt = 0; ; attempt++) {
    const answer = await native(method, path, person.token, body);
    if (answer.status === 429 && attempt < 15) {
      await new Promise((done) => setTimeout(done, 1_000));
      continue;
    }
    return answer;
  }
}

/** The session behind a bearer token (its row in `sessions`). */
async function sessionOf(person: Person): Promise<bigint> {
  const raw = person.token.split('.')[0] ?? '';
  const [row] = await db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.token, raw))
    .limit(1);
  if (row === undefined) throw new Error('no session for the token');
  return row.id;
}

async function devicesOf(userId: string) {
  return db
    .select()
    .from(schema.pushDevices)
    .where(eq(schema.pushDevices.userId, BigInt(userId)))
    .limit(10);
}

const IOS_TOKEN = 'f'.repeat(64);

describe('this session’s phone (PUT and DELETE /users/@me/push-device)', () => {
  afterAll(async () => {
    if (created.length > 0) await db.delete(schema.users).where(inArray(schema.users.id, created));
  });

  it('registers it for the session, updates it, and forgets it', async () => {
    const ana = await signUp('pushana');
    const put = await call(ana, 'PUT', '/api/v1/users/@me/push-device', {
      platform: 'ios',
      token: IOS_TOKEN.replace(/f$/, '1'),
      locale: 'es',
    });
    expect(put.status).toBe(204);
    let devices = await devicesOf(ana.id);
    expect(devices).toHaveLength(1);
    expect(devices[0]?.sessionId).toBe(await sessionOf(ana));
    expect(devices[0]?.locale).toBe('es');

    // A new token from the system: the same row, updated.
    await call(ana, 'PUT', '/api/v1/users/@me/push-device', {
      platform: 'ios',
      token: IOS_TOKEN.replace(/f$/, '2'),
      locale: 'fr',
    });
    devices = await devicesOf(ana.id);
    expect(devices).toHaveLength(1);
    expect(devices[0]?.token).toBe(IOS_TOKEN.replace(/f$/, '2'));
    expect(devices[0]?.locale).toBe('fr');

    expect((await call(ana, 'DELETE', '/api/v1/users/@me/push-device')).status).toBe(204);
    expect(await devicesOf(ana.id)).toHaveLength(0);
  }, 30_000);

  it('validates the body and needs a session', async () => {
    const ana = await signUp('pushval');
    for (const body of [
      { platform: 'windows', token: IOS_TOKEN, locale: 'es' },
      { platform: 'ios', token: 'with spaces in it', locale: 'es' },
      { platform: 'ios', token: IOS_TOKEN, locale: 'xx' },
      { platform: 'ios', token: IOS_TOKEN, locale: 'es', userId: '1' },
    ]) {
      expect((await call(ana, 'PUT', '/api/v1/users/@me/push-device', body)).status).toBe(400);
    }
    const anonymous = await native('PUT', '/api/v1/users/@me/push-device', undefined, {
      platform: 'ios',
      token: IOS_TOKEN,
      locale: 'es',
    });
    expect(anonymous.status).toBe(401);
  }, 30_000);

  it('the same phone signed in with another account moves to it', async () => {
    const ana = await signUp('pushmova');
    const luis = await signUp('pushmovl');
    const device = { platform: 'android', token: 'shared-phone-token:abc', locale: 'en' };
    await call(ana, 'PUT', '/api/v1/users/@me/push-device', device);
    await call(luis, 'PUT', '/api/v1/users/@me/push-device', device);
    expect(await devicesOf(ana.id)).toHaveLength(0);
    expect(await devicesOf(luis.id)).toHaveLength(1);
  }, 30_000);

  it('signing out takes it with the session', async () => {
    const ana = await signUp('pushout');
    await call(ana, 'PUT', '/api/v1/users/@me/push-device', {
      platform: 'ios',
      token: IOS_TOKEN.replace(/f$/, '3'),
      locale: 'es',
    });
    expect(await devicesOf(ana.id)).toHaveLength(1);
    expect((await native('POST', '/api/auth/sign-out', ana.token, {})).status).toBe(200);
    expect(await devicesOf(ana.id)).toHaveLength(0);
  }, 30_000);
});

/** Opens the gateway with this person's session, as the app does, until its READY. */
async function openApp(person: Person): Promise<WebSocket> {
  const ticket = await call(person, 'POST', '/api/v1/gateway/ticket');
  const socket = new WebSocket(`${GATEWAY}/?v=1&encoding=json`);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data)) as { op: number; t?: string };
      if (frame.op === 10) {
        socket.send(JSON.stringify({ op: 2, d: { token: ticket.body?.['token'] } }));
      }
      if (frame.t === 'READY') resolve();
    });
    socket.addEventListener('error', () => {
      reject(new Error('gateway error'));
    });
  });
  return socket;
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('who gets a notification (the consumer, with fake transports)', () => {
  const apns = fakeApns();
  const fcm = fakeFcm();
  let transports: Transports;
  let ana: Person;
  let luis: Person;
  let dm: string;
  let dmGuild: string;

  beforeAll(async () => {
    await Promise.all([listen(apns.server), listen(fcm.server)]);
    transports = {
      ios: new ApnsClient({
        keyId: 'ABC123DEFG',
        teamId: 'TEAM123456',
        privateKey: pem(ec.privateKey),
        bundleId: 'gg.klang.app',
        url: apns.url(),
      }),
      android: new FcmClient({
        account: {
          projectId: 'klang-test',
          clientEmail: 'push@klang-test.iam.gserviceaccount.com',
          privateKey: pem(rsa.privateKey),
          tokenUri: 'https://oauth2.googleapis.com/token',
        },
        url: fcm.url(),
        tokenUrl: `${fcm.url()}/token`,
      }),
    };
    ana = await signUp('pushauthor');
    luis = await signUp('pushreader');
    await call(ana, 'POST', '/api/v1/users/@me/relationships', { username: luis.username });
    await call(luis, 'PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
    const conversation = await call(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
    });
    dm = String(conversation.body?.['channelId']);
    dmGuild = String(conversation.body?.['guildId']);
    await call(luis, 'PUT', '/api/v1/users/@me/push-device', {
      platform: 'ios',
      token: IOS_TOKEN,
      locale: 'es',
    });
  }, 60_000);

  afterAll(async () => {
    for (const transport of Object.values(transports)) transport.close();
    apns.server.close();
    fcm.server.close();
    if (created.length > 0) await db.delete(schema.users).where(inArray(schema.users.id, created));
    await sql.end();
    valkey.disconnect();
  });

  beforeEach(async () => {
    apns.calls.length = 0;
    fcm.calls.length = 0;
    apns.answer = () => ({ status: 200 });
    // Each case starts without the minute's count nor a burst running.
    const keys = [
      ...(await valkey.keys(`push:rate:${luis.id}:*`)),
      ...(await valkey.keys(`push:burst:${luis.id}:*`)),
    ];
    if (keys.length > 0) await valkey.del(...keys);
  });

  /** Ana writes; the job, once the API has added Luis's counters (as the queue waits for). */
  async function send(channelId: string, content: string, by: Person = ana) {
    const sent = await call(by, 'POST', `/api/v1/channels/${channelId}/messages`, { content });
    expect(sent.status).toBe(201);
    const message = sent.body as unknown as Message;
    await new Promise((done) => setTimeout(done, 150));
    return pushJobOf(message, null);
  }

  it('a DM reaches the phone at once, with the text, the badge and where to go', async () => {
    const job = await send(dm, 'hola **Luis**, ¿vienes?');
    const outcome = await handlePushJob(job, transports);
    expect(outcome).toEqual({ sent: 1, deleted: 0 });
    const [notification] = apns.calls;
    expect(notification?.path).toBe(`/3/device/${IOS_TOKEN}`);
    const aps = notification?.body['aps'] as {
      alert: { title: string; body: string };
      badge: number;
      sound?: string;
    };
    expect(aps.alert).toEqual({ title: 'pushauthor', body: 'hola Luis, ¿vienes?' });
    expect(aps.badge).toBeGreaterThanOrEqual(1);
    expect(aps.sound).toBe('default');
    expect(notification?.body['channelId']).toBe(dm);
    expect(notification?.body['messageId']).toBe(job.messageId);
    // Under the acceptance's 5 s, counted from the message's own time.
    expect(Date.now() - timestampOf(BigInt(job.messageId))).toBeLessThan(5_000);
  }, 30_000);

  it('the rest of a burst arrives quiet; past the minute’s limit, nothing', async () => {
    await handlePushJob(await send(dm, 'uno'), transports);
    await handlePushJob(await send(dm, 'dos'), transports);
    expect(apns.calls.map((c) => (c.body['aps'] as { sound?: string }).sound)).toEqual([
      'default',
      undefined,
    ]);
    expect(BURST_SECONDS).toBe(30);

    const minute = Math.floor(Date.now() / 60_000);
    await valkey.set(`push:rate:${luis.id}:${String(minute)}`, String(PER_MINUTE), 'EX', 120);
    const job = await send(dm, 'tres');
    if (Math.floor(Date.now() / 60_000) === minute) {
      expect(await handlePushJob(job, transports)).toMatchObject({ sent: 0, skipped: 'limited' });
    }
  }, 30_000);

  it('without the text (the toggle off), only that there is something, in the phone’s language', async () => {
    const off = await call(luis, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { pushMessageText: false },
    });
    expect(off.status).toBe(200);
    await handlePushJob(await send(dm, 'algo privado'), transports);
    const aps = apns.calls[0]?.body['aps'] as { alert: { body: string } };
    expect(aps.alert.body).toBe('Te ha enviado un mensaje.');
    await call(luis, 'PATCH', '/api/v1/users/@me/settings', {
      notificationPreferences: { pushMessageText: true },
    });
  }, 30_000);

  it('never while the app is open (its session on the gateway), and again once it closes', async () => {
    const session = await sessionOf(luis);
    const app = await openApp(luis);
    await until(
      async () => (await valkey.exists(liveSessionKey(session.toString()))) === 1,
      'the live session',
    );
    expect(await handlePushJob(await send(dm, 'estás aquí'), transports)).toMatchObject({
      sent: 0,
      skipped: 'open',
    });
    app.close();
    await until(
      async () => (await valkey.exists(liveSessionKey(session.toString()))) === 0,
      'the live session to go',
    );
    expect(await handlePushJob(await send(dm, 'ya no'), transports)).toMatchObject({ sent: 1 });
  }, 30_000);

  it('not with the DM muted (unless named), nor in Do not disturb', async () => {
    await call(luis, 'PUT', `/api/v1/users/@me/guilds/${dmGuild}/mute`, { durationSeconds: null });
    expect(await handlePushJob(await send(dm, 'silenciado'), transports)).toMatchObject({
      skipped: 'nobody',
    });
    // Muted, a mention by name still calls (as on the web).
    expect(await handlePushJob(await send(dm, `oye <@${luis.id}>`), transports)).toMatchObject({
      sent: 1,
    });
    await call(luis, 'DELETE', `/api/v1/users/@me/guilds/${dmGuild}/mute`);

    await db
      .update(schema.users)
      .set({ status: 'dnd' })
      .where(eq(schema.users.id, BigInt(luis.id)));
    expect(await handlePushJob(await send(dm, 'no molestar'), transports)).toMatchObject({
      skipped: 'nobody',
    });
    await db
      .update(schema.users)
      .set({ status: 'online' })
      .where(eq(schema.users.id, BigInt(luis.id)));
  }, 30_000);

  it('a server: a mention by name, or everything with "All messages"; nothing else', async () => {
    const guild = (await call(ana, 'POST', '/api/v1/guilds', { name: 'Push Land' })).body as {
      id: string;
      channels: { id: string; name: string }[];
    };
    const general = guild.channels[0]?.id ?? '';
    const invite = await call(ana, 'POST', `/api/v1/channels/${general}/invites`, {});
    expect(
      (await call(luis, 'POST', `/api/v1/invites/${String(invite.body?.['code'])}`)).status,
    ).toBe(200);

    expect(await handlePushJob(await send(general, 'hola a todos'), transports)).toMatchObject({
      skipped: 'nobody',
    });
    await handlePushJob(await send(general, `hola <@${luis.id}>`), transports);
    const aps = apns.calls[0]?.body['aps'] as { alert: { title: string; body: string } };
    expect(aps.alert.title).toBe(`pushauthor en #${guild.channels[0]?.name ?? ''} · Push Land`);
    expect(aps.alert.body).toBe('hola @pushreader');

    await call(luis, 'PUT', `/api/v1/users/@me/guilds/${guild.id}/notification-level`, {
      level: 'all',
    });
    expect(await handlePushJob(await send(general, 'otra cosa'), transports)).toMatchObject({
      sent: 1,
    });
  }, 60_000);

  it('a token Apple refuses for good is deleted', async () => {
    apns.answer = () => ({ status: 410, reason: 'Unregistered' });
    expect(await handlePushJob(await send(dm, 'adiós'), transports)).toEqual({
      sent: 0,
      deleted: 1,
    });
    expect(await devicesOf(luis.id)).toHaveLength(0);
  }, 30_000);

  it('Android phones go through FCM', async () => {
    await call(luis, 'PUT', '/api/v1/users/@me/push-device', {
      platform: 'android',
      token: 'android-token:xyz',
      locale: 'en',
    });
    expect(await handlePushJob(await send(dm, 'hi'), transports)).toMatchObject({ sent: 1 });
    const message = JSON.parse(fcm.calls.find((c) => c.path.endsWith(':send'))?.body ?? '{}') as {
      message: { token: string; notification: { body: string } };
    };
    expect(message.message.token).toBe('android-token:xyz');
    expect(message.message.notification.body).toBe('hi');
  }, 30_000);
});
