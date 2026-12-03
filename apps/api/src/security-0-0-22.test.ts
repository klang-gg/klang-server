import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';

import { and, eq, schema } from '@klang/db';
import { ErrorCode, Permission, fromTimestamp, generate } from '@klang/shared';
import { createEmailVerificationToken } from 'better-auth/api';
import { describe, expect, it } from 'vitest';

import { db } from './db.js';
import { readableExcerpt } from './notifications.js';
import { releaseExpiredCheckout } from './overture.js';
import { betterAuthRateLimitStorage } from './rate-limit.js';
import { valkey } from './valkey.js';

/**
 * What the 0.0.22 security review found in the API (docs/09), against the real API.
 *
 * Each test performs the attack and checks it no longer works. Like security.test.ts, it
 * needs the API running (the one in the `.env`).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const JSON_HEADERS = { origin: WEB, 'content-type': 'application/json' };
const ADMIN_ORIGIN = process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174';

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: JSON_HEADERS,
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

/**
 * A request exactly as written, without the URL normalisation `fetch` does (what
 * `curl --path-as-is` sends).
 */
function rawRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  const url = new URL(API);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: url.port, method, path, headers: { origin: WEB, ...headers } },
      (response) => {
        response.resume();
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('rate limits by the route reached, not the raw path (finding 1)', () => {
  it('a percent-encoded /api/v1 path still goes through the global bucket', async () => {
    const user = await createUser();
    const plain = await rawRequest('GET', '/api/v1/users/@me', { cookie: user.cookie });
    expect(plain.status).toBe(200);
    expect(plain.headers['x-ratelimit-limit']).toBe('50');

    // `%76` is `v`: Fastify decodes it and reaches the same route. It used to skip the bucket.
    const encoded = await rawRequest('GET', '/api/%761/users/@me', { cookie: user.cookie });
    expect(encoded.status).toBe(200);
    expect(encoded.headers['x-ratelimit-limit']).toBe('50');
  }, 30_000);

  it('a percent-encoded panel path goes through the panel bucket', async () => {
    const user = await createUser();
    // Not staff: a 403, but after spending from the panel's bucket (120), not the global one.
    const encoded = await rawRequest('GET', '/api/%61dmin/v1/me', {
      cookie: user.cookie,
      origin: ADMIN_ORIGIN,
    });
    expect(encoded.status).toBe(403);
    expect(encoded.headers['x-ratelimit-limit']).toBe('120');
  }, 30_000);

  it('Better Auth paths that change when normalised are rejected before reaching it', async () => {
    const body = JSON.stringify({ email: 'nobody@example.com', password: 'not-the-password' });
    const headers = { 'content-type': 'application/json' };
    for (const path of [
      '/api/auth/./sign-in/email',
      '/api/auth/x/../sign-in/email',
      '/api/auth/%2e/sign-in/email',
      '/api/auth/%73ign-in/email',
      '/api/auth/two-factor/./verify-totp',
      '/api/%61uth/sign-in/email',
    ]) {
      const response = await rawRequest('POST', path, headers, body);
      expect(response.status, path).toBe(400);
    }
  }, 30_000);

  it('a trailing slash doesn’t skip the bucket of a Better Auth route', async () => {
    const response = await rawRequest(
      'POST',
      '/api/auth/two-factor/verify-totp/',
      { 'content-type': 'application/json' },
      JSON.stringify({ code: '000000' }),
    );
    expect(response.headers['x-ratelimit-limit']).toBe('10');
  }, 30_000);

  it('Better Auth’s own limiter counts in Valkey, shared by every API', async () => {
    const key = `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const rule = { window: 60, max: 2 };
    expect((await betterAuthRateLimitStorage.consume(key, rule)).allowed).toBe(true);
    expect((await betterAuthRateLimitStorage.consume(key, rule)).allowed).toBe(true);
    const third = await betterAuthRateLimitStorage.consume(key, rule);
    expect(third.allowed).toBe(false);
    expect(third.retryAfter).toBeGreaterThan(0);
  });
});

function actingAs(user: User) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...JSON_HEADERS, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

async function relationshipsOf(user: User): Promise<{ id: string; type: string }[]> {
  const list = await actingAs(user)('GET', '/api/v1/users/@me/relationships');
  return (list.body as unknown as { user: { id: string }; type: string }[]).map((r) => ({
    id: r.user.id,
    type: r.type,
  }));
}

describe('a block is only lifted by whoever set it (finding 2)', () => {
  it('the blocked user can’t remove the block by blocking back and unblocking', async () => {
    const ana = await createUser();
    const bea = await createUser();
    expect(
      (await actingAs(ana)('PUT', `/api/v1/users/@me/relationships/${bea.id}`, { type: 'blocked' }))
        .status,
    ).toBe(204);

    // The attack: Bea blocks Ana back and then "unblocks" her.
    const asBea = actingAs(bea);
    expect(
      (await asBea('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'blocked' })).status,
    ).toBe(204);
    expect((await asBea('DELETE', `/api/v1/users/@me/relationships/${ana.id}`)).status).toBe(204);

    // Ana's block is still there, and Bea still can't send her a request.
    expect(await relationshipsOf(ana)).toContainEqual({ id: bea.id, type: 'blocked' });
    expect(await relationshipsOf(bea)).not.toContainEqual(expect.objectContaining({ id: ana.id }));
    const request = await asBea('POST', '/api/v1/users/@me/relationships', {
      username: ana.username,
    });
    expect(request.status).toBe(404);
  }, 30_000);

  it('a mutual block: each one lifts only their own', async () => {
    const ana = await createUser();
    const bea = await createUser();
    await actingAs(ana)('PUT', `/api/v1/users/@me/relationships/${bea.id}`, { type: 'blocked' });
    await actingAs(bea)('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'blocked' });
    expect(await relationshipsOf(ana)).toContainEqual({ id: bea.id, type: 'blocked' });
    expect(await relationshipsOf(bea)).toContainEqual({ id: ana.id, type: 'blocked' });

    await actingAs(ana)('DELETE', `/api/v1/users/@me/relationships/${bea.id}`);
    expect(await relationshipsOf(ana)).not.toContainEqual(expect.objectContaining({ id: bea.id }));
    expect(await relationshipsOf(bea)).toContainEqual({ id: ana.id, type: 'blocked' });
  }, 30_000);

  it('a request to someone who blocked you looks like a username that doesn’t exist', async () => {
    const ana = await createUser();
    const bea = await createUser();
    await actingAs(ana)('PUT', `/api/v1/users/@me/relationships/${bea.id}`, { type: 'blocked' });
    const blocked = await actingAs(bea)('POST', '/api/v1/users/@me/relationships', {
      username: ana.username,
    });
    const missing = await actingAs(bea)('POST', '/api/v1/users/@me/relationships', {
      username: `nobody-${Date.now().toString(36)}`,
    });
    expect(blocked.status).toBe(missing.status);
    expect(blocked.body?.['code']).toBe(missing.body?.['code']);
  }, 30_000);
});

/** Creating servers is for registered accounts (docs/00). */
async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await actingAs(user)('POST', '/api/v1/users/@me/claim', {
    username: `r${suffix}`,
    displayName: 'Tester',
    email: `r${suffix}@example.com`,
    password: 'a-long-enough-password',
  });
  if (response.status !== 200) {
    throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  }
}

/**
 * A registered user with their own server; returns its id, its first text channel and its
 * `@everyone` role (the one at position 0).
 */
async function userWithServer(): Promise<{
  user: User;
  guild: string;
  channel: string;
  everyone: string;
}> {
  const user = await createUser();
  await register(user);
  const server = await actingAs(user)('POST', '/api/v1/guilds', { name: 'Review' });
  const body = server.body as {
    id: string;
    channels: { id: string; type: string }[];
    roles: { id: string; position: number }[];
  };
  const channel = body.channels.find((c) => c.type === 'text')?.id ?? '';
  const everyone = body.roles.find((r) => r.position === 0)?.id ?? '';
  return { user, guild: body.id, channel, everyone };
}

/**
 * Someone on the team, granted in the database with 2FA on; and their session marked as
 * having passed it, as signing in with the code leaves it (staff.ts).
 */
async function staffMember(role: 'moderator' | 'admin'): Promise<User> {
  const person = await createUser();
  await register(person);
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  await markTwoFactorPassed(id);
  return person;
}

/** What signing in with the code leaves on a session (staff.ts). */
async function markTwoFactorPassed(userId: bigint): Promise<void> {
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, userId));
}

function asStaff(user: User) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { origin: ADMIN_ORIGIN, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

describe('a removed message says nothing (finding 3)', () => {
  it('the staff’s removal leaves a tombstone without its text', async () => {
    const { user, channel } = await userWithServer();
    const sent = await actingAs(user)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'something to be removed',
    });
    const messageId = (sent.body as { id: string }).id;
    const moderator = await staffMember('moderator');

    const removed = await asStaff(moderator)('POST', `/api/admin/v1/messages/${messageId}/remove`, {
      reasonCode: 'spam',
      internalNote: 'breaks the rules of the server',
    });
    expect(removed.status).toBe(201);

    const page = await actingAs(user)('GET', `/api/v1/channels/${channel}/messages`);
    const message = (
      page.body as unknown as { id: string; content: string; deletedAt: string }[]
    ).find((m) => m.id === messageId);
    expect(message?.deletedAt).not.toBeNull();
    expect(message?.content).toBe('');
    // And it isn't kept in the row either.
    const [row] = await db
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .where(eq(schema.messages.id, BigInt(messageId)))
      .limit(1);
    expect(row?.content).toBe('');
  }, 60_000);

  it('a tombstone that kept its text (before 0.0.22) is served without it', async () => {
    const { user, channel } = await userWithServer();
    const sent = await actingAs(user)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'removed the old way',
    });
    const messageId = (sent.body as { id: string }).id;
    // What the staff's removal used to do: only `deletedAt`.
    await db
      .update(schema.messages)
      .set({ deletedAt: new Date() })
      .where(eq(schema.messages.id, BigInt(messageId)));

    const page = await actingAs(user)('GET', `/api/v1/channels/${channel}/messages`);
    const message = (page.body as unknown as { id: string; content: string }[]).find(
      (m) => m.id === messageId,
    );
    expect(message?.content).toBe('');
  }, 60_000);
});

/** The current code of a TOTP secret (base32), as an authenticator app computes it. */
function totpCode(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/=+$/, '').toUpperCase()) {
    bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The session cookie of a response, if it sets one. */
function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .filter((value) => value !== undefined && !value.endsWith('='))
    .join('; ');
}

/** Empties this stack's sign-in buckets: these tests sign in more than five times. */
async function clearSignInLimits(): Promise<void> {
  for (const bucket of ['login', 'login-ip', 'signup', 'two-factor', 'account']) {
    const keys = await valkey.keys(`rl:${bucket}:*`);
    if (keys.length > 0) await valkey.del(...keys);
  }
}

async function authPost(path: string, body: unknown, cookie = ''): Promise<Response> {
  return fetch(`${API}/api/auth${path}`, {
    method: 'POST',
    headers: { origin: ADMIN_ORIGIN, 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
}

/** A staff member with a password and no 2FA yet, signed up the real way; and their session. */
async function staffSignUp(): Promise<{
  email: string;
  password: string;
  cookie: string;
  id: bigint;
}> {
  await clearSignInLimits();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `staff${suffix}@example.com`;
  const password = 'a-long-enough-password';
  const signUp = await authPost('/sign-up/email', {
    email,
    password,
    name: 'Mod',
    username: `staff${suffix}`,
  });
  expect(signUp.status).toBe(200);
  const cookie = cookieOf(signUp);
  const { user } = (await signUp.json()) as { user: { id: string } };
  const id = BigInt(user.id);
  await db.insert(schema.staffMembers).values({ userId: id, role: 'moderator' });
  return { email, password, cookie, id };
}

async function panelStatus(cookie: string, path = '/api/admin/v1/stats') {
  const response = await fetch(`${API}${path}`, { headers: { origin: ADMIN_ORIGIN, cookie } });
  const body = (await response.json()) as { code?: number };
  return { status: response.status, code: body.code };
}

describe('the panel asks for a session that passed the 2FA code (finding 5)', () => {
  it('2FA on the account isn’t enough: a session that skipped the code is refused', async () => {
    const staff = await staffSignUp();
    // A session opened without the code (before turning 2FA on, or from the verification
    // link before 0.0.22), on an account that now has it on.
    await db
      .update(schema.users)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.users.id, staff.id));

    expect(await panelStatus(staff.cookie)).toEqual({
      status: 403,
      code: ErrorCode.TWO_FACTOR_SESSION_REQUIRED,
    });
    // Not even "who am I", which lets in whoever is still setting 2FA up.
    expect((await panelStatus(staff.cookie, '/api/admin/v1/me')).code).toBe(
      ErrorCode.TWO_FACTOR_SESSION_REQUIRED,
    );
  }, 60_000);

  it('turning 2FA on marks the new session, and the ones opened before stay out', async () => {
    const staff = await staffSignUp();
    // A second session, opened before turning 2FA on (another browser).
    await clearSignInLimits();
    const other = cookieOf(
      await authPost('/sign-in/email', { email: staff.email, password: staff.password }),
    );
    expect(other).not.toBe('');

    const enable = await authPost('/two-factor/enable', { password: staff.password }, staff.cookie);
    expect(enable.status).toBe(200);
    const { totpURI } = (await enable.json()) as { totpURI: string };
    const secret = new URL(totpURI).searchParams.get('secret') ?? '';
    const verified = await authPost(
      '/two-factor/verify-totp',
      { code: totpCode(secret) },
      staff.cookie,
    );
    expect(verified.status).toBe(200);
    const fresh = cookieOf(verified);

    expect((await panelStatus(fresh)).status).toBe(200);
    expect((await panelStatus(other)).code).toBe(ErrorCode.TWO_FACTOR_SESSION_REQUIRED);

    // Signing in again with the code: in.
    await clearSignInLimits();
    const signIn = await authPost('/sign-in/email', {
      email: staff.email,
      password: staff.password,
    });
    const challenge = cookieOf(signIn);
    expect(((await signIn.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    const second = await authPost('/two-factor/verify-totp', { code: totpCode(secret) }, challenge);
    expect(second.status).toBe(200);
    expect((await panelStatus(cookieOf(second))).status).toBe(200);
  }, 60_000);

  it('opening the email verification link doesn’t sign in', async () => {
    const staff = await staffSignUp();
    const token = await createEmailVerificationToken(
      process.env['BETTER_AUTH_SECRET'] ?? '',
      staff.email,
    );
    const response = await fetch(`${API}/api/auth/verify-email?token=${token}`, {
      headers: { origin: WEB },
      redirect: 'manual',
    });
    expect(response.status).toBeLessThan(400);
    expect(
      response.headers
        .getSetCookie()
        .some((c) => c.includes('session_token=') && !c.includes('session_token=;')),
    ).toBe(false);
  }, 60_000);
});

describe('signing up stores only a valid name, and never an avatar (finding 4)', () => {
  function signUp(extra: Record<string, unknown>): Promise<Response> {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    return authPost('/sign-up/email', {
      email: `signup${suffix}@example.com`,
      password: 'a-long-enough-password',
      username: `signup${suffix}`,
      ...extra,
    });
  }

  it('a name longer than the limit is refused', async () => {
    await clearSignInLimits();
    const response = await signUp({ name: 'x'.repeat(100_000) });
    expect(response.status).toBe(400);
  }, 30_000);

  it('an avatar sent in the body is not stored', async () => {
    await clearSignInLimits();
    const response = await signUp({
      name: '  Ana  ',
      image: 'https://tracker.example.com/pixel.gif',
    });
    expect(response.status).toBe(200);
    const { user } = (await response.json()) as { user: { id: string } };
    const [row] = await db
      .select({ displayName: schema.users.displayName, avatarUrl: schema.users.avatarUrl })
      .from(schema.users)
      .where(eq(schema.users.id, BigInt(user.id)))
      .limit(1);
    expect(row).toEqual({ displayName: 'Ana', avatarUrl: null });
  }, 30_000);
});

/** An account with 2FA really on: signed up, turned on and confirmed with the first code. */
async function withTwoFactor(): Promise<{
  cookie: string;
  password: string;
  secret: string;
  id: bigint;
}> {
  const staff = await staffSignUp();
  const enable = await authPost('/two-factor/enable', { password: staff.password }, staff.cookie);
  const { totpURI } = (await enable.json()) as { totpURI: string };
  const secret = new URL(totpURI).searchParams.get('secret') ?? '';
  const verified = await authPost(
    '/two-factor/verify-totp',
    { code: totpCode(secret) },
    staff.cookie,
  );
  return { cookie: cookieOf(verified), password: staff.password, secret, id: staff.id };
}

describe('2FA can’t be taken off with the password alone (finding 6)', () => {
  it('Better Auth’s password-only routes are closed over HTTP', async () => {
    const account = await withTwoFactor();
    for (const path of [
      '/two-factor/disable',
      '/two-factor/get-totp-uri',
      '/two-factor/generate-backup-codes',
      '/verify-password',
    ]) {
      const response = await authPost(path, { password: account.password }, account.cookie);
      expect(response.status, path).toBe(404);
    }
    const [row] = await db
      .select({ on: schema.users.twoFactorEnabled })
      .from(schema.users)
      .where(eq(schema.users.id, account.id))
      .limit(1);
    expect(row?.on).toBe(true);
  }, 60_000);

  it('ours ask for the current code too', async () => {
    await clearSignInLimits();
    const account = await withTwoFactor();
    const me = { cookie: account.cookie, id: account.id.toString(), username: '' };
    const asMe = actingAs(me);

    const withoutCode = await asMe('POST', '/api/v1/users/@me/two-factor/disable', {
      password: account.password,
    });
    expect(withoutCode.body?.['code']).toBe(ErrorCode.INVALID_TWO_FACTOR_CODE);
    const wrongCode = await asMe('POST', '/api/v1/users/@me/two-factor/backup-codes', {
      password: account.password,
      code: totpCode(account.secret) === '000000' ? '111111' : '000000',
    });
    expect(wrongCode.body?.['code']).toBe(ErrorCode.INVALID_TWO_FACTOR_CODE);

    const codes = await asMe('POST', '/api/v1/users/@me/two-factor/backup-codes', {
      password: account.password,
      code: totpCode(account.secret),
    });
    expect(codes.status).toBe(200);
    expect((codes.body?.['backupCodes'] as string[]).length).toBeGreaterThan(0);

    const off = await fetch(`${API}/api/v1/users/@me/two-factor/disable`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, cookie: account.cookie },
      body: JSON.stringify({ password: account.password, code: totpCode(account.secret) }),
    });
    expect(off.status).toBe(204);
    // Better Auth replaces the session: the new cookie comes back, and it works.
    const after = cookieOf(off);
    expect(after).not.toBe('');
    const meAfter = await fetch(`${API}/api/v1/users/@me`, { headers: { cookie: after } });
    expect(meAfter.status).toBe(200);
    const [row] = await db
      .select({ on: schema.users.twoFactorEnabled })
      .from(schema.users)
      .where(eq(schema.users.id, account.id))
      .limit(1);
    expect(row?.on).toBe(false);
  }, 60_000);
});

async function ticketFor(user: User): Promise<string> {
  const response = await actingAs(user)('POST', '/api/v1/gateway/ticket');
  return (response.body as { token: string }).token;
}

async function ticketAlive(token: string): Promise<boolean> {
  return (await valkey.exists(`gw:ticket:${token}`)) === 1;
}

describe('a gateway ticket dies with its session (finding 7)', () => {
  it('closing the session revokes the ticket asked for just before', async () => {
    const user = await createUser();
    const token = await ticketFor(user);
    expect(await ticketAlive(token)).toBe(true);

    const sessions = await actingAs(user)('GET', '/api/v1/users/@me/sessions');
    const current = (sessions.body as unknown as { id: string; current: boolean }[]).find(
      (s) => s.current,
    );
    expect(
      (await actingAs(user)('DELETE', `/api/v1/users/@me/sessions/${current?.id ?? ''}`)).status,
    ).toBe(204);
    expect(await ticketAlive(token)).toBe(false);
  }, 30_000);

  it('a ban revokes the tickets not yet redeemed', async () => {
    const user = await createUser();
    await register(user);
    const token = await ticketFor(user);
    const moderator = await staffMember('moderator');
    const ban = await asStaff(moderator)('POST', '/api/admin/v1/sanctions', {
      userId: user.id,
      type: 'ban',
      reasonCode: 'spam',
      internalNote: 'testing the ticket revocation',
    });
    expect(ban.status).toBeLessThan(300);
    expect(await ticketAlive(token)).toBe(false);
  }, 60_000);

  it('a warning leaves them alone', async () => {
    const user = await createUser();
    await register(user);
    const token = await ticketFor(user);
    const moderator = await staffMember('moderator');
    await asStaff(moderator)('POST', '/api/admin/v1/sanctions', {
      userId: user.id,
      type: 'warning',
      reasonCode: 'spam',
      internalNote: 'testing the ticket revocation',
    });
    expect(await ticketAlive(token)).toBe(true);
  }, 60_000);
});

describe('lifting a server suspension is for admins (finding 8)', () => {
  it('a moderator can’t lift what only an admin can apply', async () => {
    const { guild } = await userWithServer();
    const admin = await staffMember('admin');
    const moderator = await staffMember('moderator');
    const suspension = await asStaff(admin)('POST', '/api/admin/v1/sanctions', {
      guildId: guild,
      type: 'guild_suspension',
      reasonCode: 'scam',
      internalNote: 'testing who can lift it',
    });
    expect(suspension.status).toBe(201);
    const id = suspension.body?.['id'] as string;

    const byModerator = await asStaff(moderator)('POST', `/api/admin/v1/sanctions/${id}/revoke`, {
      reason: 'trying to lift it',
    });
    expect(byModerator.status).toBe(403);
    const [row] = await db
      .select({ revokedAt: schema.platformSanctions.revokedAt })
      .from(schema.platformSanctions)
      .where(eq(schema.platformSanctions.id, BigInt(id)))
      .limit(1);
    expect(row?.revokedAt).toBeNull();

    const byAdmin = await asStaff(admin)('POST', `/api/admin/v1/sanctions/${id}/revoke`, {
      reason: 'lifting it properly',
    });
    expect(byAdmin.status).toBe(204);
  }, 60_000);
});

/** Someone who joins the server with an invite. */
async function joinWithInvite(owner: User, channel: string): Promise<User> {
  const invite = await actingAs(owner)('POST', `/api/v1/channels/${channel}/invites`, {});
  const code = (invite.body as { code: string }).code;
  const member = await createUser();
  const joined = await actingAs(member)('POST', `/api/v1/invites/${code}`);
  if (joined.status !== 200) throw new Error(`Could not join (HTTP ${String(joined.status)}).`);
  return member;
}

async function attachmentIn(user: User, channel: string): Promise<string> {
  const ticket = await actingAs(user)('POST', `/api/v1/channels/${channel}/attachments`, {
    filename: 'note.txt',
    contentType: 'text/plain',
    sizeBytes: 5,
  });
  expect(ticket.status).toBe(200);
  return (ticket.body as { id: string }).id;
}

describe('attaching asks for ATTACH_FILES where the message goes (finding 9)', () => {
  it('a file uploaded where you can attach doesn’t go into a channel where you can’t', async () => {
    const { user: owner, guild, channel: open, everyone } = await userWithServer();
    const created = await actingAs(owner)('POST', `/api/v1/guilds/${guild}/channels`, {
      type: 'text',
      name: 'no-files',
    });
    const closed = (created.body as { id: string }).id;
    // @everyone can't attach in that one.
    const overwrite = await actingAs(owner)(
      'PUT',
      `/api/v1/channels/${closed}/permissions/${everyone}`,
      {
        targetType: 'role',
        allow: '0',
        deny: '8',
      },
    );
    expect(overwrite.status).toBe(204);
    const member = await joinWithInvite(owner, open);

    const attachment = await attachmentIn(member, open);
    const sent = await actingAs(member)('POST', `/api/v1/channels/${closed}/messages`, {
      content: 'look at this',
      attachmentIds: [attachment],
    });
    expect(sent.status).toBe(403);
    // Writing without attachments is still allowed there.
    const plain = await actingAs(member)('POST', `/api/v1/channels/${closed}/messages`, {
      content: 'just text',
    });
    expect(plain.status).toBe(201);
  }, 60_000);

  it('someone else’s attachment is refused, not dropped', async () => {
    const { user: owner, channel } = await userWithServer();
    const member = await joinWithInvite(owner, channel);
    const owners = await attachmentIn(owner, channel);
    const sent = await actingAs(member)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'not mine',
      attachmentIds: [owners],
    });
    expect(sent.status).toBe(400);
  }, 60_000);
});

describe('a block also stops reacting and editing (finding 10)', () => {
  it('the blocked user can’t react to nor edit messages in the DM', async () => {
    const ana = await createUser();
    const bea = await createUser();
    const dm = await actingAs(bea)('POST', '/api/v1/users/@me/channels', {
      recipientIds: [ana.id],
    });
    const channel = (dm.body as { channelId: string }).channelId;
    const fromAna = await actingAs(ana)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'hello',
    });
    const fromBea = await actingAs(bea)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'hi',
    });
    const anaMessage = (fromAna.body as { id: string }).id;
    const beaMessage = (fromBea.body as { id: string }).id;

    await actingAs(ana)('PUT', `/api/v1/users/@me/relationships/${bea.id}`, { type: 'blocked' });

    const reaction = await actingAs(bea)(
      'PUT',
      `/api/v1/channels/${channel}/messages/${anaMessage}/reactions/${encodeURIComponent('👍')}/@me`,
    );
    expect(reaction.status).toBe(403);
    expect(reaction.body?.['code']).toBe(ErrorCode.BLOCKED_BY_USER);

    const edit = await actingAs(bea)(
      'PATCH',
      `/api/v1/channels/${channel}/messages/${beaMessage}`,
      {
        content: 'edited after the block',
      },
    );
    expect(edit.status).toBe(403);
  }, 60_000);
});

describe('the panel’s API only answers to the panel’s origin (finding 11)', () => {
  it('the web’s origin gets a 403 there, without CORS', async () => {
    const moderator = await staffMember('moderator');
    const fromWeb = await fetch(`${API}/api/admin/v1/stats`, {
      headers: { origin: WEB, cookie: moderator.cookie },
    });
    expect(fromWeb.status).toBe(403);
    expect(fromWeb.headers.get('access-control-allow-origin')).toBeNull();
    // Nor sneaking in with an encoded path.
    const encoded = await rawRequest('GET', '/api/%61dmin/v1/stats', { cookie: moderator.cookie });
    expect(encoded.status).toBe(403);

    const fromPanel = await fetch(`${API}/api/admin/v1/stats`, {
      headers: { origin: ADMIN_ORIGIN, cookie: moderator.cookie },
    });
    expect(fromPanel.status).toBe(200);
    expect(fromPanel.headers.get('access-control-allow-origin')).toBe(ADMIN_ORIGIN);
  }, 60_000);

  it('the web’s origin keeps its CORS on /api/v1', async () => {
    const user = await createUser();
    const response = await fetch(`${API}/api/v1/users/@me`, {
      headers: { origin: WEB, cookie: user.cookie },
    });
    expect(response.headers.get('access-control-allow-origin')).toBe(WEB);
  }, 30_000);
});

describe('a single-use invite admits one account (finding 12)', () => {
  it('ten redeeming it at once: one gets in', async () => {
    const { user: owner, guild, channel } = await userWithServer();
    const invite = await actingAs(owner)('POST', `/api/v1/channels/${channel}/invites`, {
      maxUses: 1,
    });
    const code = (invite.body as { code: string }).code;
    const people = await Promise.all(Array.from({ length: 10 }, () => createUser()));

    const results = await Promise.all(
      people.map((person) => actingAs(person)('POST', `/api/v1/invites/${code}`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);

    const members = await db
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.guildId, BigInt(guild)))
      .limit(20);
    // The owner and the one who got in.
    expect(members).toHaveLength(2);
    const [row] = await db
      .select({ uses: schema.invites.uses })
      .from(schema.invites)
      .where(eq(schema.invites.code, code))
      .limit(1);
    expect(row?.uses).toBe(1);
  }, 60_000);

  it('the same person twice at once spends one use', async () => {
    const { user: owner, channel } = await userWithServer();
    const invite = await actingAs(owner)('POST', `/api/v1/channels/${channel}/invites`, {
      maxUses: 2,
    });
    const code = (invite.body as { code: string }).code;
    const person = await createUser();
    const both = await Promise.all([
      actingAs(person)('POST', `/api/v1/invites/${code}`),
      actingAs(person)('POST', `/api/v1/invites/${code}`),
    ]);
    expect(both.every((r) => r.status === 200)).toBe(true);
    const [row] = await db
      .select({ uses: schema.invites.uses })
      .from(schema.invites)
      .where(eq(schema.invites.code, code))
      .limit(1);
    expect(row?.uses).toBe(1);
  }, 60_000);
});

describe('the Overture Pass can’t be made to look sold out (finding 13)', () => {
  it('opening checkouts is capped per IP, whatever the account', async () => {
    const stale = await valkey.keys('rl:overture-checkout-ip:*');
    if (stale.length > 0) await valkey.del(...stale);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      // Anonymous accounts: the cap is counted before anything else is checked, and an
      // unregistered account is refused (403) before a checkout is created, so nothing is left
      // in Stripe's test account even when the stack has a real test key.
      const user = await createUser();
      statuses.push((await actingAs(user)('POST', '/api/v1/overture/checkout')).status);
    }
    // The first five get past the cap (here, 403 or 503 without billing, whatever the account);
    // the sixth from the same IP doesn't.
    expect(statuses.slice(0, 5).every((status) => status === 403 || status === 503)).toBe(true);
    expect(statuses[5]).toBe(429);
    const keys = await valkey.keys('rl:overture-checkout-ip:*');
    if (keys.length > 0) await valkey.del(...keys);
  }, 120_000);

  it('a checkout Stripe says expired gives its slot back; one for a plan doesn’t', async () => {
    const userId = `9${Date.now().toString()}`;
    await valkey.zadd('overture:holds', Date.now() + 60_000, userId);
    await releaseExpiredCheckout({ metadata: { product: 'plus', userId } });
    expect(await valkey.zscore('overture:holds', userId)).not.toBeNull();
    await releaseExpiredCheckout({ metadata: { product: 'overture', userId } });
    expect(await valkey.zscore('overture:holds', userId)).toBeNull();
  });
});

describe('a ticket only rebuilds the views of who sees it (finding 14)', () => {
  it('opening and closing one doesn’t invalidate the whole server', async () => {
    const { user: owner, guild, channel } = await userWithServer();
    const asOwner = actingAs(owner);
    const category = (
      await asOwner('POST', `/api/v1/guilds/${guild}/channels`, { type: 'category', name: 'T' })
    ).body as { id: string };
    const support = (
      await asOwner('POST', `/api/v1/guilds/${guild}/roles`, { name: 'Support', permissions: '0' })
    ).body as { id: string };
    const opener = await joinWithInvite(owner, channel);
    const bystander = await joinWithInvite(owner, channel);
    const panel = await asOwner('POST', `/api/v1/guilds/${guild}/ticket-panels`, {
      channelId: channel,
      title: 'Help',
      description: 'Open a ticket.',
      options: [
        {
          id: 'help',
          label: 'Help',
          emoji: '🎫',
          categoryId: category.id,
          supportRoleIds: [support.id],
          questions: [],
          maxOpenPerUser: 2,
        },
      ],
    });
    expect(panel.status).toBe(201);
    const panelId = (panel.body as { messageId?: string; id?: string }).messageId ?? '';

    const notices: { guildId: string; userId?: string }[] = [];
    const listener = valkey.duplicate();
    await listener.subscribe('perms:invalidate');
    listener.on('message', (_channel: string, raw: string) => {
      const notice = JSON.parse(raw) as { guildId: string; userId?: string };
      if (notice.guildId === guild) notices.push(notice);
    });
    try {
      const opened = await actingAs(opener)(
        'POST',
        `/api/v1/channels/${channel}/ticket-panels/${panelId}/open`,
        { optionId: 'help', answers: [] },
      );
      expect(opened.status).toBe(201);
      const ticketChannel = (opened.body as { channelId: string }).channelId;
      expect(
        (await asOwner('POST', `/api/v1/channels/${ticketChannel}/ticket/close`)).status,
      ).toBeLessThan(300);
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await listener.quit();
    }

    expect(notices.length).toBeGreaterThan(0);
    // Every notice names someone: none rebuilds the whole server.
    expect(notices.every((n) => n.userId !== undefined)).toBe(true);
    const named = new Set(notices.map((n) => n.userId));
    expect(named.has(opener.id)).toBe(true);
    expect(named.has(owner.id)).toBe(true);
    expect(named.has(bystander.id)).toBe(false);
  }, 60_000);
});

describe('a poll goes through AutoMod like a message (finding 15)', () => {
  it('a blocked word in the question or an answer stops the poll', async () => {
    const { user: owner, guild, channel } = await userWithServer();
    const rule = await actingAs(owner)('POST', `/api/v1/guilds/${guild}/automod/rules`, {
      name: 'Words',
      type: 'keyword',
      config: { keywords: ['forbiddenword'] },
      actions: [{ type: 'block' }],
    });
    expect(rule.status).toBe(201);
    const member = await joinWithInvite(owner, channel);
    const poll = (question: string, answer: string) =>
      actingAs(member)('POST', `/api/v1/channels/${channel}/messages`, {
        content: '',
        poll: { question, answers: [{ text: answer }, { text: 'no' }], duration: 24 },
      });

    const inQuestion = await poll('is forbiddenword ok?', 'yes');
    expect(inQuestion.status).toBe(403);
    expect(inQuestion.body?.['code']).toBe(ErrorCode.AUTOMOD_BLOCKED);
    const inAnswer = await poll('what do you think?', 'forbiddenword');
    expect(inAnswer.body?.['code']).toBe(ErrorCode.AUTOMOD_BLOCKED);
    expect((await poll('what do you think?', 'fine')).status).toBe(201);
  }, 60_000);
});

describe('a message has at most 20 different reactions (finding 16)', () => {
  it('the 21st different emoji is refused, one already there still counts', async () => {
    const { user: owner, channel } = await userWithServer();
    const sent = await actingAs(owner)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'react to me',
    });
    const messageId = (sent.body as { id: string }).id;
    const emojis = '😀 😁 😂 🤣 😃 😄 😅 😆 😉 😊 😋 😎 😍 😘 🥰 😗 😙 😚 🙂 🤗 🤩'.split(' ');
    expect(emojis).toHaveLength(21);
    const react = async (who: User, emoji: string) => {
      // The reaction bucket (10 / 10 s) isn't what's tested here.
      await valkey.del(`rl:reaction:${who.id}`, `rl:global:${who.id}`);
      return actingAs(who)(
        'PUT',
        `/api/v1/channels/${channel}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      );
    };
    for (const emoji of emojis.slice(0, 20)) {
      expect((await react(owner, emoji)).status, emoji).toBe(204);
    }
    const twentyFirst = await react(owner, emojis[20] ?? '');
    expect(twentyFirst.status).toBe(400);
    expect(twentyFirst.body?.['code']).toBe(ErrorCode.REACTION_LIMIT_REACHED);

    // Someone else adding one that's already there: fine.
    const member = await joinWithInvite(owner, channel);
    expect((await react(member, emojis[0] ?? '')).status).toBe(204);

    const page = await actingAs(member)('GET', `/api/v1/channels/${channel}/messages`);
    const message = (
      page.body as unknown as {
        id: string;
        reactions: { emoji: string; count: number; me: boolean }[];
      }[]
    ).find((m) => m.id === messageId);
    expect(message?.reactions).toHaveLength(20);
    // In the order they were first used, with the counts and `me` computed in Postgres.
    expect(message?.reactions[0]).toEqual({ emoji: emojis[0], count: 2, me: true });
    expect(message?.reactions[1]).toEqual({ emoji: emojis[1], count: 1, me: false });
  }, 60_000);
});

