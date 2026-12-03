import type { PresenceCount } from '@klang/shared';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The rail tooltip (`GET /guilds/:id/presence-count`), against the real API (the stack has
 * to be running): online and members, only for whoever is inside.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const ORIGIN = { origin: WEB, 'content-type': 'application/json' };

async function createUser(registered = false): Promise<string> {
  const signup = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!signup.ok) throw new Error(`Could not create the user (HTTP ${String(signup.status)}).`);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username: `g${suffix}`,
        displayName: 'Globo',
        email: `g${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!claim.ok) throw new Error(`Could not register (HTTP ${String(claim.status)}).`);
  }
  return cookie;
}

async function request(cookie: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
}

describe('the rail tooltip', () => {
  let ana: string;
  let guild: string;
  let code: string;

  beforeAll(async () => {
    ana = await createUser(true);
    const created = await request(ana, 'POST', '/api/v1/guilds', { name: 'Globo' });
    const { id, systemChannelId } = created.body as { id: string; systemChannelId: string };
    guild = id;
    const invite = await request(ana, 'POST', `/api/v1/channels/${systemChannelId}/invites`, {});
    code = (invite.body as { code: string }).code;
  }, 30_000);

  it('gives the members and how many are online to whoever is inside', async () => {
    const luis = await createUser();
    expect((await request(luis, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);

    const tooltip = await request(luis, 'GET', `/api/v1/guilds/${guild}/presence-count`);
    expect(tooltip.status).toBe(200);
    const { memberCount, onlineCount } = tooltip.body as PresenceCount;
    expect(memberCount).toBe(2);
    // With no gateway connected nobody is online; with the app open, someone: between 0 and 2.
    expect(onlineCount).toBeGreaterThanOrEqual(0);
    expect(onlineCount).toBeLessThanOrEqual(2);
  }, 30_000);

  it('to whoever is not inside, as if it did not exist', async () => {
    const eva = await createUser();
    const tooltip = await request(eva, 'GET', `/api/v1/guilds/${guild}/presence-count`);
    expect(tooltip.status).toBe(404);
  }, 30_000);
});
