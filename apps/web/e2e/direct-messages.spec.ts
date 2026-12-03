import { expect, test, type APIRequestContext, type Browser, type Page } from './utils/test.js';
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
 * Three behaviours added in October 2026 (docs/00, friends and DMs):
 * - entering a chat and starting to type, without clicking the box first (and pasting too);
 * - adding someone from their profile, with every state of the request;
 * - "Who can send you direct messages", and not being able to write never being silent.
 */

async function fetchApi<T>(
  context: APIRequestContext,
  user: TestUser,
  method: 'POST' | 'PATCH',
  path: string,
  data: unknown = {},
): Promise<T> {
  const response = await context.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    data,
  });
  expect(response.ok(), `${method} ${path}`).toBe(true);
  return (await response.json()) as T;
}

/** Creating servers is for registered accounts (docs/00). */
async function registered(context: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(context, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await fetchApi(context, user, 'POST', '/api/v1/users/@me/claim', {
    username: `e2e${suffix}`,
    displayName: name,
    email: `e2e${suffix}@ejemplo.com`,
    password: 'una-contraseña-larga',
  });
  return { ...user, username: `e2e${suffix}` };
}

/** A server of `owner`'s with `guest` inside and a message from her in #general. */
async function sharedServer(
  ca: APIRequestContext,
  owner: TestUser,
  cb: APIRequestContext,
  guest: TestUser,
): Promise<string> {
  const server = await fetchApi<{ id: string; channels: { id: string }[] }>(
    ca,
    owner,
    'POST',
    '/api/v1/guilds',
    { name: 'En común' },
  );
  const general = server.channels[0]?.id ?? '';
  const { code } = await fetchApi<{ code: string }>(
    ca,
    owner,
    'POST',
    `/api/v1/channels/${general}/invites`,
  );
  await fetchApi(cb, guest, 'POST', `/api/v1/invites/${code}`);
  await fetchApi(ca, owner, 'POST', `/api/v1/channels/${general}/messages`, {
    content: 'Hola a todos',
  });
  return `/servers/${server.id}/${general}`;
}

async function openPage(browser: Browser, user: TestUser) {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, user);
  return page;
}

/** Nothing focused: like arriving at the message list with the mouse. */
async function blurFocus(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
}

test('entering a chat and starting to type, or paste, without clicking the box', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(ca, ana, [luis.id]);

  const page = await openPage(browser, ana);
  await page.goto(`/messages/${dm.channelId}`);
  const box = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  await expect(box).toBeVisible();

  await test.step('a key with no focus goes to the box, and it types', async () => {
    await blurFocus(page);
    await expect(box).not.toBeFocused();
    await page.keyboard.type('Hola, Luis');
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('Hola, Luis');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('log').getByText('Hola, Luis')).toBeVisible();
  });

  await test.step("shortcuts and the space bar don't take it", async () => {
    await blurFocus(page);
    await page.keyboard.press(' ');
    await page.keyboard.press('Control+b');
    await expect(box).not.toBeFocused();
    await expect(box).toHaveValue('');
  });

  await test.step("with a dialog open, what's typed stays in the dialog", async () => {
    await page.getByRole('button', { name: 'Ver el perfil de Luis' }).first().click();
    const profile = page.getByRole('dialog', { name: 'Luis' });
    await expect(profile).toBeVisible();
    await page.keyboard.type('xyz');
    await page.keyboard.press('Escape');
    await expect(profile).toHaveCount(0);
    await expect(box).toHaveValue('');
  });

  await test.step('pasting with no focus goes to the box', async () => {
    await blurFocus(page);
    // The real clipboard asks the browser for permissions: the event Ctrl+V produces is
    // dispatched, with its text.
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'pegado sin pulsar');
      document.body.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('pegado sin pulsar');
  });
});

test("adding someone from their profile: send, cancel, accept and you're friends", async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const inChannel = await sharedServer(ca, ana, cl, luis);

  const luisPage = await openPage(browser, luis);
  await luisPage.goto(inChannel);
  // Clicking her opens her card; adding her and cancelling it, in her full profile.
  await luisPage.getByRole('log').getByRole('button', { name: 'Ver el perfil de Ana' }).click();
  await luisPage
    .getByRole('dialog', { name: 'Perfil de Ana' })
    .getByRole('button', { name: 'Ver perfil completo' })
    .click();
  const anaProfile = luisPage.getByRole('dialog', { name: 'Ana', exact: true });

  await test.step('Luis adds her, and can cancel it', async () => {
    await anaProfile.getByRole('button', { name: 'Añadir amigo' }).click();
    await expect(anaProfile.getByText('Solicitud enviada')).toBeVisible();
    // As in Discord, cancelling it is in the profile's "⋯".
    await anaProfile.getByRole('button', { name: 'Más opciones' }).click();
    await luisPage.getByRole('menuitem', { name: 'Cancelar la solicitud' }).click();
    await expect(anaProfile.getByRole('button', { name: 'Añadir amigo' })).toBeVisible();
    await anaProfile.getByRole('button', { name: 'Añadir amigo' }).click();
    await expect(anaProfile.getByText('Solicitud enviada')).toBeVisible();
  });

  await test.step("Ana accepts it from Luis's profile, and it changes for him right away", async () => {
    const anaPage = await openPage(browser, ana);
    await anaPage.goto(inChannel);
    const members = anaPage.getByRole('complementary', { name: 'Miembros del servidor' });
    await members.getByText('Luis', { exact: true }).click();
    await anaPage
      .getByRole('dialog', { name: 'Perfil de Luis' })
      .getByRole('button', { name: 'Ver perfil completo' })
      .click();
    const luisProfile = anaPage.getByRole('dialog', { name: 'Luis', exact: true });
    await luisProfile.getByRole('button', { name: 'Aceptar' }).click();
    // It no longer says "You're friends": "Friends since" says it, under "Member since".
    await expect(luisProfile.getByText('Amigos desde')).toBeVisible();
    await expect(luisProfile.getByRole('button', { name: 'Aceptar' })).toHaveCount(0);

    // Without reloading: it arrives through the gateway.
    await expect(anaProfile.getByText('Amigos desde')).toBeVisible();
    await expect(anaProfile.getByText('Solicitud enviada')).toHaveCount(0);
  });
});

