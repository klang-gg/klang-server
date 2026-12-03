import { expect, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * Favourite GIFs (docs/00, docs/02 `gif_favorites`). KLIPY isn't really called: our API's
 * search and its CDN's files are simulated, as in gifs.spec.ts. What's tested is ours: the
 * heart, the favourites view, that it's saved in the account and that it reaches another
 * session without reloading.
 */

/** A real 1x1 PNG, instead of KLIPY's files. */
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

/**
 * A real video clip (WebM, half a second), recorded in the browser itself: the favourites warn
 * if their clip doesn't load, so an image pretending to be one won't do.
 */
async function testClip(page: Page): Promise<Buffer> {
  await page.goto('about:blank');
  const base64 = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('No 2D canvas.');
    const recorder = new MediaRecorder(canvas.captureStream(20), { mimeType: 'video/webm' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      chunks.push(event.data);
    };
    const end = new Promise<void>((resolve) => {
      recorder.onstop = () => {
        resolve();
      };
    });
    recorder.start();
    for (let i = 0; i < 10; i++) {
      g.fillStyle = `hsl(${String(i * 36)} 70% 50%)`;
      g.fillRect(0, 0, 64, 36);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    recorder.stop();
    await end;
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  });
  return Buffer.from(base64, 'base64');
}

async function simulateKlipy(page: Page, broken: readonly string[] = []): Promise<void> {
  const clip = await testClip(page);
  await page.route(`${API}/api/v1/gifs?*`, (route) =>
    route.fulfill({
      json: { gifs: [gif('g1', 'Hola'), gif('g2', 'Adiós'), gif('g3', 'Gato')], next: null },
      headers: {
        'access-control-allow-origin': ORIGIN.origin,
        'access-control-allow-credentials': 'true',
      },
    }),
  );
  await page.route('https://static.klipy.com/**', (route) =>
    broken.some((id) => route.request().url().includes(`/${id}.`))
      ? route.fulfill({ status: 404 })
      : route.request().url().endsWith('.mp4')
        ? route.fulfill({ body: clip, contentType: 'video/webm' })
        : route.fulfill({ body: PNG, contentType: 'image/png' }),
  );
}

test("save and remove a GIF with its heart, and see it in another session's favourites", async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  // Ana, in two sessions at once (the laptop and the phone).
  const here = await (await browser.newContext()).newPage();
  const there = await (await browser.newContext()).newPage();
  for (const page of [here, there]) {
    await simulateKlipy(page);
    await signIn(page, ana);
    await page.goto(`/messages/${channelId}`);
  }

  await test.step('the heart shows on hover, and saves right away', async () => {
    await here.getByRole('button', { name: 'GIFs' }).click();
    const tile = here.getByRole('listitem').filter({
      has: here.getByRole('button', { name: 'Enviar «Gato»' }),
    });
    const heart = tile.getByRole('button', { name: 'Guardar' });
    // What appears is its wrapper (theme.css, `.revealable`).
    const wrapper = heart.locator('xpath=..');
    await expect(wrapper).toHaveCSS('opacity', '0');
    await tile.hover();
    await expect(wrapper).toHaveCSS('opacity', '1');
    await heart.click();
    await expect(tile.getByRole('button', { name: 'Quitar de guardados' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  await test.step('with the keyboard too: focus shows it', async () => {
    const tile = here.getByRole('listitem').filter({
      has: here.getByRole('button', { name: 'Enviar «Hola»' }),
    });
    await here.getByRole('button', { name: 'Enviar «Hola»' }).focus();
    await here.keyboard.press('Tab');
    await expect(tile.getByRole('button', { name: 'Guardar' })).toBeFocused();
    await expect(tile.getByRole('button', { name: 'Guardar' }).locator('xpath=..')).toHaveCSS(
      'opacity',
      '1',
    );
    await here.keyboard.press('Enter');
    await expect(tile.getByRole('button', { name: 'Quitar de guardados' })).toBeVisible();
  });

  await test.step("the search's heart shows the favourites, newest to oldest", async () => {
    await here.getByRole('button', { name: 'GIFs guardados' }).click();
    const favourites = here.getByRole('list', { name: 'GIFs guardados' });
    await expect(favourites.getByRole('button', { name: /^Enviar/ })).toHaveCount(2);
    await expect(favourites.getByRole('button', { name: /^Enviar/ }).nth(0)).toHaveAccessibleName(
      'Enviar «Hola»',
    );
    await expect(favourites.getByRole('button', { name: /^Enviar/ }).nth(1)).toHaveAccessibleName(
      'Enviar «Gato»',
    );
  });

  await test.step('they are saved in the account: the other session sees them on opening the picker', async () => {
    await there.getByRole('button', { name: 'GIFs' }).click();
    await there.getByRole('button', { name: 'GIFs guardados' }).click();
    const favourites = there.getByRole('list', { name: 'GIFs guardados' });
    await expect(favourites.getByRole('button', { name: /^Enviar/ })).toHaveCount(2);
  });

  await test.step('removing one here removes it there without reloading or asking again', async () => {
    let requests = 0;
    there.on('request', (request) => {
      if (request.url().includes('/gif-favorites')) requests++;
    });
    await here.getByRole('list', { name: 'GIFs guardados' }).getByRole('listitem').first().hover();
    await here
      .getByRole('list', { name: 'GIFs guardados' })
      .getByRole('button', { name: 'Quitar de guardados' })
      .first()
      .click();
    await expect(
      here.getByRole('list', { name: 'GIFs guardados' }).getByRole('button', { name: /^Enviar/ }),
    ).toHaveCount(1);
    await expect(
      there.getByRole('list', { name: 'GIFs guardados' }).getByRole('button', { name: /^Enviar/ }),
    ).toHaveCount(1, { timeout: 10_000 });
    await expect(there.getByRole('button', { name: 'Enviar «Gato»' })).toBeVisible();
    expect(requests).toBe(0);
  });

  await test.step('sending a favourite sends it like any GIF', async () => {
    await here.getByRole('button', { name: 'Enviar «Gato»' }).click();
    const sent = here.getByRole('log').getByLabel('GIF', { exact: true });
    await expect(sent).toHaveAttribute('src', 'https://static.klipy.com/md/g3.mp4');
  });
});

test('a favourite GIF that no longer loads can be removed', async ({ page, playwright }) => {
  const ca = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const cl = await playwright.request.newContext();
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  // Saved through the API, as the picker would leave it.
  const { title, url, preview, poster, width, height } = gif('g9', 'Ya no existe');
  const saved = await ca.put(`${API}/api/v1/users/@me/gif-favorites/g9`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { title, url, preview, poster, width, height },
  });
  expect(saved.status()).toBe(204);

  // What isn't from KLIPY isn't saved.
  const foreign = await ca.put(`${API}/api/v1/users/@me/gif-favorites/g10`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { title: 'x', url: 'https://espia.example/a.mp4', preview: url, poster, width, height },
  });
  expect(foreign.status()).toBe(400);

  await simulateKlipy(page, ['g9']);
  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  await page.getByRole('button', { name: 'GIFs' }).click();
  await page.getByRole('button', { name: 'GIFs guardados' }).click();

  const list = page.getByRole('list', { name: 'GIFs guardados' });
  await expect(list.getByText('Este GIF ya no carga')).toBeVisible();
  // Its heart shows without hovering: it's the only thing that can be done with it.
  const remove = list.getByRole('button', { name: 'Quitar de guardados' });
  await expect(remove).toBeVisible();
  await remove.click();
  await expect(
    page.getByText('Guarda los GIFs que más uses con el corazón que sale al pasar por encima.'),
  ).toBeVisible();

  // Removing is optimistic: the list empties before the API answers, so we wait for the
  // server to reflect it instead of asking it just once (in CI, the request sometimes hadn't
  // arrived yet).
  await expect
    .poll(async () => {
      const response = await ca.get(`${API}/api/v1/users/@me/gif-favorites`, {
        headers: { cookie: ana.cookie },
      });
      return ((await response.json()) as { gifs: unknown[] }).gifs;
    })
    .toEqual([]);
});
