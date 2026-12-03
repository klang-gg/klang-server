import { expect, test, type APIRequestContext, type Browser, type Page } from './utils/test.js';
import { openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * Calls in DMs (docs/05): calling, it ringing for the other one, accepting or declining, the
 * camera and what's left written in the conversation. Two browsers, real LiveKit, and
 * Chromium's fake camera and microphone.
 */
test.use({
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
  permissions: ['microphone', 'camera'],
});

async function twoInADm(browser: Browser, newContext: () => Promise<APIRequestContext>) {
  const ca = await newContext();
  const cl = await newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  const permissions = { permissions: ['microphone', 'camera'] };
  const anaPage = await (await browser.newContext(permissions)).newPage();
  const luisPage = await (await browser.newContext(permissions)).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  // Luis is somewhere else in the app: the alert must reach him all the same.
  await luisPage.goto('/messages');
  await expect(anaPage.getByRole('heading', { level: 1, name: 'Luis' })).toBeVisible();
  return { anaPage, luisPage, channelId };
}

/** Someone's tile in the call panel. */
function tile(page: Page, name: RegExp | string) {
  return page.getByRole('region', { name: 'Llamada' }).getByRole('listitem', { name });
}

test('calling: it rings for the other one, they accept, the cameras are seen and the duration stays', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { anaPage, luisPage, channelId } = await twoInADm(browser, () =>
    playwright.request.newContext(),
  );

  await test.step('Ana calls and it rings for Luis, wherever he is', async () => {
    await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
    await expect(tile(anaPage, 'Luis, llamando')).toBeVisible({ timeout: 10_000 });

    const alert = luisPage.getByRole('alertdialog', { name: 'Llamada de Ana' });
    await expect(alert).toBeVisible({ timeout: 10_000 });
    await expect(alert).toContainText('Te está llamando');
  });

  await test.step('Luis accepts: he goes to the conversation and joins', async () => {
    await luisPage
      .getByRole('alertdialog', { name: 'Llamada de Ana' })
      .getByRole('button', { name: 'Aceptar', exact: true })
      .click();
    await expect(luisPage).toHaveURL(new RegExp(channelId));
    await expect(luisPage.getByRole('alertdialog')).toBeHidden();

    for (const page of [anaPage, luisPage]) {
      await expect(tile(page, /^Ana/)).toBeVisible({ timeout: 15_000 });
      await expect(tile(page, /^Luis/)).toBeVisible();
      await expect(tile(page, /llamando/)).toHaveCount(0);
    }
    await expect(luisPage.getByText('Ana ha empezado una llamada.')).toBeVisible();
  });

  await test.step('the voice bar keeps its status on one line, with the camera in it', async () => {
    // In a call the bar has four buttons; "Voice connected" broke into two lines.
    const status = anaPage.getByText('Voz conectada', { exact: true });
    await expect(status).toBeVisible({ timeout: 15_000 });
    const lines = await status.evaluate(
      (p) => p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight),
    );
    expect(Math.round(lines)).toBe(1);
    // Where you are, cut if it must, and whole on hover.
    await anaPage.getByRole('link', { name: 'Llamada con Luis' }).hover();
    await expect(anaPage.getByRole('tooltip', { name: 'Llamada con Luis' })).toBeVisible();
  });

  await test.step("Ana's camera reaches Luis", async () => {
    await anaPage.getByRole('button', { name: 'Encender la cámara' }).first().click();
    const video = tile(luisPage, /^Ana/).locator('video');
    await expect(video).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 })
      .toBeGreaterThan(0);
    // And it's turned off.
    await anaPage.getByRole('button', { name: 'Apagar la cámara' }).first().click();
    await expect(video).toHaveCount(0, { timeout: 10_000 });
  });

  await test.step('when both hang up, the conversation says how long it lasted', async () => {
    await anaPage.getByRole('button', { name: 'Colgar' }).click();
    await luisPage.getByRole('button', { name: 'Colgar' }).click();
    for (const page of [anaPage, luisPage]) {
      await expect(
        page.getByText(/Ana ha empezado una llamada que ha durado (unos segundos|1 minuto)\./),
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole('region', { name: 'Llamada' })).toBeHidden();
    }
  });
});

