import { eq, schema } from '@klang/db';
import { afterAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';

/**
 * The session lasts seven days from the last time it was extended, not from sign-in
 * (session.ts, `cookiesPendientes`). Better Auth extends it in the database when resolving
 * it, and the cookie with the new expiry has to reach the browser: without it, the session
 * closed exactly seven days after signing in even if the app was used daily (seen in
 * production, October 2026). Like servers.test.ts, it needs the API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const SEVEN_DAYS = 7 * 24 * 60 * 60;

async function signIn(): Promise<{ cookie: string; id: string }> {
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

const sessionCookie = (response: Response): string | undefined =>
  response.headers.getSetCookie().find((c) => c.includes('session_token='));

describe('a session in use does not expire', () => {
  afterAll(async () => {
    await sql.end();
  });

  it('just signed in, requests do not touch the cookie', async () => {
    const { cookie } = await signIn();
    const response = await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(sessionCookie(response)).toBeUndefined();
  });

  it('after a day, the API extends it in the database and sends the cookie with seven more days', async () => {
    const { cookie, id } = await signIn();
    // As if signed in two days ago: five are left.
    const remaining = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    await db
      .update(schema.sessions)
      .set({ expiresAt: remaining })
      .where(eq(schema.sessions.userId, BigInt(id)));

    const response = await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } });
    expect(response.status).toBe(200);
    const fresh = sessionCookie(response);
    expect(fresh).toBeDefined();
    expect(fresh).toContain(`Max-Age=${String(SEVEN_DAYS)}`);

    const [session] = await db
      .select({ expiresAt: schema.sessions.expiresAt })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, BigInt(id)))
      .limit(1);
    expect(session?.expiresAt.getTime() ?? 0).toBeGreaterThan(
      Date.now() + 6.9 * 24 * 60 * 60 * 1000,
    );

    // With the new cookie it's still signed in, and there's no need to send it again.
    const again = await fetch(`${API}/api/v1/users/@me`, {
      headers: { cookie: (fresh ?? '').split(';')[0] ?? '' },
    });
    expect(again.status).toBe(200);
    expect(sessionCookie(again)).toBeUndefined();
  });

  it('signing out still closes the session', async () => {
    const { cookie } = await signIn();
    const signOut = await fetch(`${API}/api/auth/sign-out`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: '{}',
    });
    expect(signOut.ok).toBe(true);
    const after = await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } });
    expect(after.status).toBe(401);
  });
});
