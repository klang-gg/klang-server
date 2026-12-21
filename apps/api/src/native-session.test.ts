import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';

import { eq, inArray, schema } from '@klang/db';
import { ErrorCode, SESSION_TOKEN_HEADER, TWO_FACTOR_HEADER } from '@klang/shared';
import { afterAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * The mobile app's session (docs/19 §5, native-session.ts): a bearer token instead of the cookie,
 * and the web's cookie exactly as before. Like the other auth tests, it needs the API running.
 *
 * The native requests go through `node:http`, not `fetch`: Node's `fetch` adds
 * `Sec-Fetch-Mode: cors` like a browser, and React Native's doesn't. A native client sends
 * no `Origin`, no `Sec-Fetch-*` and no cookies.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const BROWSER = { origin: WEB, 'content-type': 'application/json' };
const PASSWORD = 'a-long-enough-password';

const created: bigint[] = [];

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Record<string, unknown> | null;
}

/** A request as the app makes it: only the headers given, nothing a browser adds. */
function native(
  method: string,
  path: string,
  options: {
    readonly token?: string;
    readonly headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<Answer> {
  const url = new URL(path, API);
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
    ...options.headers,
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

function header(answer: Answer, name: string): string | undefined {
  const value = answer.headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

/** Empties this stack's sign-in buckets: these tests sign in a lot. */
async function clearSignInLimits(): Promise<void> {
  for (const bucket of [
    'login',
    'login-ip',
    'login-account',
    'signup',
    'anonymous',
    'two-factor',
    'account',
  ]) {
    const keys = await valkey.keys(`rl:${bucket}:*`);
    if (keys.length > 0) await valkey.del(...keys);
  }
}

function uniqueName(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** An account signed up from the app: its username, its id and the token it got. */
async function nativeSignUp(): Promise<{ username: string; id: string; token: string }> {
  await clearSignInLimits();
  const username = uniqueName('app');
  const signUp = await native('POST', '/api/auth/sign-up/email', {
    body: { email: `${username}@example.com`, password: PASSWORD, name: 'App', username },
  });
  expect(signUp.status).toBe(200);
  const id = (signUp.body?.['user'] as { id: string }).id;
  created.push(BigInt(id));
  const token = header(signUp, SESSION_TOKEN_HEADER);
  expect(token).toBeDefined();
  return { username, id, token: token ?? '' };
}

async function nativeSignIn(username: string): Promise<Answer> {
  await clearSignInLimits();
  return native('POST', '/api/auth/sign-in/username', { body: { username, password: PASSWORD } });
}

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

/** The cookies a response sets, ready for a `cookie` header (the deleted ones left out). */
function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .filter((value) => value !== undefined && !value.endsWith('='))
    .join('; ');
}

afterAll(async () => {
  if (created.length > 0) await db.delete(schema.users).where(inArray(schema.users.id, created));
  await sql.end();
  valkey.disconnect();
});

describe('the app signs in with a bearer token', () => {
  it('signing up and in return the signed token in set-auth-token, and it opens the API', async () => {
    const account = await nativeSignUp();
    // The cookie's value: the token, a dot and its signature.
    expect(account.token).toMatch(/^[^.]+\.[^.]+$/);

    const signIn = await nativeSignIn(account.username);
    expect(signIn.status).toBe(200);
    const token = header(signIn, SESSION_TOKEN_HEADER) ?? '';
    expect(token).toMatch(/^[^.]+\.[^.]+$/);
    // Nothing is exposed to CORS, not even to the app.
    expect(header(signIn, 'access-control-expose-headers')).toBeUndefined();

    const me = await native('GET', '/api/v1/users/@me', { token });
    expect(me.status).toBe(200);
    expect(me.body?.['id']).toBe(account.id);

    const ticket = await native('POST', '/api/v1/gateway/ticket', { token });
    expect(ticket.status).toBe(200);
    expect(typeof ticket.body?.['token']).toBe('string');

    // Settings › Security marks this session as the current one, with the bearer too.
    const sessions = await native('GET', '/api/v1/users/@me/sessions', { token });
    const list = sessions.body as unknown as { id: string; current: boolean }[];
    expect(list.filter((s) => s.current)).toHaveLength(1);
    expect(list).toHaveLength(2);
  }, 60_000);

  it('a bare, unsigned or forged token is refused', async () => {
    const { token } = await nativeSignUp();
    const [bare] = token.split('.');
    for (const candidate of [
      bare ?? '',
      `${bare ?? ''}.${'A'.repeat(43)}=`,
      `forged.${'A'.repeat(43)}=`,
      'nonsense',
    ]) {
      const me = await native('GET', '/api/v1/users/@me', { token: candidate });
      expect(me.status, candidate).toBe(401);
      expect(me.body?.['code']).toBe(ErrorCode.UNAUTHENTICATED);
    }
    // And Better Auth's own routes don't see a session either.
    const session = await native('GET', '/api/auth/get-session', { token: bare ?? '' });
    expect(session.body).toBeNull();
  }, 60_000);

  it('signing out with the bearer closes the session', async () => {
    const { token } = await nativeSignUp();
    const out = await native('POST', '/api/auth/sign-out', { token, body: {} });
    expect(out.status).toBe(200);
    const me = await native('GET', '/api/v1/users/@me', { token });
    expect(me.status).toBe(401);
    expect(me.body?.['code']).toBe(ErrorCode.UNAUTHENTICATED);
  }, 60_000);

  it('a session closed from Settings › Security, or expired, stops working', async () => {
    const account = await nativeSignUp();
    const other = header(await nativeSignIn(account.username), SESSION_TOKEN_HEADER) ?? '';

    // Closed from the other device.
    const sessions = await native('GET', '/api/v1/users/@me/sessions', { token: account.token });
    const target = (sessions.body as unknown as { id: string; current: boolean }[]).find(
      (s) => !s.current,
    );
    const closed = await native('DELETE', `/api/v1/users/@me/sessions/${target?.id ?? ''}`, {
      token: account.token,
    });
    expect(closed.status).toBe(204);
    expect((await native('GET', '/api/v1/users/@me', { token: other })).status).toBe(401);
    expect((await native('POST', '/api/v1/gateway/ticket', { token: other })).status).toBe(401);

    // Expired.
    await db
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.sessions.userId, BigInt(account.id)));
    const me = await native('GET', '/api/v1/users/@me', { token: account.token });
    expect(me.status).toBe(401);
    expect(me.body?.['code']).toBe(ErrorCode.UNAUTHENTICATED);
  }, 60_000);

  it('the admin panel doesn’t open with a bearer', async () => {
    const account = await nativeSignUp();
    await db.insert(schema.staffMembers).values({ userId: BigInt(account.id), role: 'moderator' });
    const me = await native('GET', '/api/admin/v1/me', { token: account.token });
    expect(me.status).toBe(401);
    expect(me.body?.['code']).toBe(ErrorCode.UNAUTHENTICATED);
  }, 60_000);
});

describe('the two-factor step without cookies', () => {
  /** An account signed up from the app with 2FA turned on, the bearer way. */
  async function withTwoFactor(): Promise<{ username: string; secret: string; id: string }> {
    const account = await nativeSignUp();
    const enable = await native('POST', '/api/auth/two-factor/enable', {
      token: account.token,
      body: { password: PASSWORD },
    });
    expect(enable.status).toBe(200);
    const secret = new URL(enable.body?.['totpURI'] as string).searchParams.get('secret') ?? '';
    const confirm = await native('POST', '/api/auth/two-factor/verify-totp', {
      token: account.token,
      body: { code: totpCode(secret) },
    });
    expect(confirm.status).toBe(200);
    // Turning it on replaces the session: the new token comes in the same header.
    const replaced = header(confirm, SESSION_TOKEN_HEADER) ?? '';
    expect(replaced).not.toBe('');
    expect((await native('GET', '/api/v1/users/@me', { token: replaced })).status).toBe(200);
    return { username: account.username, secret, id: account.id };
  }

  it('the sign-in returns the challenge in a header, and the code gets the token', async () => {
    const account = await withTwoFactor();
    const signIn = await nativeSignIn(account.username);
    expect(signIn.status).toBe(200);
    expect(signIn.body?.['twoFactorRedirect']).toBe(true);
    // No session yet: no token.
    expect(header(signIn, SESSION_TOKEN_HEADER)).toBeUndefined();
    const challenge = header(signIn, TWO_FACTOR_HEADER) ?? '';
    expect(challenge).toMatch(/^2fa-[^.]+\.[^.]+$/);

    // A wrong code, then the right one, with the same challenge.
    const wrong = await native('POST', '/api/auth/two-factor/verify-totp', {
      headers: { [TWO_FACTOR_HEADER]: challenge },
      body: { code: totpCode(account.secret) === '000000' ? '111111' : '000000' },
    });
    expect(wrong.status).toBe(401);
    const verify = await native('POST', '/api/auth/two-factor/verify-totp', {
      headers: { [TWO_FACTOR_HEADER]: challenge },
      body: { code: totpCode(account.secret) },
    });
    expect(verify.status).toBe(200);
    const token = header(verify, SESSION_TOKEN_HEADER) ?? '';
    expect(token).toMatch(/^[^.]+\.[^.]+$/);
    expect(header(verify, TWO_FACTOR_HEADER)).toBeUndefined();

    const me = await native('GET', '/api/v1/users/@me', { token });
    expect(me.status).toBe(200);
    expect((await native('POST', '/api/v1/gateway/ticket', { token })).status).toBe(200);
    // The session is marked as having passed the code (what the panel asks for).
    const rows = await db
      .select({ verifiedAt: schema.sessions.twoFactorVerifiedAt })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, BigInt(account.id)));
    expect(rows.some((row) => row.verifiedAt !== null)).toBe(true);

    // The challenge is spent.
    const again = await native('POST', '/api/auth/two-factor/verify-totp', {
      headers: { [TWO_FACTOR_HEADER]: challenge },
      body: { code: totpCode(account.secret) },
    });
    expect(again.status).toBe(401);
  }, 60_000);

  it('a forged challenge is refused, and the challenge as a cookie without Origin too', async () => {
    const account = await withTwoFactor();
    const forged = await native('POST', '/api/auth/two-factor/verify-totp', {
      headers: { [TWO_FACTOR_HEADER]: `2fa-forged.${'A'.repeat(43)}=` },
      body: { code: totpCode(account.secret) },
    });
    expect(forged.status).toBe(401);
    expect(header(forged, SESSION_TOKEN_HEADER)).toBeUndefined();

    // Sending Better Auth's cookie by hand, without `Origin`, is what its CSRF check stops:
    // that's why the challenge travels in a header of ours.
    const signIn = await nativeSignIn(account.username);
    const challenge = header(signIn, TWO_FACTOR_HEADER) ?? '';
    const asCookie = await native('POST', '/api/auth/two-factor/verify-totp', {
      headers: { cookie: `better-auth.two_factor=${encodeURIComponent(challenge)}` },
      body: { code: totpCode(account.secret) },
    });
    expect(asCookie.status).toBe(403);
  }, 60_000);

  it('a browser’s sign-in with 2FA gets the cookie, never the challenge header', async () => {
    const account = await withTwoFactor();
    await clearSignInLimits();
    const signIn = await fetch(`${API}/api/auth/sign-in/username`, {
      method: 'POST',
      headers: BROWSER,
      body: JSON.stringify({ username: account.username, password: PASSWORD }),
    });
    expect(signIn.status).toBe(200);
    expect(signIn.headers.get(TWO_FACTOR_HEADER)).toBeNull();
    expect(signIn.headers.get(SESSION_TOKEN_HEADER)).toBeNull();
    const challenge = cookieOf(signIn);
    expect(challenge).toContain('two_factor=');

    const verify = await fetch(`${API}/api/auth/two-factor/verify-totp`, {
      method: 'POST',
      headers: { ...BROWSER, cookie: challenge },
      body: JSON.stringify({ code: totpCode(account.secret) }),
    });
    expect(verify.status).toBe(200);
    expect(verify.headers.get(SESSION_TOKEN_HEADER)).toBeNull();
    const cookie = cookieOf(verify);
    expect(cookie).toContain('session_token=');
    expect((await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).status).toBe(200);
  }, 60_000);
});

