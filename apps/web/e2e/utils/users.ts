import type { APIRequestContext, Page } from '@playwright/test';

/**
 * The API and the web under test. By default, those of `pnpm dev`; with `E2E_API_URL` and
 * `E2E_WEB_URL` they point to another stack (another copy of the repo with its database and
 * its ports) without touching the running one.
 */
export const API = process.env['E2E_API_URL'] ?? 'http://localhost:3001';
export const WEB = process.env['E2E_WEB_URL'] ?? 'http://localhost:5173';
/** That stack's gateway, for the tests that act as the desktop app (op 3 by hand). */
export const GATEWAY = process.env['E2E_GATEWAY_URL'] ?? 'ws://localhost:3002/?v=1&encoding=json';
export const ORIGIN = { origin: WEB, 'content-type': 'application/json' };

export interface TestUser {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

/**
 * Signs up an anonymous user and gives them a name.
 *
 * Each user needs their **own** request context. A page's `request` shares the cookie jar
 * with it, so reusing it would send the first user's session when signing up the second,
 * and the API refuses an anonymous account signing in again as anonymous.
 */
export async function createUser(request: APIRequestContext, name: string): Promise<TestUser> {
  const signUp = await request.post(`${API}/api/auth/sign-in/anonymous`, {
    headers: ORIGIN,
    data: {},
  });

  // The anonymous sign-up bucket is 10/hour per IP: repeating the test many times in a
  // row runs it out, and without this message the failure shows up five steps later as a
  // Postgres error that says nothing.
  if (!signUp.ok()) {
    throw new Error(`Could not create the test user (HTTP ${String(signUp.status())}).`);
  }

  const cookie = signUp
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value.split(';')[0])
    .join('; ');

  await request.patch(`${API}/api/v1/users/@me`, {
    headers: { ...ORIGIN, cookie },
    data: { displayName: name },
  });

  const me = (await (
    await request.get(`${API}/api/v1/users/@me`, { headers: { cookie } })
  ).json()) as { id: string; username: string };

  return { cookie, ...me };
}

/** A request from one side and the acceptance from the other: the real path, no shortcuts. */
export async function makeFriends(
  a: { context: APIRequestContext; user: TestUser },
  b: { context: APIRequestContext; user: TestUser },
): Promise<void> {
  await a.context.post(`${API}/api/v1/users/@me/relationships`, {
    headers: { ...ORIGIN, cookie: a.user.cookie },
    data: { username: b.user.username },
  });
  await b.context.put(`${API}/api/v1/users/@me/relationships/${a.user.id}`, {
    headers: { ...ORIGIN, cookie: b.user.cookie },
    data: { type: 'friend' },
  });
}

export async function openDm(
  context: APIRequestContext,
  user: TestUser,
  recipientIds: readonly string[],
): Promise<{ channelId: string; guildId: string }> {
  const response = await context.post(`${API}/api/v1/users/@me/channels`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { recipientIds: [...recipientIds] },
  });

  const channel = (await response.json()) as { channelId: string; guildId: string };
  if (!/^\d+$/.test(channel.channelId)) {
    throw new Error(`Could not open the DM: ${JSON.stringify(channel)}`);
  }
  return channel;
}

/**
 * Puts a user's session into a tab.
 *
 * It splits on the **first** '=' and not on all of them: the cookie's value is signed
 * base64 and has '=' inside, so splitting on all of them would truncate it and leave an
 * invalid session intermittently.
 */
export async function signIn(page: Page, user: TestUser): Promise<void> {
  await page.context().addCookies(
    user.cookie.split('; ').map((pair) => {
      const cut = pair.indexOf('=');
      return {
        name: pair.slice(0, cut),
        value: pair.slice(cut + 1),
        domain: 'localhost',
        path: '/',
      };
    }),
  );
}

/**
 * Opens your own profile, which is edited in Settings › Profile.
 *
 * It's opened the way anyone opens it: the card with your name, bottom left, which opens
 * your status and "Edit profile".
 */
export async function openOwnProfile(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
  await page.getByRole('menuitem', { name: 'Editar tu perfil' }).click();
  await page
    .getByRole('dialog', { name: 'Ajustes' })
    .getByRole('heading', { name: 'Perfil', exact: true })
    .waitFor();
}

export async function openSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await page.getByRole('heading', { name: 'Ajustes' }).waitFor();
}

/**
 * From the profile card (what clicking someone opens, docs/08) to their full profile: their
 * avatar leads there.
 */
export async function openProfileDialog(page: Page, name: string): Promise<void> {
  await page
    .getByRole('dialog', { name: `Perfil de ${name}` })
    .getByRole('button', { name: 'Ver perfil completo' })
    .click();
}