test("declining stops the ringing; if nobody answers, it's a missed call", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { anaPage, luisPage, channelId } = await twoInADm(browser, () =>
    playwright.request.newContext(),
  );

  await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
  const alert = luisPage.getByRole('alertdialog', { name: 'Llamada de Ana' });
  await expect(alert).toBeVisible({ timeout: 10_000 });

  await test.step('Luis declines: it stops ringing for him, and Ana sees it', async () => {
    await alert.getByRole('button', { name: 'Rechazar' }).click();
    await expect(alert).toBeHidden();
    await expect(tile(anaPage, 'Luis, llamando')).toHaveCount(0, { timeout: 10_000 });
    await expect(anaPage.getByRole('button', { name: 'Volver a llamar' })).toBeVisible();
  });

  await test.step('while the call goes on, Luis can join from the conversation', async () => {
    await luisPage.goto(`/messages/${channelId}`);
    await expect(
      luisPage.getByRole('region', { name: 'Llamada' }).getByRole('button', { name: 'Unirse' }),
    ).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Ana hangs up without anyone joining: missed call', async () => {
    await anaPage.getByRole('button', { name: 'Colgar' }).click();
    await expect(anaPage.getByText('Has llamado y nadie ha contestado.')).toBeVisible({
      timeout: 10_000,
    });
    await expect(luisPage.getByText('Llamada perdida de Ana.')).toBeVisible({ timeout: 10_000 });
  });
});

test("in the call the other one's screen is seen, it's enlarged, and the panel changes height", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { anaPage, luisPage } = await twoInADm(browser, () => playwright.request.newContext());
  await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
  await luisPage
    .getByRole('alertdialog', { name: 'Llamada de Ana' })
    .getByRole('button', { name: 'Aceptar', exact: true })
    .click();
  await expect(tile(luisPage, /^Ana/)).toBeVisible({ timeout: 15_000 });

  await test.step('Ana shares and Luis sees it inside the panel, enlarged', async () => {
    await anaPage.getByRole('button', { name: 'Compartir pantalla' }).first().click();
    const screen = tile(luisPage, 'Pantalla de Ana');
    await expect(screen).toBeVisible({ timeout: 15_000 });
    // Without asking for it, it isn't downloaded: you have to choose to watch it.
    await expect(screen.locator('video')).toHaveCount(0);
    await screen.getByRole('button', { name: 'Ver pantalla' }).click();

    await expect
      .poll(() => screen.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), {
        timeout: 15_000,
      })
      .toBeGreaterThan(0);
    await expect(luisPage.getByRole('button', { name: 'Ver a todos' })).toBeVisible();
    await expect(luisPage.getByRole('button', { name: 'Pantalla completa' })).toBeVisible();
    // Enlarged inside the panel: the floating viewer doesn't show on top.
    await expect(luisPage.getByRole('region', { name: /Pantalla de Ana/ })).toHaveCount(0);
  });

  await test.step("Ana's camera is enlarged in its place, and shrunk", async () => {
    const camera = luisPage
      .getByRole('region', { name: 'Llamada' })
      .getByRole('listitem', { name: 'Ana', exact: true });
    await camera.hover();
    await camera.getByRole('button', { name: 'Ampliar: Ana' }).click();
    const seeEveryone = luisPage.getByRole('button', { name: 'Ver a todos' });
    await expect(seeEveryone).toBeVisible();
    // With the mouse outside, the controls go away; when hovering again, they come back.
    await luisPage.mouse.move(5, 5);
    await expect(seeEveryone.locator('..')).toHaveCSS('opacity', '0');
    await camera.hover();
    await expect(seeEveryone.locator('..')).toHaveCSS('opacity', '1');
    await seeEveryone.click();
    await expect(luisPage.getByRole('button', { name: 'Ver a todos' })).toHaveCount(0);
  });

  await test.step("the bottom edge changes the panel's height, and it's remembered", async () => {
    const panel = luisPage.getByRole('region', { name: 'Llamada' });
    const edge = luisPage.getByRole('separator', { name: 'Cambiar el alto de la llamada' });
    const before = (await panel.boundingBox())?.height ?? 0;
    const box = await edge.boundingBox();
    if (!box) throw new Error('no edge');
    await luisPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await luisPage.mouse.down();
    await luisPage.mouse.move(box.x + box.width / 2, box.y + 80, { steps: 5 });
    await luisPage.mouse.up();
    await expect
      .poll(async () => (await panel.boundingBox())?.height ?? 0)
      .toBeGreaterThan(before + 60);

    const now = (await panel.boundingBox())?.height ?? 0;
    await luisPage.reload();
    await expect(luisPage.getByRole('region', { name: 'Llamada' })).toBeVisible({
      timeout: 15_000,
    });
    expect(Math.abs(((await panel.boundingBox())?.height ?? 0) - now)).toBeLessThan(2);
  });
});

