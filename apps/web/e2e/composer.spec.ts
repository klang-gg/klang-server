import { expect, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The composer (Klang 0.0.28.1): what comes back to the field when a message doesn't go out.
 */

interface ApiResponse {
  readonly id: string;
  readonly code?: string;
  readonly channels?: readonly { id: string; type: string; name: string }[];
}

async function fetchApi(
  ctx: APIRequestContext,
  user: TestUser,
  method: 'GET' | 'POST',
  path: string,
  data?: object,
): Promise<ApiResponse> {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path}`).toBe(true);
  return (await response.json().catch(() => ({}))) as ApiResponse;
}

/** A registered account: an anonymous one can't create a server. */
async function register(ctx: APIRequestContext, user: TestUser): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(response.ok()).toBe(true);
}

test('a message that fails comes back with its mentions as they were typed', async ({
  page,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana);
  const luis = await createUser(cl, 'Luis');
  const server = await fetchApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Para fallar' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const bugs = await fetchApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: '🐛bug-reports',
  });
  const { code } = await fetchApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await fetchApi(cl, luis, 'POST', `/api/v1/invites/${String(code)}`);

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  await expect(
    page
      .getByRole('complementary', { name: 'Miembros del servidor' })
      .getByRole('button', { name: /Luis/ }),
  ).toBeVisible();
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });

  await test.step('a channel and a person, picked from the suggestions', async () => {
    await field.pressSequentially('mira #bug');
    await expect(page.getByRole('option', { name: /bug-reports/ })).toBeVisible();
    await field.press('Enter');
    await field.pressSequentially('y @Lu');
    await expect(page.getByRole('option', { name: /Luis/ })).toBeVisible();
    await field.press('Enter');
    await expect(field).toHaveValue('mira #🐛bug-reports y @Luis ');
  });

  await test.step('the API says no: the text comes back as typed, not with IDs', async () => {
    const messages = `${API}/api/v1/channels/${general}/messages`;
    await page.route(messages, (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ code: 1000, message: 'Internal server error.' }),
          })
        : route.fallback(),
    );
    await field.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: 'Algo ha fallado' })).toBeVisible();
    await expect(field).toHaveValue('mira #🐛bug-reports y @Luis');
    await page.unroute(messages);
  });

  await test.step('sent again, the mentions still go with their IDs', async () => {
    await field.press('Enter');
    await expect(field).toHaveValue('');
    await expect(
      page.getByRole('log').getByRole('button', { name: '🐛bug-reports' }).first(),
    ).toBeVisible();
    const history = (await (
      await ca.get(`${API}/api/v1/channels/${general}/messages?limit=5`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
      })
    ).json()) as { content: string }[];
    expect(history[0]?.content).toBe(`mira <#${bugs.id}> y <@${luis.id}>`);
  });
});

test('near the limit a counter; over it, it says why and doesn’t send', async ({
  page,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana);
  const server = await fetchApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Para contar' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const messages = `${API}/api/v1/channels/${general}/messages`;
  await fetchApi(ca, ana, 'POST', `/api/v1/channels/${general}/messages`, { content: 'Corto' });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  const note = page.locator('form [data-message-length]');
  const send = page.getByRole('button', { name: 'Enviar' });

  await test.step('far from the limit, nothing; from 3200, the count', async () => {
    await field.fill('a'.repeat(3199));
    await expect(note).toHaveCount(0);
    await field.fill('a'.repeat(3300));
    await expect(note).toHaveText('3300/40003300 de 4000 caracteres');
    await expect(send).toBeEnabled();
  });

  await test.step('the user’s 4618: how many too many, and sending is off', async () => {
    await field.fill('a'.repeat(4618));
    await expect(note).toContainText(
      'Sobran 618 caracteres: un mensaje admite hasta 4000. Acórtalo para enviarlo.',
    );
    await expect(note).toContainText('4618/4000');
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(send).toBeDisabled();
    await field.press('Enter');
    await expect(field).toHaveValue('a'.repeat(4618));
    await expect(page.getByRole('log').getByText('a'.repeat(50))).toHaveCount(0);
  });

  await test.step('shortened to the limit, it goes', async () => {
    await field.fill('a'.repeat(4000));
    await expect(note).not.toContainText('Sobra');
    await field.press('Enter');
    await expect(field).toHaveValue('');
    await expect(page.getByRole('log').getByText('a'.repeat(4000))).toBeVisible();
  });

  await test.step('if the API still says it’s too long, it says so, not “not valid”', async () => {
    await page.route(messages, (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({
              code: 2000,
              message: 'Invalid body.',
              details: [
                { path: 'content', message: 'Too big: expected string to have <=4000 characters' },
              ],
            }),
          })
        : route.fallback(),
    );
    await field.fill('hola');
    await field.press('Enter');
    await expect(page.getByRole('alert')).toHaveText(
      'Un mensaje admite hasta 4000 caracteres. Acórtalo e inténtalo otra vez.',
    );
    await expect(field).toHaveValue('hola');
    await page.unroute(messages);
  });

  await test.step('editing a message counts the same and doesn’t save over the limit', async () => {
    const message = page.locator('article').filter({ hasText: 'Corto' });
    await message.hover();
    await message.getByRole('button', { name: 'Más acciones' }).click();
    await page.getByRole('menuitem', { name: 'Editar mensaje' }).click();
    const editor = page.getByLabel('Editar el mensaje');
    await editor.fill('b'.repeat(4001));
    await expect(page.locator('article [data-message-length]')).toContainText(
      'Sobra 1 carácter: un mensaje admite hasta 4000. Acórtalo para enviarlo.',
    );
    await editor.press('Enter');
    await expect(editor).toBeVisible();
    await editor.press('Backspace');
    await editor.press('Enter');
    await expect(editor).toBeHidden();
    await expect(page.getByRole('log').getByText('b'.repeat(4000))).toBeVisible();
  });
});

test('on a phone the field takes the whole width and the buttons go below it', async ({
  page,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana);
  const server = await fetchApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Estrecho' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';

  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  const form = page.locator('form').filter({ has: field });
  const gifs = page.getByRole('button', { name: 'GIFs', exact: true });

  const box = async (locator: typeof field) => {
    const found = await locator.boundingBox();
    if (found === null) throw new Error('not on screen');
    return found;
  };
  await field.fill('Una línea larga que en una sola fila se partía palabra a palabra.');
  const send = page.getByRole('button', { name: 'Enviar' });
  await expect(send).toBeVisible();
  const [fieldBox, formBox, gifBox, sendBox] = await Promise.all([
    box(field),
    box(form),
    box(gifs),
    box(send),
  ]);
  // The field nearly as wide as the composer; GIF and send on the line below it.
  expect(fieldBox.width).toBeGreaterThan(formBox.width - 32);
  expect(gifBox.y).toBeGreaterThanOrEqual(fieldBox.y + fieldBox.height);
  expect(sendBox.y).toBeGreaterThanOrEqual(fieldBox.y + fieldBox.height);
  expect(sendBox.x + sendBox.width).toBeGreaterThan(formBox.x + formBox.width - 16);

  // On a desktop window, one row as always.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect
    .poll(async () => {
      const [f, g] = await Promise.all([box(field), box(gifs)]);
      return g.x > f.x + f.width - 1;
    })
    .toBe(true);
});
