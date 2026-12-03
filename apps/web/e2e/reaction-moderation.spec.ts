import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Removing other people's reactions (docs/04, removing others' reactions; docs/08,
 * reactions), end to end: whoever moderates removes one person's from "View reactions" and
 * that person sees it right away; removes all of a message's from its menu, with
 * confirmation; and whoever lacks the permission sees none of the buttons.
 *
 * If `E2E_CAPTURAS` names a folder, it leaves there the screenshots (in dark mode) of "View
 * reactions" with the buttons and of the message's menu.
 */
const SCREENSHOTS = process.env['E2E_CAPTURAS'];
const MANAGE_MESSAGES = 1n << 2n;

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  await page.screenshot({ path: `${SCREENSHOTS}/reactions-mod-${name}.png` });
}

async function registered(ctx: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  return user;
}

/** An API request as someone, waiting if their bucket runs out (docs/01). */
async function call(
  ctx: APIRequestContext,
  user: TestUser,
  method: string,
  path: string,
  data?: object,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    const response = await ctx.fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(data === undefined ? {} : { data }),
    });
    if (response.status() === 429 && attempt < 20) {
      await new Promise((done) => setTimeout(done, 1_000));
      continue;
    }
    expect(response.ok(), `${method} ${path}: ${String(response.status())}`).toBe(true);
    const text = await response.text();
    return (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
  }
}

async function tab(browser: Browser, user: TestUser, path: string): Promise<Page> {
  const page = await (await browser.newContext({ locale: 'es-ES', colorScheme: 'dark' })).newPage();
  await signIn(page, user);
  await page.goto(path);
  return page;
}

const chip = (page: Page, text: string, emoji: string) =>
  page
    .locator('article', { hasText: text })
    .getByRole('button', { name: new RegExp(`^${emoji} \\d`) });