/** The names of the tiles in the order they're painted: left to right, top to bottom. */
function tileOrder(page: Page) {
  return page
    .getByRole('region', { name: 'Llamada' })
    .getByRole('listitem')
    .evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')));
}

/** Ana calls and Luis accepts: both inside, each one seeing the other's tile. */
async function inTheCall(anaPage: Page, luisPage: Page) {
  await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
  await luisPage
    .getByRole('alertdialog', { name: 'Llamada de Ana' })
    .getByRole('button', { name: 'Aceptar', exact: true })
    .click();
  await expect(tile(anaPage, 'Luis')).toBeVisible({ timeout: 15_000 });
  await expect(tile(luisPage, 'Ana')).toBeVisible({ timeout: 15_000 });
}

test('in a call I always go first, and muting or deafening shows on the tile without anyone moving', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { anaPage, luisPage } = await twoInADm(browser, () => playwright.request.newContext());
  await inTheCall(anaPage, luisPage);

  await test.step('each one sees themselves on the left', async () => {
    await expect.poll(() => tileOrder(anaPage)).toEqual(['Ana', 'Luis']);
    await expect.poll(() => tileOrder(luisPage)).toEqual(['Luis', 'Ana']);
  });

  await test.step('Ana mutes herself: everyone sees it on her tile, and nobody moves', async () => {
    await anaPage.getByRole('button', { name: 'Silenciar el micrófono' }).first().click();
    for (const page of [anaPage, luisPage]) {
      await expect(tile(page, 'Ana').getByLabel('Silenciado', { exact: true })).toBeVisible({
        timeout: 10_000,
      });
    }
    expect(await tileOrder(anaPage)).toEqual(['Ana', 'Luis']);
    expect(await tileOrder(luisPage)).toEqual(['Luis', 'Ana']);
  });

  await test.step('Luis deafens himself and turns on the camera: the same', async () => {
    await luisPage.getByRole('button', { name: 'Ensordecer', exact: true }).first().click();
    for (const page of [anaPage, luisPage]) {
      await expect(tile(page, 'Luis').getByLabel('Ensordecido', { exact: true })).toBeVisible({
        timeout: 10_000,
      });
    }
    await luisPage.getByRole('button', { name: 'Encender la cámara' }).first().click();
    await expect(tile(anaPage, 'Luis').locator('video')).toBeVisible({ timeout: 15_000 });
    expect(await tileOrder(anaPage)).toEqual(['Ana', 'Luis']);
    expect(await tileOrder(luisPage)).toEqual(['Luis', 'Ana']);
  });

  await test.step('back to normal, the icons go away', async () => {
    await anaPage.getByRole('button', { name: 'Activar el micrófono' }).first().click();
    await luisPage.getByRole('button', { name: 'Volver a oír' }).first().click();
    await expect(tile(luisPage, 'Ana').getByLabel('Silenciado', { exact: true })).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(tile(anaPage, 'Luis').getByLabel('Ensordecido', { exact: true })).toHaveCount(0, {
      timeout: 10_000,
    });
  });
});

