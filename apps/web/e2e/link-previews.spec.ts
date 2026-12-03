import { createServer, type Server } from 'node:http';

import { proxiedSource, simulateImageProxy } from './utils/image-proxy.js';
import { landscape } from './utils/images.js';
import { expect, test, type Browser, type Page, type PlaywrightWorkerArgs } from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Link previews (docs/02, `messages.embeds`).
 *
 * The test pages are served by this file on the machine itself: the API can only fetch them
 * because the test environment has `LINK_PREVIEWS_ALLOW_LOCAL=true` (docs/09), which never
 * goes to production. The images and the YouTube player aren't really loaded: the browser
 * asks the image proxy (0.0.25, docs/09) for the images and YouTube for its player, and they're
 * answered here (`utils/image-proxy.ts`). It never asks the images' websites.
 */

/** Where the test pages listen (changed with E2E_PUERTO_DE_PAGINAS if it's taken). */
const PAGES_PORT = Number(process.env['E2E_PUERTO_DE_PAGINAS'] ?? 3007);
const PAGES = `http://127.0.0.1:${String(PAGES_PORT)}`;
const IMAGES = 'https://images.klang.test';

/** A page with a real head: OpenGraph, Twitter and its colour. */
function article(number: number): string {
  return `<!doctype html>
<html lang="es"><head>
  <meta charset="utf-8">
  <title>Página ${String(number)} (title)</title>
  <meta property="og:site_name" content="El Diario de Prueba">
  <meta property="og:title" content="Abren un mirador sobre el valle después de diez años de obras">
  <meta property="og:description" content="La pasarela, de 120 metros, cuelga sobre el río y se puede recorrer a pie desde el pueblo. Los vecinos llevaban una década esperándola.">
  <meta property="og:image" content="${IMAGES}/cover-${String(number)}.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="theme-color" content="#e8590c">
</head><body><h1>No se lee</h1></body></html>`;
}

let server: Server;

