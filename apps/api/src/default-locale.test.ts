import { ErrorCode } from '@klang/shared';
import { describe, expect, it } from 'vitest';

/**
 * What the API creates or says without going through the client comes out in the language
 * of whoever asks and, if it isn't one of ours, in English (docs/01, languages). Against the
 * real API, like `servers.test.ts`: the stack has to be running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const ORIGIN = { origin: WEB, 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly username: string;
  readonly displayName: string;
}

interface Server {
  channels: { name: string; type: string }[];
}

async function createUser(acceptLanguage: string): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...ORIGIN, 'accept-language': acceptLanguage },
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    username: string;
    displayName: string;
  };
  return { cookie, ...me };
}

async function registered(acceptLanguage: string): Promise<User> {
  const user = await createUser(acceptLanguage);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `t${suffix}`,
      displayName: 'Probadora',
      email: `t${suffix}@example.com`,
      password: 'a-long-enough-password',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  return user;
}

async function createServer(
  user: User,
  acceptLanguage: string,
  body: Record<string, unknown>,
): Promise<Server> {
  const response = await fetch(`${API}/api/v1/guilds`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie, 'accept-language': acceptLanguage },
    body: JSON.stringify({ name: 'Idiomas', template: 'friends', ...body }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as Server;
}

const names = (server: Server) => server.channels.map((c) => c.name);

describe('English by default', () => {
  it('an anonymous account is born as `guest-…`, with the name in its language or in English', async () => {
    const korean = await createUser('ko-KR,ko;q=0.9');
    expect(korean.username).toMatch(/^guest-[a-z0-9]+$/);
    expect(korean.displayName).toBe('Guest');

    const german = await createUser('de-DE,de;q=0.9');
    expect(german.username).toMatch(/^guest-/);
    expect(german.displayName).toBe('Gast');
  }, 30_000);

  it('a template’s channels, in the language the client says', async () => {
    const ana = await registered('es-ES');
    // What the dialog sends beats the header: it's what it has shown.
    expect(names(await createServer(ana, 'es-ES', { locale: 'de' }))).toEqual([
      'Text',
      'allgemein',
      'pläne',
      'fotos',
      'Sprache',
      'Treffpunkt',
      'Zocken',
    ]);
    expect(names(await createServer(ana, 'ko-KR', { locale: 'ja' }))).toContain('一般');
  }, 30_000);

  it('without a client language, the account’s, the device’s or English', async () => {
    const ana = await registered('ko-KR');

    // A device that speaks none of ours: in English.
    expect(names(await createServer(ana, 'ko-KR', {}))).toEqual([
      'Text',
      'general',
      'plans',
      'photos',
      'Voice',
      'Lounge',
      'Gaming',
    ]);

    // It follows the device: the request's one.
    expect(names(await createServer(ana, 'pt-BR', {}))).toContain('geral');

    // The one the account chose wins over the device's.
    const setting = await fetch(`${API}/api/v1/users/@me/settings`, {
      method: 'PATCH',
      headers: { ...ORIGIN, cookie: ana.cookie },
      body: JSON.stringify({ locale: 'fr' }),
    });
    expect(setting.ok).toBe(true);
    expect(names(await createServer(ana, 'ko-KR', {}))).toContain('général');
  }, 30_000);

  it('errors carry their `code` and the `message` is in English', async () => {
    const noSession = await fetch(`${API}/api/v1/users/@me`, {
      headers: { 'accept-language': 'es-ES' },
    });
    expect(noSession.status).toBe(401);
    expect(await noSession.json()).toEqual({
      code: ErrorCode.UNAUTHENTICATED,
      message: 'You need to sign in.',
    });

    // `details` with text too.
    const anonymous = await createUser('es-ES');
    const create = await fetch(`${API}/api/v1/guilds`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie: anonymous.cookie },
      body: JSON.stringify({ name: 'No va' }),
    });
    expect(create.status).toBe(403);
    expect(await create.json()).toMatchObject({
      code: ErrorCode.MISSING_ACCESS,
      details: { account: 'Sign up to create servers.' },
    });
  }, 30_000);
});