describe('marking read checks the channels in one go (finding 17)', () => {
  async function lastRead(user: User, channel: string): Promise<bigint | null> {
    const [row] = await db
      .select({ last: schema.readStates.lastReadMessageId })
      .from(schema.readStates)
      .where(
        and(
          eq(schema.readStates.userId, BigInt(user.id)),
          eq(schema.readStates.channelId, BigInt(channel)),
        ),
      )
      .limit(1);
    return row?.last ?? null;
  }

  it('made-up channels and messages from the future are skipped; the real one is read', async () => {
    const { user, channel } = await userWithServer();
    const sent = await actingAs(user)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'read me',
    });
    const messageId = (sent.body as { id: string }).id;
    const madeUp = Array.from({ length: 98 }, () => ({
      channelId: generate().toString(),
      messageId,
    }));

    // A message id an hour ahead: it would leave the channel read for good.
    const future = fromTimestamp(Date.now() + 3_600_000).toString();
    const tooFar = await actingAs(user)('PUT', '/api/v1/users/@me/read-states', {
      readStates: [...madeUp, { channelId: channel, messageId: future }],
    });
    expect(tooFar.status).toBe(204);
    expect(await lastRead(user, channel)).not.toBe(BigInt(future));

    const real = await actingAs(user)('PUT', '/api/v1/users/@me/read-states', {
      readStates: [...madeUp, { channelId: channel, messageId }],
    });
    expect(real.status).toBe(204);
    expect(await lastRead(user, channel)).toBe(BigInt(messageId));
  }, 60_000);
});