test("right click on a tile: the person's whole menu, with their volume on top", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { anaPage, luisPage } = await twoInADm(browser, () => playwright.request.newContext());
  await inTheCall(anaPage, luisPage);
  const menu = anaPage.getByRole('menu');

  await test.step('the menu of a person, as everywhere, with the volume first', async () => {
    await tile(anaPage, 'Luis').click({ button: 'right' });
    // Whose it is, then what's most used in a call (Luis's volume), then the usual ones (docs/08).
    const items = await menu
      .locator('[role="menuitem"], input[type="range"]')
      .evaluateAll((all) =>
        all.map((el) => (el instanceof HTMLInputElement ? 'slider' : el.textContent)),
      );
    expect(items.slice(0, 3)).toEqual(['slider', 'Silenciar para mí', 'Ver el perfil']);
    for (const name of [
      'Mencionar',
      'Enviar un mensaje',
      'Quitar de amigos',
      'Bloquear',
      'Reportar',
      'Copiar el ID de usuario',
    ]) {
      await expect(menu.getByRole('menuitem', { name })).toBeVisible();
    }
    await anaPage.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  });

  await test.step("Luis's volume is changed from his tile, and it's remembered", async () => {
    await tile(anaPage, 'Luis').click({ button: 'right' });
    const slider = menu.getByRole('slider', { name: /Volumen de Luis/ });
    await expect(slider).toHaveValue('100');
    await slider.fill('40');
    await expect(menu.getByText('40%')).toBeVisible();
    await anaPage.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await tile(anaPage, 'Luis').click({ button: 'right' });
    await expect(slider).toHaveValue('40');
  });

  await test.step('silenced for me: the tile says so, and it is undone from the same menu', async () => {
    await menu.getByRole('menuitem', { name: 'Silenciar para mí' }).click();
    await expect(tile(anaPage, 'Luis').getByLabel('Silenciado para ti')).toBeVisible();
    // Only for me: Luis doesn't see anything on his own tile.
    await expect(tile(luisPage, 'Luis').getByLabel('Silenciado para ti')).toHaveCount(0);
    await tile(anaPage, 'Luis').click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Volver a oír' }).click();
    await expect(tile(anaPage, 'Luis').getByLabel('Silenciado para ti')).toHaveCount(0);
  });

  await test.step('on my own tile, my own menu: no volume, nothing to block', async () => {
    await tile(anaPage, 'Ana').click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Ver el perfil' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Copiar el ID de usuario' })).toBeVisible();
    await expect(menu.getByRole('slider')).toHaveCount(0);
    for (const name of ['Silenciar para mí', 'Enviar un mensaje', 'Bloquear', 'Reportar']) {
      await expect(menu.getByRole('menuitem', { name })).toHaveCount(0);
    }
    await anaPage.keyboard.press('Escape');
  });

  await test.step('"Profile" opens it', async () => {
    await tile(anaPage, 'Luis').click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Ver el perfil' }).click();
    await expect(anaPage.getByRole('dialog', { name: 'Luis', exact: true })).toBeVisible();
  });
});

test('stopping sharing and sharing again: the screen comes back in the grid, not enlarged', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { anaPage, luisPage } = await twoInADm(browser, () => playwright.request.newContext());
  await inTheCall(anaPage, luisPage);
  const share = anaPage.getByRole('button', { name: 'Compartir pantalla' }).first();
  const stop = anaPage.getByRole('button', { name: 'Dejar de compartir pantalla' }).first();

  await test.step('Ana shares and enlarges it; Luis watches it, also enlarged', async () => {
    await share.click();
    const mine = tile(anaPage, 'Pantalla de Ana (tú)');
    await expect(mine).toBeVisible({ timeout: 15_000 });
    await mine.hover();
    await mine.getByRole('button', { name: 'Ampliar: Pantalla de Ana (tú)' }).click();
    await luisPage.getByRole('button', { name: 'Ver pantalla' }).click();
    for (const page of [anaPage, luisPage]) {
      await expect(page.getByRole('button', { name: 'Ver a todos' })).toBeVisible();
    }
  });

  await test.step('she stops: both go back to the grid', async () => {
    await stop.click();
    for (const page of [anaPage, luisPage]) {
      await expect(tile(page, /^Pantalla de Ana/)).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByRole('button', { name: 'Ver a todos' })).toHaveCount(0);
    }
  });

  await test.step('she shares again: it comes in the grid, after her tile, for both', async () => {
    await share.click();
    await expect(tile(anaPage, 'Pantalla de Ana (tú)')).toBeVisible({ timeout: 15_000 });
    await expect(tile(luisPage, 'Pantalla de Ana')).toBeVisible({ timeout: 15_000 });
    for (const page of [anaPage, luisPage]) {
      await expect(page.getByRole('button', { name: 'Ver a todos' })).toHaveCount(0);
    }
    expect(await tileOrder(anaPage)).toEqual(['Ana', 'Pantalla de Ana (tú)', 'Luis']);
    expect(await tileOrder(luisPage)).toEqual(['Luis', 'Ana', 'Pantalla de Ana']);
  });
});