test.beforeAll(async () => {
  server = createServer((request, response) => {
    const number = /^\/article\/(\d+)$/.exec(request.url ?? '')?.[1];
    if (number !== undefined) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(article(Number(number)));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(PAGES_PORT, '127.0.0.1', resolve);
  });
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

/** Each test with its own page: the API keeps each URL's preview for 24 h. */
let next = Date.now() % 1_000_000;
function newPageUrl(): string {
  next++;
  return `${PAGES}/article/${String(next)}`;
}

/** Answers what the browser would ask for outside: the image proxy and the player. */
async function simulateOutside(
  page: Page,
): Promise<{ player: string[]; proxied: string[]; direct: string[] }> {
  const image = await landscape(page, 1200, 630);
  const player: string[] = [];
  // Through the proxy; and, if the app ever asked the websites directly, answered too (so the
  // test sees an image load) but recorded, and the test fails.
  const { proxied, direct } = await simulateImageProxy(page, image, [
    IMAGES,
    'https://i.ytimg.com',
  ]);
  await page.route(`${IMAGES}/**`, (route) =>
    route.fulfill({ body: image, contentType: 'image/png' }),
  );
  await page.route('https://i.ytimg.com/**', (route) =>
    route.fulfill({ body: image, contentType: 'image/png' }),
  );
  await page.route('https://www.youtube-nocookie.com/**', (route) => {
    player.push(route.request().url());
    return route.fulfill({
      body: '<!doctype html><title>Reproductor</title>',
      contentType: 'text/html',
    });
  });
  return { player, proxied, direct };
}

async function prepare(
  browser: Browser,
  playwright: PlaywrightWorkerArgs['playwright'],
): Promise<{
  ana: TestUser;
  channelId: string;
  anaPage: Page;
  luisPage: Page;
  player: string[];
  /** What each tab asked the images' websites directly for: always nothing. */
  direct: string[];
}> {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  const anaPage = await (await browser.newContext()).newPage();
  const luisPage = await (await browser.newContext()).newPage();
  const { player, direct } = await simulateOutside(anaPage);
  const luisOutside = await simulateOutside(luisPage);
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto(`/messages/${channelId}`);
  // Both connected to the gateway (each sees the other online) before writing. In a DM the
  // right column is the other person's profile, with their status.
  for (const page of [anaPage, luisPage]) {
    await expect(
      page
        .getByRole('complementary', { name: /^Perfil de / })
        .locator('p', { hasText: 'En línea' }),
    ).toBeVisible({ timeout: 15_000 });
  }
  return { ana, channelId, anaPage, luisPage, player, direct: [...direct, ...luisOutside.direct] };
}

async function write(page: Page, text: string): Promise<void> {
  const field = page.getByRole('textbox', { name: /Escribe/ });
  await field.fill(text);
  await field.press('Enter');
}

test("a link shows with its website's card, in both tabs", async ({ browser, playwright }) => {
  const { anaPage, luisPage, direct } = await prepare(browser, playwright);
  const url = newPageUrl();

  await write(anaPage, `mira esto ${url}`);

  for (const page of [anaPage, luisPage]) {
    const card = page.locator('article[data-embed="link"]');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('El Diario de Prueba')).toBeVisible();
    const title = card.getByRole('link', {
      name: 'Abren un mirador sobre el valle después de diez años de obras',
    });
    await expect(title).toHaveAttribute('href', url);
    await expect(title).toHaveAttribute('target', '_blank');
    await expect(card.getByText(/La pasarela, de 120 metros/)).toBeVisible();

    // The image comes through Klang's image proxy (0.0.25, docs/09): the website never sees
    // who reads. The address carries the website's URL, signed by the API.
    const image = card.locator('img');
    await expect
      .poll(async () => proxiedSource(await image.getAttribute('src')))
      .toMatch(/^https:\/\/images\.klang\.test\/cover-\d+\.png$/);
    await expect(image).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);

    // The bar carries the website's colour.
    await expect(card.locator('span[aria-hidden="true"]').first()).toHaveCSS(
      'background-color',
      'rgb(232, 89, 12)',
    );

    // And the message's link is a real link.
    await expect(page.getByRole('log').getByRole('link', { name: url })).toHaveAttribute(
      'rel',
      'noopener noreferrer nofollow ugc',
    );
  }
  // Neither tab asked the website for the image.
  expect(direct).toEqual([]);
});