describe('bans only reach whoever can ban (finding 18)', () => {
  it('GUILD_BAN_ADD and GUILD_BAN_REMOVE go to the moderators, not the server', async () => {
    const { user: owner, guild, channel } = await userWithServer();
    const bystander = await joinWithInvite(owner, channel);
    const banned = await joinWithInvite(owner, channel);

    const seen: { channel: string; event: string }[] = [];
    const listener = valkey.duplicate();
    await listener.subscribe(`guild:${guild}`, `user:${owner.id}`, `user:${bystander.id}`);
    listener.on('message', (from: string, raw: string) => {
      const { event } = JSON.parse(raw) as { event: string };
      if (event.startsWith('GUILD_BAN_')) seen.push({ channel: from, event });
    });
    try {
      expect(
        (await actingAs(owner)('PUT', `/api/v1/guilds/${guild}/bans/${banned.id}`, {})).status,
      ).toBe(204);
      expect(
        (await actingAs(owner)('DELETE', `/api/v1/guilds/${guild}/bans/${banned.id}`)).status,
      ).toBe(204);
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await listener.quit();
    }
    expect(seen).toEqual([
      { channel: `user:${owner.id}`, event: 'GUILD_BAN_ADD' },
      { channel: `user:${owner.id}`, event: 'GUILD_BAN_REMOVE' },
    ]);
  }, 60_000);
});