test("neither a tile's menu nor an enlarged tile comes back by itself; the menu key opens it", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const { anaPage, luisPage } = await twoInADm(browser, () => playwright.request.newContext());
  await inTheCall(anaPage, luisPage);
  const share = anaPage.getByRole('button', { name: 'Compartir pantalla' }).first();
  const stop = anaPage.getByRole('button', { name: 'Dejar de compartir pantalla' }).first();
  const luisMenu = luisPage.getByRole('menu');

  await test.step("the menu of Ana's screen closes when she stops, and doesn't reopen when she shares again", async () => {
    await share.click();
    await expect(tile(luisPage, 'Pantalla de Ana')).toBeVisible({ timeout: 15_000 });
    await tile(luisPage, 'Pantalla de Ana').click({ button: 'right' });
    await expect(luisMenu).toBeVisible();
    await stop.click();
    await expect(tile(luisPage, 'Pantalla de Ana')).toHaveCount(0, { timeout: 10_000 });
    await expect(luisMenu).toHaveCount(0);
    await share.click();
    await expect(tile(luisPage, 'Pantalla de Ana')).toBeVisible({ timeout: 15_000 });
    await luisPage.waitForTimeout(500);
    await expect(luisMenu).toHaveCount(0);
    await stop.click();
    await expect(tile(luisPage, 'Pantalla de Ana')).toHaveCount(0, { timeout: 10_000 });
  });

  await test.step('an enlarged tile has no button inside: the menu key opens its menu', async () => {
    await tile(anaPage, 'Luis').dblclick();
    await expect(anaPage.getByRole('button', { name: 'Ver a todos' })).toBeVisible();
    await tile(anaPage, 'Luis').focus();
    await anaPage.keyboard.press('Shift+F10');
    await expect(
      anaPage.getByRole('menu').getByRole('menuitem', { name: 'Ver el perfil' }),
    ).toBeVisible();
    await anaPage.keyboard.press('Escape');
  });

  await test.step('hanging up with it enlarged: the next call starts in the grid', async () => {
    await anaPage.getByRole('button', { name: 'Colgar' }).first().click();
    await luisPage.getByRole('button', { name: 'Colgar' }).first().click();
    await expect(tile(anaPage, 'Luis')).toHaveCount(0, { timeout: 15_000 });
    await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
    // It rings for Luis: his tile comes back with the same key, and isn't enlarged.
    await expect(tile(anaPage, /Luis/)).toBeVisible({ timeout: 15_000 });
    await expect(anaPage.getByRole('button', { name: 'Ver a todos' })).toHaveCount(0);
  });
});

