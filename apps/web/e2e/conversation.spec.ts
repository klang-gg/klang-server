import { expect, test } from './utils/test.js';
import { openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * Phase 3 seen from inside the conversation: unread, reply, edit and attach.
 *
 * It's done with two real tabs, one per person, and **nothing** is checked by reloading: what
 * the second tab sees arrives through the gateway or doesn't arrive.
 */

/** A real 1x1 PNG: the server looks at the magic bytes, not the extension. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('unread, reply, edit and attach show in the other tab without reloading', async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();

  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');

  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const { channelId } = await openDm(anaContext, ana, [luis.id]);

  const anaSession = await browser.newContext();
  const luisSession = await browser.newContext();
  const anaPage = await anaSession.newPage();
  const luisPage = await luisSession.newPage();

  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto(`/messages/${channelId}`);

  await expect(anaPage.getByRole('heading', { level: 1, name: 'Luis' })).toBeVisible();
  await expect(luisPage.getByRole('heading', { level: 1, name: 'Ana' })).toBeVisible();

  await test.step('what arrives while you look elsewhere stays unread', async () => {
    // Luis goes to the friends list: he's no longer looking at the conversation.
    await luisPage.getByRole('link', { name: 'Amigos' }).click();
    await expect(
      luisPage.getByRole('heading', { level: 1, name: 'Amigos', exact: true }),
    ).toBeVisible();

    await anaPage.getByLabel('Escribe un mensaje').fill('¿Estás?');
    await anaPage.getByRole('button', { name: 'Enviar' }).click();

    // In the list and not in the rail, where it also shows while unread.
    const inList = luisPage
      .getByRole('navigation', { name: 'Conversaciones' })
      .getByRole('link', { name: 'Ana' });
    await expect(inList.getByLabel('Sin leer')).toBeVisible({ timeout: 10_000 });

    // And it goes off as soon as he enters, without reloading or waiting for anything.
    await inList.click();
    await expect(luisPage.getByText('¿Estás?')).toBeVisible();
    await expect(inList.getByLabel('Sin leer')).toBeHidden();

    // Whoever writes it has nothing of their own pending to read.
    await expect(anaPage.getByLabel('Sin leer')).toHaveCount(0);
  });

  await test.step('a normal message reaches the other side', async () => {
    await anaPage.getByLabel('Escribe un mensaje').fill('¿Nos vemos el jueves?');
    await anaPage.getByRole('button', { name: 'Enviar' }).click();

    await expect(luisPage.getByText('¿Nos vemos el jueves?')).toBeVisible({ timeout: 10_000 });
  });

  await test.step('replying quotes whoever is replied to', async () => {
    const original = luisPage.locator('article').filter({ hasText: '¿Nos vemos el jueves?' });
    await original.hover();
    await original.getByRole('button', { name: 'Responder' }).click();

    // The composer bar says whom you're replying to before sending anything.
    await expect(luisPage.getByText('Respondes a')).toBeVisible();

    await luisPage.getByLabel('Escribe un mensaje').fill('El jueves me va bien');
    await luisPage.getByRole('button', { name: 'Enviar' }).click();

    // And the quote travels: Ana sees what it answers without having to look for it.
    const reply = anaPage.locator('article').filter({ hasText: 'El jueves me va bien' });
    await expect(reply).toContainText('Ana', { timeout: 10_000 });
    await expect(reply).toContainText('¿Nos vemos el jueves?');
    await expect(luisPage.getByText('Respondes a')).toBeHidden();
  });

  await test.step('editing marks the message in both tabs', async () => {
    const mine = anaPage.locator('article').filter({ hasText: '¿Nos vemos el jueves?' }).first();
    await mine.hover();
    await mine.getByRole('button', { name: 'Más acciones' }).click();
    await anaPage.getByRole('menuitem', { name: 'Editar mensaje' }).click();

    const editor = anaPage.getByLabel('Editar el mensaje');
    await editor.fill('¿Nos vemos el viernes?');
    await editor.press('Enter');

    // `.first()` because Luis's reply also quotes the text, and the quote is resolved live:
    // when the original is edited, the quote changes with it.
    const onAna = anaPage.locator('article').filter({ hasText: '¿Nos vemos el viernes?' }).first();
    await expect(onAna).toContainText('(editado)');

    const onLuis = luisPage
      .locator('article')
      .filter({ hasText: '¿Nos vemos el viernes?' })
      .first();
    await expect(onLuis).toContainText('(editado)', { timeout: 10_000 });
  });

  await test.step("an attached image is shown, it isn't downloaded", async () => {
    await anaPage
      .locator('input[type="file"]')
      .setInputFiles({ name: 'foto.png', mimeType: 'image/png', buffer: PNG });

    // Until it's sent, the attachment waits in the composer and can be removed.
    await expect(anaPage.getByRole('button', { name: 'Quitar foto.png' })).toBeVisible();

    await anaPage.getByLabel('Escribe un mensaje').fill('Mira esto');
    await anaPage.getByRole('button', { name: 'Enviar' }).click();

    await expect(anaPage.getByRole('button', { name: 'Quitar foto.png' })).toBeHidden();

    const received = luisPage.locator('article').filter({ hasText: 'Mira esto' });
    await expect(received.getByRole('img', { name: 'foto.png' })).toBeVisible({ timeout: 15_000 });
  });

  await test.step('a text file opens in the viewer, as text', async () => {
    await anaPage.locator('input[type="file"]').setInputFiles({
      name: 'notas.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('el jueves no, el viernes'),
    });

    await anaPage.getByRole('button', { name: 'Enviar' }).click();

    const card = luisPage.getByRole('button', { name: 'Ver notas.txt' });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.click();
    const viewer = luisPage.getByRole('dialog', { name: 'notas.txt' });
    await expect(viewer.getByText('el jueves no, el viernes')).toBeVisible();
    await luisPage.keyboard.press('Escape');
    await expect(viewer).toBeHidden();
  });

  await test.step('deleting leaves the same mark in both tabs, also in the one of whoever deletes', async () => {
    const mine = anaPage.locator('article').filter({ hasText: 'Mira esto' });
    await mine.hover();
    await mine.getByRole('button', { name: 'Más acciones' }).click();
    await anaPage.getByRole('menuitem', { name: 'Borrar mensaje' }).click();

    // Deletion is soft: in both tabs the mark stays in place. Before, for whoever deleted it
    // disappeared completely and only after reloading did they see the mark.
    for (const page of [anaPage, luisPage]) {
      await expect(page.getByText('Mira esto')).toBeHidden({ timeout: 10_000 });
      await expect(page.getByText('Este mensaje ha sido eliminado')).toBeVisible();
    }
  });
});