test("whoever moderates removes another person's reaction and all of a message's; without permission, not one button", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  // Ana, the owner; Bea moderates (a role with MANAGE_MESSAGES); Luis and Carla react.
  const [ca, cb, cl, cc] = await Promise.all([
    apiRequest.newContext(),
    apiRequest.newContext(),
    apiRequest.newContext(),
    apiRequest.newContext(),
  ]);
  const ana = await registered(ca, 'Ana');
  const bea = await createUser(cb, 'Bea');
  const luis = await createUser(cl, 'Luis');
  const carla = await createUser(cc, 'Carla');
  const server = (await call(ca, ana, 'POST', '/api/v1/guilds', { name: 'Moderar' })) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const { code } = (await call(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {})) as {
    code: string;
  };
  for (const [ctx, person] of [
    [cb, bea],
    [cl, luis],
    [cc, carla],
  ] as const) {
    await call(ctx, person, 'POST', `/api/v1/invites/${code}`);
  }
  const { id: role } = (await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/roles`, {
    name: 'Moderación',
    permissions: MANAGE_MESSAGES.toString(),
  })) as { id: string };
  await call(ca, ana, 'PUT', `/api/v1/guilds/${server.id}/members/${bea.id}/roles/${role}`);

  const messages = `/api/v1/channels/${general}/messages`;
  const write = async (content: string) =>
    ((await call(ca, ana, 'POST', messages, { content })) as { id: string }).id;
  const react = (ctx: APIRequestContext, person: TestUser, id: string, emoji: string) =>
    call(ctx, person, 'PUT', `${messages}/${id}/reactions/${encodeURIComponent(emoji)}/@me`);
  const first = await write('Primero con reacciones');
  const second = await write('Segundo con reacciones');
  for (const id of [first, second]) {
    await react(cl, luis, id, '👍');
    await react(cc, carla, id, '👍');
    await react(cc, carla, id, '🎉');
  }

  const path = `/servers/${server.id}/${general}`;
  const beaPage = await tab(browser, bea, path);
  const luisPage = await tab(browser, luis, path);
  const carlaPage = await tab(browser, carla, path);
  for (const page of [beaPage, luisPage, carlaPage]) {
    await expect(chip(page, 'Segundo con reacciones', '👍')).toBeVisible();
  }

  await test.step('Bea removes Luis\'s from "View reactions", and Luis sees it right away', async () => {
    const his = chip(luisPage, 'Primero con reacciones', '👍');
    await expect(his).toHaveAccessibleName('👍 2, la tuya');

    await chip(beaPage, 'Primero con reacciones', '👍').click({ button: 'right' });
    await beaPage.getByRole('menuitem', { name: 'Ver reacciones' }).click();
    const dialog = beaPage.getByRole('dialog', { name: 'Reacciones' });
    await expect(dialog).toBeVisible();
    const list = dialog.getByRole('tabpanel');
    await expect(list.getByRole('button', { name: /^Luis/ })).toBeVisible();
    await expect(dialog.getByText('2 reacciones con 👍')).toBeVisible();
    await list.locator('li', { hasText: 'Luis' }).hover();
    const removeLuis = list.getByRole('button', { name: 'Quitar la reacción de Luis' });
    await expect(removeLuis).toBeVisible();
    await screenshot(beaPage, 'view-reactions');
    await removeLuis.click();

    // It leaves the list on the same click, and the number goes down with the event.
    await expect(list.getByRole('button', { name: /^Luis/ })).toHaveCount(0);
    await expect(dialog.getByRole('tab', { name: '👍 1' })).toBeVisible();
    await expect(dialog.getByText('1 reacción con 👍')).toBeVisible();
    // Luis: his chip goes down and is no longer his, without reloading.
    await expect(his).toHaveAccessibleName('👍 1');
    await expect(his).toHaveAttribute('aria-pressed', 'false');
    await expect(chip(carlaPage, 'Primero con reacciones', '👍')).toHaveAccessibleName(
      '👍 1, la tuya',
    );
  });

  await test.step('from the same view, "Remove all" of one emoji, with confirmation', async () => {
    const dialog = beaPage.getByRole('dialog', { name: 'Reacciones' });
    await dialog.getByRole('tab', { name: '🎉 1' }).click();
    await dialog.getByRole('button', { name: 'Quitar todas' }).click();
    const confirm = beaPage.getByRole('dialog', { name: 'Quitar las reacciones con 🎉' });
    await expect(confirm).toContainText('Se quitará la reacción con 🎉 de este mensaje.');
    await confirm.getByRole('button', { name: 'Quitar todas' }).click();
    await expect(confirm).toBeHidden();
    // The tab goes away and the remaining one stays.
    await expect(dialog.getByRole('tab')).toHaveCount(1);
    await expect(chip(carlaPage, 'Primero con reacciones', '🎉')).toHaveCount(0);
    await beaPage.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  await test.step("Bea removes all of the second one's from the menu, with confirmation", async () => {
    const article = beaPage.locator('article', { hasText: 'Segundo con reacciones' });
    await article.hover();
    await article.getByRole('button', { name: 'Más acciones' }).click();
    const removeAll = beaPage.getByRole('menuitem', { name: 'Quitar todas las reacciones' });
    await expect(removeAll).toBeVisible();
    await screenshot(beaPage, 'menu');
    await removeAll.click();
    const confirm = beaPage.getByRole('dialog', { name: 'Quitar todas las reacciones' });
    await expect(confirm).toContainText(
      'Se quitarán las 3 reacciones de este mensaje, de todos los emojis.',
    );
    await screenshot(beaPage, 'confirm');
    await confirm.getByRole('button', { name: 'Quitar todas' }).click();
    await expect(confirm).toBeHidden();

    for (const page of [beaPage, luisPage, carlaPage]) {
      const secondArticle = page.locator('article', { hasText: 'Segundo con reacciones' });
      await expect(secondArticle.getByRole('button', { name: /^(👍|🎉) \d/ })).toHaveCount(0);
    }
    // The first one keeps its own.
    await expect(chip(luisPage, 'Primero con reacciones', '👍')).toHaveAccessibleName('👍 1');
  });

  await test.step('Carla, without the permission, sees neither "Remove" nor "Remove all"', async () => {
    await chip(carlaPage, 'Primero con reacciones', '👍').click({ button: 'right' });
    await expect(carlaPage.getByRole('menuitem', { name: 'Ver reacciones' })).toBeVisible();
    await expect(
      carlaPage.getByRole('menuitem', { name: 'Quitar todas las reacciones' }),
    ).toHaveCount(0);
    await carlaPage.getByRole('menuitem', { name: 'Ver reacciones' }).click();
    const dialog = carlaPage.getByRole('dialog', { name: 'Reacciones' });
    const list = dialog.getByRole('tabpanel');
    await expect(list.getByRole('button', { name: /^Carla/ })).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Quitar/ })).toHaveCount(0);
    await expect(dialog.getByText(/reacci(ón|ones) con/)).toHaveCount(0);
    await carlaPage.keyboard.press('Escape');

    // And the API, the same: the button she doesn't see wouldn't help her.
    const response = await cc.fetch(`${API}${messages}/${first}/reactions`, {
      method: 'DELETE',
      headers: { ...ORIGIN, cookie: carla.cookie },
    });
    expect(response.status()).toBe(403);
  });
});