test('in a group call each one sees themselves first and the others in the order they joined', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const cm = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const marta = await createUser(cm, 'Marta');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  await makeFriends({ context: ca, user: ana }, { context: cm, user: marta });
  const { channelId } = await openDm(ca, ana, [luis.id, marta.id]);
  const pages: Page[] = [];
  for (const person of [ana, luis, marta]) {
    const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
    await signIn(page, person);
    await page.goto(`/messages/${channelId}`);
    pages.push(page);
  }
  const [anaPage, luisPage, martaPage] = pages as [Page, Page, Page];

  // Ana calls; Luis joins, and then Marta.
  await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
  for (const [page, count] of [
    [luisPage, 2],
    [martaPage, 3],
  ] as const) {
    await page
      .getByRole('alertdialog', { name: /^Llamada de/ })
      .getByRole('button', { name: 'Aceptar', exact: true })
      .click();
    await expect(tile(anaPage, /^(Ana|Luis|Marta)$/)).toHaveCount(count, { timeout: 15_000 });
  }
  const expected = [
    [anaPage, ['Ana', 'Luis', 'Marta']],
    [luisPage, ['Luis', 'Ana', 'Marta']],
    [martaPage, ['Marta', 'Ana', 'Luis']],
  ] as const;
  for (const [page, order] of expected) {
    await expect.poll(() => tileOrder(page), { timeout: 15_000 }).toEqual(order);
  }

  // Muting and deafening, in any order, doesn't move anyone.
  await anaPage.getByRole('button', { name: 'Silenciar el micrófono' }).first().click();
  await martaPage.getByRole('button', { name: 'Ensordecer', exact: true }).first().click();
  await expect(tile(luisPage, 'Marta').getByLabel('Ensordecido', { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await expect(tile(luisPage, 'Ana').getByLabel('Silenciado', { exact: true })).toBeVisible();
  for (const [page, order] of expected) expect(await tileOrder(page)).toEqual(order);
});

/** The volume of each `<audio>` the call plays, in the order they were added. */
function audioVolumes(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLAudioElement>('body > audio')].map((a) => a.volume),
  );
}

test("a shared screen's sound has its own volume, on the enlarged screen and in its menu", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const { anaPage, luisPage } = await twoInADm(browser, () => playwright.request.newContext());
  await inTheCall(anaPage, luisPage);
  // Only Ana's voice plays for Luis.
  await expect.poll(() => audioVolumes(luisPage), { timeout: 15_000 }).toEqual([1]);

  await anaPage.getByRole('button', { name: 'Compartir pantalla' }).first().click();
  const screen = tile(luisPage, 'Pantalla de Ana');
  await screen.getByRole('button', { name: 'Ver pantalla' }).click({ timeout: 15_000 });
  // Watching it, its sound arrives: a second <audio>, separate from her voice.
  await expect.poll(() => audioVolumes(luisPage), { timeout: 15_000 }).toEqual([1, 1]);
  const enlargedVolume = luisPage
    .getByRole('region', { name: 'Llamada' })
    .getByRole('slider', { name: 'Volumen de la pantalla' });

  await test.step('the enlarged screen carries its volume, which only changes its sound', async () => {
    await screen.hover();
    await expect(enlargedVolume).toBeVisible();
    await enlargedVolume.fill('40');
    await expect.poll(() => audioVolumes(luisPage)).toEqual([1, 0.4]);
    // On her own enlarged screen Ana doesn't get it: she doesn't hear herself.
    const mine = tile(anaPage, 'Pantalla de Ana (tú)');
    await mine.hover();
    await mine.getByRole('button', { name: 'Ampliar: Pantalla de Ana (tú)' }).click();
    await expect(anaPage.getByRole('button', { name: 'Ver a todos' })).toBeVisible();
    await expect(anaPage.getByRole('slider', { name: 'Volumen de la pantalla' })).toHaveCount(0);
  });

  await test.step("the screen's menu has the same volume, and silences it", async () => {
    await screen.click({ button: 'right' });
    const menu = luisPage.getByRole('menu');
    await expect(menu.getByRole('slider', { name: /Volumen de la pantalla/ })).toHaveValue('40');
    await expect(menu.getByRole('slider', { name: /Volumen de Ana/ })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Silenciar la pantalla' }).click();
    await expect.poll(() => audioVolumes(luisPage)).toEqual([1, 0]);
    await screen.click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Activar el sonido de la pantalla' }).click();
    await expect.poll(() => audioVolumes(luisPage)).toEqual([1, 1]);
    // And the one on the enlarged screen follows it.
    await screen.hover();
    await expect(enlargedVolume).toHaveValue('100');
  });
});