describe('moving the included Tier 1 has its own bucket (finding 20)', () => {
  it('the eleventh move in ten minutes is refused', async () => {
    const user = await createUser();
    await register(user);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push(
        (await actingAs(user)('PUT', '/api/v1/billing/boost', { guildId: null })).status,
      );
    }
    expect(statuses.slice(0, 10).every((status) => status !== 429)).toBe(true);
    expect(statuses[10]).toBe(429);
  }, 60_000);
});

describe('a channel’s overwrites are capped and read whole (finding 21)', () => {
  it('a deny past the thousandth overwrite still applies, and no more can be added', async () => {
    const { user: owner, guild, channel } = await userWithServer();
    const member = await joinWithInvite(owner, channel);
    // Twelve hundred overwrites for nobody, then the member's: it used to fall off the read.
    await db.insert(schema.channelOverwrites).values(
      Array.from({ length: 1200 }, (_, i) => ({
        channelId: BigInt(channel),
        targetId: BigInt(i + 1),
        targetType: 'member' as const,
        allow: 0n,
        deny: 0n,
      })),
    );
    await db.insert(schema.channelOverwrites).values({
      channelId: BigInt(channel),
      targetId: BigInt(member.id),
      targetType: 'member',
      allow: 0n,
      deny: Permission.SEND_MESSAGES,
    });
    // Changing one that's there is allowed (and drops the cached access).
    const update = await actingAs(owner)(
      'PUT',
      `/api/v1/channels/${channel}/permissions/${member.id}`,
      { targetType: 'member', allow: '0', deny: Permission.SEND_MESSAGES.toString() },
    );
    expect(update.status).toBe(204);

    const sent = await actingAs(member)('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'should not go out',
    });
    expect(sent.status).toBe(403);

    // A new one past the cap: no.
    const extra = await actingAs(owner)(
      'PUT',
      `/api/v1/channels/${channel}/permissions/${owner.id}`,
      {
        targetType: 'member',
        allow: '0',
        deny: '0',
      },
    );
    expect(extra.status).toBe(400);
    expect(guild).not.toBe('');
  }, 60_000);
});

