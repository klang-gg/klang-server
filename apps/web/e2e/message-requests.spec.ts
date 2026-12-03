import { expect, test, type APIRequestContext, type Browser } from './utils/test.js';
import { API, GATEWAY, ORIGIN, createUser, openDm, signIn, type TestUser } from './utils/users.js';

/**
 * Friend and DM privacy (Klang 0.0.28; docs/07, acceptance 5 and 6):
 * - the first DM of someone who isn't your friend goes to Message requests: not in the list, not
 *   on the rail, not in the tab's number; from there, accept, ignore or block;
 * - "Who can send you friend requests: Nobody", and whoever tries is told why.
 */

async function call(
  context: APIRequestContext,
  user: TestUser,
  method: 'POST' | 'PATCH' | 'PUT',
  path: string,
  data: unknown = {},
): Promise<void> {
  const response = await context.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    data,
  });
  expect(response.ok(), `${method} ${path}`).toBe(true);
}

async function openPage(browser: Browser, user: TestUser) {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, user);
  return page;
}

test('message requests: out of the list, accept, ignore and block', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const cm = await playwright.request.newContext();
  const cp = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const marta = await createUser(cm, 'Marta');
  const pepe = await createUser(cp, 'Pepe');

  const page = await openPage(browser, ana);
  await page.goto('/messages');
  const list = page.getByRole('navigation', { name: 'Conversaciones' });
  const requestsRow = list.getByRole('link', { name: /Solicitudes de mensaje/ });
  await expect(page.getByRole('heading', { name: 'Amigos' })).toBeVisible();

  const fromLuis = await openDm(cl, luis, [ana.id]);
  await call(cl, luis, 'POST', `/api/v1/channels/${fromLuis.channelId}/messages`, {
    content: 'Hola, Ana, soy Luis',
  });

  await test.step('it waits in Requests, with its number, and calls for nothing else', async () => {
    await expect(requestsRow).toBeVisible();
    await expect(requestsRow).toContainText('1');
    // Not among the direct messages, not on the rail, not in the tab's number.
    await expect(list.getByRole('link', { name: 'Luis' })).toHaveCount(0);
    await expect(
      page.getByRole('navigation', { name: 'Servidores' }).getByText('Luis'),
    ).toHaveCount(0);
    await expect(page).toHaveTitle('Klang');
  });

  await test.step('the Requests screen lists it; opening it shows who and the answers', async () => {
    await requestsRow.click();
    await expect(page).toHaveURL(/\/messages\/requests$/);
    const screen = page.getByRole('main');
    await expect(page.getByRole('heading', { name: 'Solicitudes de mensaje' })).toBeVisible();
    await screen.getByRole('link', { name: /Luis/ }).click();
    await expect(page).toHaveURL(new RegExp(`/messages/${fromLuis.channelId}$`));
    const bar = page.getByRole('region', { name: 'Solicitud de mensaje' });
    await expect(bar).toContainText('Luis no es tu amigo');
    await expect(page.getByRole('log').getByText('Hola, Ana, soy Luis')).toBeVisible();

    await bar.getByRole('button', { name: 'Aceptar' }).click();
    await expect(bar).toHaveCount(0);
    // Now it's one of her conversations, and Requests is empty (its row goes).
    await expect(list.getByRole('link', { name: 'Luis' })).toBeVisible();
    await expect(requestsRow).toHaveCount(0);
  });

  await test.step('ignoring one takes it out without telling anyone; blocking, too', async () => {
    const fromMarta = await openDm(cm, marta, [ana.id]);
    await call(cm, marta, 'POST', `/api/v1/channels/${fromMarta.channelId}/messages`, {
      content: 'Compra mi curso',
    });
    const fromPepe = await openDm(cp, pepe, [ana.id]);
    await call(cp, pepe, 'POST', `/api/v1/channels/${fromPepe.channelId}/messages`, {
      content: 'Hola',
    });
    await expect(requestsRow).toContainText('2');
    await requestsRow.click();
    const screen = page.getByRole('main');
    await screen.getByRole('button', { name: 'Ignorar la solicitud de Marta' }).click();
    await expect(screen.getByRole('link', { name: /Marta/ })).toHaveCount(0);
    await screen.getByRole('button', { name: 'Bloquear a Pepe' }).click();
    await expect(screen.getByText('No tienes solicitudes de mensaje')).toBeVisible();
    // While on its screen the row stays (it's where you are), without a number.
    await expect(requestsRow).not.toContainText(/\d/);

    // Marta writes again: back to Requests, still without calling.
    await call(cm, marta, 'POST', `/api/v1/channels/${fromMarta.channelId}/messages`, {
      content: '¿Lo has visto?',
    });
    await expect(requestsRow).toContainText('1');
    await expect(list.getByRole('link', { name: 'Marta' })).toHaveCount(0);
    await expect(page).toHaveTitle('Klang');
  });
});

test('opened before READY, Requests shows no empty state on its way to the list', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const fromLuis = await openDm(cl, luis, [ana.id]);
  await call(cl, luis, 'POST', `/api/v1/channels/${fromLuis.channelId}/messages`, {
    content: 'Hola, Ana',
  });

  const page = await openPage(browser, ana);
  // The gateway's messages arrive late, so the screen is painted well before READY.
  const gateway = new URL(GATEWAY);
  await page.routeWebSocket(
    (url) => url.host === gateway.host,
    (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        setTimeout(() => {
          ws.send(message);
        }, 1000);
      });
    },
  );
  // Anything that ever says "no requests", even for a frame.
  await page.addInitScript(() => {
    const flags = window as unknown as { sawEmpty?: boolean };
    new MutationObserver(() => {
      if (document.documentElement.textContent.includes('No tienes solicitudes de mensaje')) {
        flags.sawEmpty = true;
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });

  await page.goto('/messages/requests');
  await expect(
    page.getByRole('heading', { name: 'Solicitudes de mensaje', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: /Luis/ })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { sawEmpty?: boolean }).sawEmpty)).toBe(
    undefined,
  );
});

test('who can send you friend requests: with "Nobody", whoever tries is told why', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');

  await test.step('Ana picks "Nobody" in Settings › Privacy', async () => {
    const anaPage = await openPage(browser, ana);
    await anaPage.goto('/settings/privacy');
    const group = anaPage
      .getByRole('dialog', { name: 'Ajustes' })
      .getByRole('group', { name: 'Quién puede enviarte solicitudes de amistad' });
    await expect(group.getByRole('radio', { name: 'Todos' })).toBeChecked();
    await group.getByText('Nadie').click();
    await expect(group.getByRole('radio', { name: 'Nadie' })).toBeChecked();
    // Saved: on coming back it's still there.
    await anaPage.goto('/settings/privacy');
    await expect(
      anaPage
        .getByRole('group', { name: 'Quién puede enviarte solicitudes de amistad' })
        .getByRole('radio', { name: 'Nadie' }),
    ).toBeChecked();
  });

  await test.step('Luis tries to add her and the refusal says why', async () => {
    const luisPage = await openPage(browser, luis);
    await luisPage.goto('/messages');
    await luisPage.getByRole('tab', { name: 'Añadir amigo' }).click();
    await luisPage.getByLabel('Nombre de usuario').fill(ana.username);
    await luisPage.getByRole('button', { name: 'Enviar solicitud' }).click();
    await expect(luisPage.getByRole('alert')).toHaveText(
      'Esta persona no acepta solicitudes de amistad.',
    );
  });
});