test('who can send you direct messages: "Friends only" is explained and offers adding', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const inChannel = await sharedServer(ca, ana, cl, luis);
  // A DM from when Ana accepted everyone: Luis wrote to her and she didn't answer.
  const dm = await openDm(cl, luis, [ana.id]);
  await fetchApi(cl, luis, 'POST', `/api/v1/channels/${dm.channelId}/messages`, {
    content: 'Te escribo sin ser tu amigo',
  });

  await test.step('Ana picks "Friends only" in Settings › Privacy', async () => {
    const anaPage = await openPage(browser, ana);
    await anaPage.goto('/settings/privacy');
    const settings = anaPage.getByRole('dialog', { name: 'Ajustes' });
    const group = settings.getByRole('group', { name: 'Quién puede enviarte mensajes directos' });
    // By default, everyone.
    await expect(group.getByRole('radio', { name: 'Todos' })).toBeChecked();
    await group.getByText('Solo amigos').click();
    await expect(group.getByRole('radio', { name: 'Solo amigos' })).toBeChecked();
    // The API saves it: on coming back it's still there.
    await anaPage.goto('/settings/privacy');
    await expect(
      anaPage
        .getByRole('group', { name: 'Quién puede enviarte mensajes directos' })
        .getByRole('radio', { name: 'Solo amigos' }),
    ).toBeChecked();
  });

  const luisPage = await openPage(browser, luis);

  await test.step("in the DM that already existed, the message doesn't go out and it says why", async () => {
    await luisPage.goto(`/messages/${dm.channelId}`);
    const box = luisPage.getByRole('textbox', { name: 'Escribe un mensaje' });
    await box.fill('¿Sigues ahí?');
    await box.press('Enter');
    const notice = luisPage.getByRole('alert').filter({ hasText: 'solo acepta mensajes directos' });
    await expect(notice).toHaveText(/Ana solo acepta mensajes directos de sus amigos/);
    // What was typed isn't lost: it goes back to the box.
    await expect(box).toHaveValue('¿Sigues ahí?');
    await expect(notice.getByRole('button', { name: 'Añadir amigo' })).toBeVisible();
  });

  await test.step('from her profile, the existing DM opens: reading it is allowed', async () => {
    await luisPage.goto(inChannel);
    await luisPage.getByRole('log').getByRole('button', { name: 'Ver el perfil de Ana' }).click();
    const profile = luisPage.getByRole('dialog', { name: 'Ana' });
    await profile.getByRole('button', { name: 'Enviar un mensaje' }).click();
    await expect(luisPage).toHaveURL(new RegExp(`/messages/${dm.channelId}$`));
  });

  await test.step('to a new person with "Friends only", the profile says so and offers adding her', async () => {
    const cm = await playwright.request.newContext();
    const marta = await registered(cm, 'Marta');
    await fetchApi(cm, marta, 'PATCH', '/api/v1/users/@me/settings', {
      directMessagesFrom: 'friends',
    });
    const inHerChannel = await sharedServer(cm, marta, cl, luis);

    await luisPage.goto(inHerChannel);
    await luisPage.getByRole('log').getByRole('button', { name: 'Ver el perfil de Marta' }).click();
    const profile = luisPage.getByRole('dialog', { name: 'Marta' });
    await profile.getByRole('button', { name: 'Enviar un mensaje' }).click();
    await expect(profile.getByRole('alert')).toHaveText(
      'Marta solo acepta mensajes directos de sus amigos. Mándale una solicitud de amistad para escribirle.',
    );
    // It stays on the profile: no click that does nothing.
    await expect(profile).toBeVisible();
    await profile.getByRole('button', { name: 'Añadir amigo' }).click();
    await expect(profile.getByText('Solicitud enviada')).toBeVisible();
  });
});

test('inviting someone to another of your servers from their right click', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await registered(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const inChannel = await sharedServer(ca, ana, cl, luis);
  // Another server of Ana's, which Luis isn't in.
  await fetchApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'La cueva' });

  const anaPage = await openPage(browser, ana);
  await anaPage.goto(inChannel);
  const members = anaPage.getByRole('complementary', { name: 'Miembros del servidor' });
  await members.getByText('Luis', { exact: true }).click({ button: 'right' });
  await anaPage.getByRole('menuitem', { name: 'Invitar al servidor' }).click();
  // Only the servers he isn't in: "In common" doesn't show.
  await expect(anaPage.getByRole('menuitem', { name: 'En común' })).toHaveCount(0);
  await anaPage.getByRole('menuitem', { name: 'La cueva' }).click();
  await expect(anaPage.getByText('Invitación a La cueva enviada a Luis.')).toBeVisible();

  // It reaches Luis by direct message, as the invite's card. They aren't friends: in his message
  // requests (Klang 0.0.28, R2).
  const luisPage = await openPage(browser, luis);
  await luisPage.goto('/messages');
  await luisPage.getByRole('link', { name: /Solicitudes de mensaje/ }).click();
  await luisPage.getByRole('main').getByRole('link', { name: /Ana/ }).click();
  await expect(luisPage.getByRole('log').getByText('La cueva')).toBeVisible();
});