describe('the bell only names roles of its own server (finding 22)', () => {
  it('another server’s role id stays @role', async () => {
    const a = await userWithServer();
    const b = await userWithServer();
    const role = (
      await actingAs(a.user)('POST', `/api/v1/guilds/${a.guild}/roles`, {
        name: 'SecretRoleName',
        permissions: '0',
      })
    ).body as { id: string };
    expect(await readableExcerpt(`hi <@&${role.id}>`, BigInt(a.guild))).toBe('hi @SecretRoleName');
    expect(await readableExcerpt(`hi <@&${role.id}>`, BigInt(b.guild))).toBe('hi @role');
  }, 60_000);
});

describe('signing out cuts the gateway too (finding 7, Better Auth’s sign-out)', () => {
  it('POST /api/auth/sign-out publishes SESSIONS_REVOKED and revokes the ticket', async () => {
    const user = await createUser();
    const token = await ticketFor(user);
    const events: { event: string; data: unknown }[] = [];
    const listener = valkey.duplicate();
    await listener.subscribe(`user:${user.id}`);
    listener.on('message', (_from: string, raw: string) => {
      events.push(JSON.parse(raw) as { event: string; data: unknown });
    });
    try {
      const out = await fetch(`${API}/api/auth/sign-out`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, cookie: user.cookie },
        body: '{}',
      });
      expect(out.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await listener.quit();
    }
    const revoked = events.find((e) => e.event === 'SESSIONS_REVOKED');
    expect(revoked?.data).toMatchObject({ sessionIds: [expect.any(String)] });
    expect(await ticketAlive(token)).toBe(false);
  }, 30_000);
});

