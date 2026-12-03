import { expect, test, type Page, type Route } from './utils/test.js';

/**
 * If the API (or whatever sits in front of it) fails when asked who you are, the app doesn't
 * loop: it makes a few requests, shows what's going on and offers to retry.
 *
 * It happened in production: something in front of the API answered 403 to `/users/@me`, the
 * shell mounted the page again, the page asked again and the Network tab filled up with
 * 15 ms requests with the screen black (lib/session.ts, `retryOnMount`).
 *
 * Everything from the API is intercepted: the test neither reads nor writes the database, and
 * it works the same against the development web as against any other pointing to another API.
 */

const TITLE = 'No se ha podido abrir Klang';

/** A user that passes as valid: just enough for the app to start without the API. */
const ME = {
  id: '100000000000000001',
  username: 'ana',
  displayName: 'Ana',
  avatarUrl: null,
  bannerUrl: null,
  accentColor: null,
  bio: null,
  isAnonymous: false,
  email: 'ana@ejemplo.com',
  emailVerified: true,
  status: 'online',
  flags: '0',
  createdAt: '2026-01-01T00:00:00.000Z',
};

type Responder = (route: Route) => Promise<void>;

/**
 * Intercepts the whole API: `/users/@me` with `respond`, which can be changed mid-test, and
 * everything else with a 403 (the gateway retries with its backoff; the settings fall back to
 * the defaults). Returns how many times `/users/@me` has been requested.
 */
async function intercept(
  page: Page,
  initial: Responder,
): Promise<{ requests: () => number; change: (next: Responder) => void }> {
  let respond = initial;
  let requests = 0;
  await page.route(/\/api\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/v1/users/@me') {
      requests++;
      await respond(route);
      return;
    }
    await route.fulfill({ status: 403, body: '' });
  });
  return {
    requests: () => requests,
    change: (next) => {
      respond = next;
    },
  };
}

const CASES: { name: string; respond: Responder; text: RegExp; requests: number }[] = [
  {
    name: 'a 403 with no body (the production one)',
    respond: (r) => r.fulfill({ status: 403, body: '' }),
    text: /El servidor no ha devuelto tu cuenta/,
    requests: 3,
  },
  {
    name: 'a 500',
    respond: (r) => r.fulfill({ status: 500, body: '' }),
    text: /El servidor no ha devuelto tu cuenta/,
    requests: 3,
  },
  {
    name: 'a 429',
    respond: (r) => r.fulfill({ status: 429, body: '' }),
    text: /demasiadas peticiones seguidas/,
    requests: 3,
  },
  {
    // A 200 that isn't a user (a proxy's page, a JSON of something else): it isn't taken as
    // a session, and asking again won't change it.
    name: "a JSON that isn't a user",
    respond: (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"hola":1}' }),
    text: /El servidor no ha devuelto tu cuenta/,
    requests: 1,
  },
  {
    name: 'a network failure',
    respond: (r) => r.abort(),
    text: /Comprueba tu conexión/,
    requests: 3,
  },
];

for (const testCase of CASES) {
  test(`with ${testCase.name}, few requests and the failure screen`, async ({ page }) => {
    const api = await intercept(page, testCase.respond);
    await page.goto('/messages');

    await expect(page.getByRole('heading', { name: TITLE })).toBeVisible();
    await expect(page.getByText(testCase.text)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reintentar' })).toBeEnabled();

    // Ten seconds idle: the requests don't go beyond those of the first attempt and its
    // retries. Before, there were hundreds per second.
    await page.waitForTimeout(10_000);
    expect(api.requests()).toBe(testCase.requests);
    await expect(page.getByRole('heading', { name: TITLE })).toBeVisible();
  });
}

test('"Try again" gets in as soon as the API is back', async ({ page }) => {
  const api = await intercept(page, (r) => r.fulfill({ status: 403, body: '' }));
  await page.goto('/messages');
  await expect(page.getByRole('button', { name: 'Reintentar' })).toBeEnabled();
  const before = api.requests();

  api.change((r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ME) }),
  );
  await page.getByRole('button', { name: 'Reintentar' }).click();

  await expect(page.getByRole('heading', { name: TITLE })).toBeHidden();
  await expect(page.getByText('Mensajes directos')).toBeVisible();
  expect(api.requests()).toBe(before + 1);
});

test('a "Try again" that fails again stays on the screen, without looping', async ({ page }) => {
  const api = await intercept(page, (r) => r.fulfill({ status: 500, body: '' }));
  await page.goto('/messages');
  await expect(page.getByRole('button', { name: 'Reintentar' })).toBeEnabled();
  expect(api.requests()).toBe(3);

  await page.getByRole('button', { name: 'Reintentar' }).click();
  // While it retries, the screen stays and the button says what it's doing.
  await expect(page.getByRole('button', { name: 'Reintentando…' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Reintentar' })).toBeEnabled();
  await page.waitForTimeout(5_000);
  expect(api.requests()).toBe(6);
});

test('a 401 is still "signed out": the landing, with no failure screen', async ({ page }) => {
  const api = await intercept(page, (r) =>
    r.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ code: 3000, message: 'Unauthenticated.' }),
    }),
  );
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Entrar sin registrarme' })).toBeVisible();
  await expect(page.getByRole('heading', { name: TITLE })).toHaveCount(0);
  await page.waitForTimeout(3_000);
  expect(api.requests()).toBe(1);
});
