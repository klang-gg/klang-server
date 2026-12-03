import { expect, test } from './utils/test.js';
import { openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * The emoji picker: in the composer it inserts the emoji where the cursor is, and on a message
 * it reacts with it. Searching is in Spanish: the data is the app's.
 */
test('the emoji picker writes and reacts, searching in Spanish', async ({ page, playwright }) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  // The data must come from the app, never from a CDN.
  const thirdParty: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('jsdelivr') || request.url().includes('unpkg')) {
      thirdParty.push(request.url());
    }
  });

  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  const field = page.getByLabel('Escribe un mensaje');

  await test.step('in the composer, the emoji goes where the cursor is', async () => {
    await field.fill('Hola amigo');
    await field.press('End');
    for (const _letter of 'amigo') await field.press('ArrowLeft');

    await page.getByRole('button', { name: 'Emojis' }).click();
    const search = page.getByLabel('Busca un emoji');
    await expect(search).toBeFocused();
    await search.fill('fuego');
    await page.getByRole('gridcell', { name: /fuego/i }).first().click();

    await expect(field).toHaveValue('Hola 🔥amigo');
    // It closes and typing carries on where it was.
    await expect(search).toBeHidden();
    await expect(field).toBeFocused();

    await page.getByRole('button', { name: 'Enviar' }).click();
    await expect(page.locator('article', { hasText: 'Hola 🔥amigo' })).toBeVisible();
  });

  await test.step('on a message, it reacts with any emoji', async () => {
    const message = page.locator('article', { hasText: 'Hola 🔥amigo' });
    await message.hover();
    await message.getByRole('button', { name: 'Reaccionar con otro emoji' }).click();
    await page.getByLabel('Busca un emoji').fill('pulpo');
    await page.getByRole('gridcell', { name: /pulpo/i }).first().click();
    await expect(message.getByRole('button', { name: /🐙/ })).toBeVisible();
  });

  expect(thirdParty).toEqual([]);
});