describe('an attachment’s upload URL lives a minute (second review)', () => {
  it('so the bytes can’t be swapped for long after the message is sent', async () => {
    const { user, channel } = await userWithServer();
    const ticket = await actingAs(user)('POST', `/api/v1/channels/${channel}/attachments`, {
      filename: 'photo.png',
      contentType: 'image/png',
      sizeBytes: 1000,
    });
    expect(ticket.status).toBe(200);
    const url = new URL(String(ticket.body?.['uploadUrl']));
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
    // An avatar's still lives five: it's confirmed and copied out of `pending/` with its ETag.
    const avatar = await actingAs(user)('POST', '/api/v1/users/@me/avatar', {
      format: 'png',
      size: 1000,
    });
    expect(new URL(String(avatar.body?.['uploadUrl'])).searchParams.get('X-Amz-Expires')).toBe(
      '300',
    );
  }, 30_000);
});

describe('signing in: an IPv6 /64 is one IP, and each account has its own bucket (second review)', () => {
  const random = (n: number) => Math.floor(Math.random() * n);
  /** One sign-in attempt from `ip` (the trusted proxy's last X-Forwarded-For entry). */
  const signIn = (ip: string, username: string, password = 'not-the-password') =>
    fetch(`${API}/api/auth/sign-in/username`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'x-forwarded-for': ip },
      body: JSON.stringify({ username, password }),
    }).then((response) => response.status);
  /** An IPv4 new on each call (only its bucket matters here: nothing is sent to it). */
  const freshIpv4 = () => [11 + random(80), random(256), random(256), 1 + random(250)].join('.');

  it('new addresses inside one /64 share the per-IP buckets', async () => {
    const prefix = `2001:db8:${random(0xffff).toString(16)}:${random(0xffff).toString(16)}`;
    const address = (n: number) => `${prefix}:${(n + 1).toString(16)}::1`;
    // The same account from a different address each time: the per-IP-and-account bucket (5).
    const account = `nobody-${generate().toString()}`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      statuses.push(await signIn(address(attempt), account));
    }
    expect(statuses.slice(0, 5)).not.toContain(429);
    expect(statuses[5]).toBe(429);
    // A different account each time (0.0.26): the per-IP cap for any account (30, five spent).
    const others: number[] = [];
    for (let attempt = 0; attempt < 26; attempt++) {
      others.push(await signIn(address(10 + attempt), `nobody-${generate().toString()}`));
    }
    expect(others.slice(0, 25)).not.toContain(429);
    expect(others[25]).toBe(429);
  }, 60_000);

  it('behind one shared IP (CGNAT), someone else’s failures don’t lock you out (0.0.26)', async () => {
    const shared = freshIpv4();
    const theirs = `nobody-${generate().toString()}`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) statuses.push(await signIn(shared, theirs));
    expect(statuses.slice(0, 5)).not.toContain(429);
    expect(statuses[5]).toBe(429);
    // Another person from the same IP still has their five tries, and the right password works.
    const user = await createUser();
    await register(user);
    const { username } = (await (
      await fetch(`${API}/api/v1/users/@me`, { headers: { cookie: user.cookie } })
    ).json()) as { username: string };
    expect(await signIn(shared, username)).toBe(401);
    expect(await signIn(shared, username, 'a-long-enough-password')).toBe(200);
    // A sign-up from that IP has its own bucket: the failed sign-ins didn't spend it.
    const signup = await fetch(`${API}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'x-forwarded-for': shared },
      body: '{}',
    });
    expect(signup.status).not.toBe(429);
  }, 30_000);

  it('a hundred failures in a row lock the account for a while, whatever the IP; the right password resets it', async () => {
    const user = await createUser();
    await register(user);
    const { username } = (await (
      await fetch(`${API}/api/v1/users/@me`, { headers: { cookie: user.cookie } })
    ).json()) as { username: string };

    // 99 failures from 99 IPs, then the right password: it resets.
    for (let attempt = 0; attempt < 99; attempt++) {
      expect(await signIn(freshIpv4(), username)).toBe(401);
    }
    expect(await signIn(freshIpv4(), username, 'a-long-enough-password')).toBe(200);

    // A hundred failures again from new IPs: all of them get their turn; the next one doesn't,
    // nor the right password from a new IP until the bucket refills.
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 101; attempt++)
      statuses.push(await signIn(freshIpv4(), username));
    expect(statuses.slice(0, 100)).toEqual(Array.from({ length: 100 }, () => 401));
    expect(statuses[100]).toBe(429);
    expect(await signIn(freshIpv4(), username, 'a-long-enough-password')).toBe(429);
    // The same name in capitals is the same account.
    expect(await signIn(freshIpv4(), username.toUpperCase())).toBe(429);
    await valkey.del(`rl:login-account:username:${username}`);
  }, 180_000);
});
