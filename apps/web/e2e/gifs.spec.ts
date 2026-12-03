import { expect, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * The GIF picker. KLIPY isn't really called in the tests (it needs a key and counts quota):
 * our API's response and its CDN's files are simulated here. What's tested is ours: search,
 * pick, send and see it in both tabs.
 */

/** A real 1x1 PNG, served instead of KLIPY's files. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const gif = (id: string, title: string) => ({
  id,
  title,
  url: `https://static.klipy.com/md/${id}.mp4`,
  preview: `https://static.klipy.com/sm/${id}.mp4`,
  poster: `https://static.klipy.com/sm/${id}.jpg`,
  width: 480,
  height: 270,
});

async function simulateKlipy(page: Page): Promise<string[]> {
  const queries: string[] = [];
  await page.route(`${API}/api/v1/gifs?*`, async (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    queries.push(q);
    await route.fulfill({
      json: {
        gifs: q === '' ? [gif('a1', 'Hola'), gif('a2', 'Adiós')] : [gif('p1', 'Perro bailando')],
        next: null,
      },
      headers: {
        'access-control-allow-origin': ORIGIN.origin,
        'access-control-allow-credentials': 'true',
      },
    });
  });
  await page.route('https://static.klipy.com/**', (route) =>
    route.fulfill({ body: PNG, contentType: 'image/png' }),
  );
  return queries;
}

test('picking a GIF sends it and it shows in both tabs', async ({ browser, playwright }) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  const anaPage = await (await browser.newContext()).newPage();
  const luisPage = await (await browser.newContext()).newPage();
  const queries = await simulateKlipy(anaPage);
  await simulateKlipy(luisPage);
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto(`/messages/${channelId}`);

  await test.step("on opening, what's trending; on typing, it searches", async () => {
    await anaPage.getByRole('button', { name: 'GIFs' }).click();
    const search = anaPage.getByLabel('Busca un GIF');
    await expect(search).toBeFocused();
    await expect(anaPage.getByRole('button', { name: 'Enviar «Hola»' })).toBeVisible();

    await search.fill('perro');
    await expect(anaPage.getByRole('button', { name: 'Enviar «Perro bailando»' })).toBeVisible();
    // Debounced: not one request per letter.
    expect(queries.filter((q) => q !== '')).toEqual(['perro']);
  });

  await test.step('picking it sends it and it shows as an image, not as a link', async () => {
    await anaPage.getByRole('button', { name: 'Enviar «Perro bailando»' }).click();
    await expect(anaPage.getByLabel('Busca un GIF')).toBeHidden();

    for (const page of [anaPage, luisPage]) {
      const image = page.getByLabel('GIF', { exact: true });
      await expect(image).toBeVisible({ timeout: 10_000 });
      await expect(image).toHaveAttribute('src', 'https://static.klipy.com/md/p1.mp4');
      // The space is reserved by its dimensions: 480 × 270.
      const box = await image.boundingBox();
      expect(Math.round(((box?.width ?? 0) / (box?.height ?? 1)) * 100)).toBe(178);
      await expect(page.getByText('static.klipy.com')).toHaveCount(0);
    }
  });
});

test("a URL from another site stays as text, it isn't loaded as an image", async ({
  page,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);
  await cl.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { content: 'https://espia.example/pixel.gif#1x1' },
  });

  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  await expect(page.getByText('https://espia.example/pixel.gif#1x1')).toBeVisible();
  await expect(page.getByLabel('GIF', { exact: true })).toHaveCount(0);
});

test("without a KLIPY key, the picker says it isn't available", async ({ page, playwright }) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);
  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);

  // Without a key, the API answers 503 (simulated: in development there may be a key).
  await page.route(`${API}/api/v1/gifs?*`, (route) =>
    route.fulfill({
      status: 503,
      json: { code: 1001, message: 'El servicio no está disponible temporalmente.' },
      headers: {
        'access-control-allow-origin': ORIGIN.origin,
        'access-control-allow-credentials': 'true',
      },
    }),
  );
  await page.getByRole('button', { name: 'GIFs' }).click();
  await expect(page.getByText('Los GIFs no están disponibles ahora mismo.')).toBeVisible();
});