test('a YouTube video plays inside, one at a time', async ({ browser, playwright }) => {
  const { anaPage, luisPage, player, direct } = await prepare(browser, playwright);

  await write(anaPage, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42');
  await write(anaPage, 'y este otro https://youtu.be/jNQXAC9IVRw');

  const cards = anaPage.locator('article[data-embed="video"]');
  await expect(cards).toHaveCount(2, { timeout: 15_000 });
  const first = cards.nth(0);
  const second = cards.nth(1);
  await expect(first.getByText('YouTube', { exact: true })).toBeVisible();
  // The thumbnail is YouTube's, through the image proxy (0.0.25): YouTube doesn't see who reads
  // until they hit play.
  await expect
    .poll(async () => proxiedSource(await first.locator('img').getAttribute('src')))
    .toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  // If the message is only the URL, the link and the card are shown.
  await expect(
    anaPage
      .getByRole('log')
      .getByRole('link', { name: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42' }),
  ).toBeVisible();

  await test.step('on hitting play, the cookieless player in its place', async () => {
    const box = await first.getByRole('button', { name: /^Reproducir/ }).boundingBox();
    await first.getByRole('button', { name: /^Reproducir/ }).click();
    const iframe = first.locator('iframe');
    await expect(iframe).toHaveAttribute(
      'src',
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&start=42',
    );
    await expect(iframe).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    // In the same slot: nothing jumps.
    const iframeBox = await iframe.boundingBox();
    expect(Math.round(iframeBox?.height ?? 0)).toBe(Math.round(box?.height ?? -1));
    await expect.poll(() => player.length).toBe(1);
  });

  await test.step('playing another stops the first', async () => {
    await second.getByRole('button', { name: /^Reproducir/ }).click();
    await expect(second.locator('iframe')).toHaveAttribute(
      'src',
      'https://www.youtube-nocookie.com/embed/jNQXAC9IVRw?autoplay=1&rel=0',
    );
    await expect(first.locator('iframe')).toHaveCount(0);
    await expect(first.getByRole('button', { name: /^Reproducir/ })).toBeVisible();
  });

  // It reaches Luis the same, without playing anything until he hits it.
  await expect(luisPage.locator('article[data-embed="video"]')).toHaveCount(2, {
    timeout: 15_000,
  });
  await expect(luisPage.locator('iframe')).toHaveCount(0);
  expect(direct).toEqual([]);
});

test('the author removes the previews, and between angle brackets there are none', async ({
  browser,
  playwright,
}) => {
  const { anaPage, luisPage } = await prepare(browser, playwright);
  const url = newPageUrl();
  const withoutPreview = newPageUrl();

  await write(anaPage, `una ${url}`);
  const card = anaPage.locator('article[data-embed="link"]');
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(luisPage.locator('article[data-embed="link"]')).toBeVisible({
    timeout: 15_000,
  });

  await test.step("Luis can't remove them: the button doesn't show for him", async () => {
    await luisPage.locator('article[data-embed="link"]').hover();
    await expect(luisPage.getByRole('button', { name: 'Quitar vistas previas' })).toHaveCount(0);
  });

  await test.step('Ana can, confirming it', async () => {
    await card.hover();
    await anaPage.getByRole('log').getByRole('button', { name: 'Quitar vistas previas' }).click();
    const dialog = anaPage.getByRole('dialog', { name: 'Quitar vistas previas' });
    await expect(dialog.getByText(/no vuelven, aunque edites el mensaje/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Quitar vistas previas' }).click();
    await expect(card).toHaveCount(0);
    await expect(luisPage.locator('article[data-embed="link"]')).toHaveCount(0, {
      timeout: 10_000,
    });
    // The link stays.
    await expect(anaPage.getByRole('log').getByRole('link', { name: url })).toBeVisible();
  });

  await test.step('on coming back in they stay removed', async () => {
    await luisPage.reload();
    await expect(luisPage.getByRole('log').getByRole('link', { name: url })).toBeVisible();
    await expect(luisPage.locator('article[data-embed]')).toHaveCount(0);
  });

  await test.step('a link between angle brackets shows without them and without a preview', async () => {
    await write(anaPage, `esta no <${withoutPreview}>`);
    const link = luisPage.getByRole('log').getByRole('link', { name: withoutPreview });
    await expect(link).toBeVisible();
    await expect(luisPage.getByText(`<${withoutPreview}>`)).toHaveCount(0);
    // Neither a reserved slot nor a card, not even after waiting as long as it would take.
    await expect(luisPage.locator('[data-embed-pending]')).toHaveCount(0);
    await luisPage.waitForTimeout(1500);
    await expect(luisPage.locator('article[data-embed]')).toHaveCount(0);
  });
});

test("the API doesn't let the internal network be fetched (and removing someone else's gives 403)", async ({
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  const sent = await ca.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: 'http://169.254.169.254/latest/meta-data/ y http://10.0.0.1/' },
  });
  const { id } = (await sent.json()) as { id: string };

  // It does get computed (it comes out `[]`), but with no preview: both addresses are blocked.
  await expect
    .poll(
      async () => {
        const messages = (await (
          await ca.get(`${API}/api/v1/channels/${channelId}/messages`, {
            headers: { cookie: ana.cookie },
          })
        ).json()) as { id: string; embeds: unknown[] | null }[];
        return messages.find((m) => m.id === id)?.embeds;
      },
      { timeout: 15_000 },
    )
    .toEqual([]);

  const foreign = await cl.delete(`${API}/api/v1/channels/${channelId}/messages/${id}/embeds`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  expect(foreign.status()).toBe(403);
});