describe('the web keeps its cookie and never sees a token', () => {
  it('signing up and in from the web: cookie, no token, nothing exposed', async () => {
    await clearSignInLimits();
    const username = uniqueName('web');
    const signUp = await fetch(`${API}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: BROWSER,
      body: JSON.stringify({
        email: `${username}@example.com`,
        password: PASSWORD,
        name: 'Web',
        username,
      }),
    });
    expect(signUp.status).toBe(200);
    created.push(BigInt(((await signUp.json()) as { user: { id: string } }).user.id));
    expect(signUp.headers.get(SESSION_TOKEN_HEADER)).toBeNull();
    expect(signUp.headers.get('access-control-expose-headers')).toBeNull();
    expect(cookieOf(signUp)).toContain('session_token=');

    await clearSignInLimits();
    const signIn = await fetch(`${API}/api/auth/sign-in/username`, {
      method: 'POST',
      headers: BROWSER,
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(signIn.status).toBe(200);
    expect(signIn.headers.get(SESSION_TOKEN_HEADER)).toBeNull();
    expect(signIn.headers.get('access-control-expose-headers')).toBeNull();
    const cookie = cookieOf(signIn);
    expect(cookie).toContain('session_token=');
    expect((await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).status).toBe(200);
  }, 60_000);

  it('a session the API extends with the cookie doesn’t hand out the token either', async () => {
    const anonymous = await fetch(`${API}/api/auth/sign-in/anonymous`, {
      method: 'POST',
      headers: BROWSER,
      body: '{}',
    });
    expect(anonymous.headers.get(SESSION_TOKEN_HEADER)).toBeNull();
    const cookie = cookieOf(anonymous);
    const id = ((await anonymous.json()) as { user: { id: string } }).user.id;
    created.push(BigInt(id));
    // As if signed in two days ago: Better Auth extends it and sets the cookie again.
    await db
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.sessions.userId, BigInt(id)));
    // Same-origin GETs carry no `Origin`: the cookie is enough to keep the token out.
    const session = await native('GET', '/api/auth/get-session', { headers: { cookie } });
    expect(session.status).toBe(200);
    expect(header(session, 'set-cookie')).toContain('session_token=');
    expect(header(session, SESSION_TOKEN_HEADER)).toBeUndefined();
    expect(header(session, 'access-control-expose-headers')).toBeUndefined();
  }, 60_000);

  it('CORS lets the web send neither the challenge header nor read anything extra', async () => {
    const preflight = await fetch(`${API}/api/auth/sign-in/username`, {
      method: 'OPTIONS',
      headers: {
        origin: WEB,
        'access-control-request-method': 'POST',
        'access-control-request-headers': TWO_FACTOR_HEADER,
      },
    });
    const allowed = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    expect(allowed).not.toContain(TWO_FACTOR_HEADER);
    expect(preflight.headers.get('access-control-expose-headers')).toBeNull();
  }, 30_000);
});
