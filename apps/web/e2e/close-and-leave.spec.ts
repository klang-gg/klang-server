import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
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
 * The X of the direct messages list, as in Discord (docs/08), and leaving a group or closing a
 * DM always with confirmation (docs/02, closing a DM and group owner).
 * Everything through the interface; the other person's side, through the API, which is how it
 * reaches anyone.
 */

async function write(
  context: APIRequestContext,
  user: TestUser,
  channelId: string,
  content: string,
): Promise<void> {
  const response = await context.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { content, nonce: content },
  });
  expect(response.ok(), `write «${content}»`).toBe(true);
}

/** A conversation's row in the list, by the name it carries. */
const rowOf = (page: Page, name: string) =>
  page
    .getByRole('navigation', { name: 'Conversaciones' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name }) });

async function onTheList(page: Page, user: TestUser): Promise<void> {
  await signIn(page, user);
  await page.goto('/messages');
  await expect(page.getByRole('heading', { level: 1, name: 'Amigos', exact: true })).toBeVisible();
}

test('closing a DM with the X: it leaves the list and comes back when the other one writes', async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  const { channelId } = await openDm(anaContext, ana, [luis.id]);
  await write(luisContext, luis, channelId, 'hola, Ana');

  const page = await (await browser.newContext()).newPage();
  await onTheList(page, ana);
  const row = rowOf(page, 'Luis');
  await expect(row).toBeVisible();

  await test.step('the X shows on hover and asks for confirmation', async () => {
    const x = row.getByRole('button', { name: 'Cerrar conversación' });
    await row.hover();
    await x.click();

    const dialog = page.getByRole('dialog', { name: '¿Cerrar la conversación con Luis?' });
    await expect(dialog).toContainText('Desaparece de tu lista.');
    // Cancelling closes nothing.
    await dialog.getByRole('button', { name: 'Cancelar' }).click();
    await expect(dialog).toBeHidden();
    await expect(row).toBeVisible();

    await row.hover();
    await x.click();
    await page
      .getByRole('dialog', { name: '¿Cerrar la conversación con Luis?' })
      .getByRole('button', { name: 'Cerrar conversación' })
      .click();
    await expect(row).toBeHidden();
  });

  await test.step('after reloading it stays closed', async () => {
    await page.reload();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Amigos', exact: true }),
    ).toBeVisible();
    await expect(row).toBeHidden();
  });

  await test.step('it comes back on its own when Luis writes, unread', async () => {
    await write(luisContext, luis, channelId, '¿sigues ahí?');
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expect(row.getByLabel('Sin leer')).toBeVisible();

    await row.getByRole('link', { name: 'Luis' }).click();
    await expect(page.getByText('¿sigues ahí?')).toBeVisible();
  });

  await test.step('and from the right click, also with confirmation', async () => {
    await row.getByRole('link', { name: 'Luis' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Cerrar conversación' }).click();
    await page
      .getByRole('dialog', { name: '¿Cerrar la conversación con Luis?' })
      .getByRole('button', { name: 'Cerrar conversación' })
      .click();
    // It was open: the view goes back to Friends.
    await expect(row).toBeHidden();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Amigos', exact: true }),
    ).toBeVisible();
  });
});

test('leaving a group with the X and with the right click, always with confirmation', async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const martaContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  const marta = await createUser(martaContext, 'Marta');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  await makeFriends({ context: anaContext, user: ana }, { context: martaContext, user: marta });
  const group = await anaContext.post(`${API}/api/v1/users/@me/channels`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { recipientIds: [luis.id, marta.id], name: 'Los del sábado' },
  });
  expect(group.ok()).toBe(true);

  const luisPage = await (await browser.newContext()).newPage();
  const anaPage = await (await browser.newContext()).newPage();
  await onTheList(luisPage, luis);
  await onTheList(anaPage, ana);

  await test.step('Luis leaves with the X', async () => {
    const row = rowOf(luisPage, 'Los del sábado');
    await row.hover();
    await row.getByRole('button', { name: 'Salir del grupo' }).click();

    const dialog = luisPage.getByRole('dialog', { name: '¿Salir de Los del sábado?' });
    await expect(dialog).toContainText('Dejarás de ver sus mensajes.');
    // He isn't the owner: nothing passes to anyone.
    await expect(dialog).not.toContainText('El grupo pasará a');
    await dialog.getByRole('button', { name: 'Salir del grupo' }).click();
    await expect(row).toBeHidden();
    // And Ana is left with two.
    await expect(rowOf(anaPage, 'Los del sábado')).toContainText('2 personas', {
      timeout: 10_000,
    });
  });

  await test.step('Ana, the owner, leaves with the right click: the group passes to Marta', async () => {
    const row = rowOf(anaPage, 'Los del sábado');
    await row.getByRole('link', { name: 'Los del sábado' }).click({ button: 'right' });
    await anaPage.getByRole('menuitem', { name: 'Salir del grupo' }).click();

    const dialog = anaPage.getByRole('dialog', { name: '¿Salir de Los del sábado?' });
    await expect(dialog).toContainText('El grupo pasará a Marta');
    await dialog.getByRole('button', { name: 'Salir del grupo' }).click();
    await expect(row).toBeHidden();
  });
});
