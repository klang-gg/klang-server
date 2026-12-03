import { expect, test, type Page } from './utils/test.js';
import { createUser, makeFriends, signIn } from './utils/users.js';

/**
 * DM groups, the last thing Phase 3 was missing (docs/07-roadmap.md): create, add, remove,
 * rename and icon.
 *
 * Everything is done through the interface and checked in another person's tab, without
 * reloading: if something doesn't arrive through the gateway, it shows here.
 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('create a group, rename it, add, remove and leave', async ({ browser, playwright }) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const martaContext = await playwright.request.newContext();

  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  const marta = await createUser(martaContext, 'Marta');

  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  await makeFriends({ context: anaContext, user: ana }, { context: martaContext, user: marta });

  const anaSession = await browser.newContext();
  const luisSession = await browser.newContext();
  const anaPage = await anaSession.newPage();
  const luisPage = await luisSession.newPage();

  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto('/messages');
  await luisPage.goto('/messages');

  await expect(
    anaPage.getByRole('heading', { level: 1, name: 'Amigos', exact: true }),
  ).toBeVisible();
  await expect(
    luisPage.getByRole('heading', { level: 1, name: 'Amigos', exact: true }),
  ).toBeVisible();

  await test.step('Ana creates the group', async () => {
    await anaPage.getByRole('tab', { name: 'Nuevo grupo' }).click();

    const form = anaPage.getByRole('form', { name: 'Nuevo grupo' });
    await form.getByRole('checkbox', { name: 'Luis' }).check();
    // The label changes depending on how many people are ticked: with only one the name stops
    // being optional, because otherwise it would be a direct message.
    await form.getByLabel(/Nombre del grupo/).fill('Los del jueves');
    await form.getByRole('button', { name: 'Crear grupo' }).click();

    // It takes Ana inside; for Luis it shows up in the list without touching anything.
    await expect(anaPage.getByRole('heading', { level: 1, name: 'Los del jueves' })).toBeVisible();
    await expect(luisPage.getByRole('link', { name: 'Los del jueves' })).toBeVisible({
      timeout: 10_000,
    });
  });

  await luisPage.getByRole('link', { name: 'Los del jueves' }).click();
  await expect(luisPage.getByRole('heading', { level: 1, name: 'Los del jueves' })).toBeVisible();

  const peopleOf = (page: Page) =>
    page.getByRole('complementary', { name: 'Personas en la conversación' }).getByRole('listitem');

  await test.step("the people list doesn't repeat whoever is looking at it", async () => {
    // Two inside, each one only once: the payload sends "the others", never oneself, and if
    // that broke three would show up here.
    await expect(peopleOf(anaPage)).toHaveCount(2);
    await expect(peopleOf(luisPage)).toHaveCount(2);
  });

  await test.step('Ana adds Marta and she shows up in both tabs', async () => {
    await anaPage.getByRole('button', { name: 'Añadir a alguien' }).click();
    await anaPage.getByRole('menuitem', { name: 'Marta' }).click();

    await expect(peopleOf(anaPage)).toHaveCount(3, { timeout: 10_000 });
    await expect(peopleOf(luisPage)).toHaveCount(3, { timeout: 10_000 });
  });

  await test.step('Luis renames it and Ana sees it', async () => {
    await luisPage.getByRole('button', { name: 'Opciones del grupo' }).click();
    await luisPage.getByRole('menuitem', { name: 'Cambiar el nombre' }).click();

    const field = luisPage.getByLabel('Nombre del grupo');
    await field.fill('Los del viernes');
    await field.press('Enter');

    await expect(anaPage.getByRole('heading', { level: 1, name: 'Los del viernes' })).toBeVisible({
      timeout: 10_000,
    });
  });

  await test.step('the icon arrives too', async () => {
    // The real way: the menu opens the system's file picker.
    const chooser = anaPage.waitForEvent('filechooser');
    await anaPage.getByRole('button', { name: 'Opciones del grupo' }).click();
    await anaPage.getByRole('menuitem', { name: 'Cambiar el icono' }).click();
    await (await chooser).setFiles({ name: 'icono.png', mimeType: 'image/png', buffer: PNG });

    // By element and not by role: the avatar is decorative —it has `alt=""` because the name
    // is right next to it— and on purpose it isn't in the accessibility tree.
    await expect(
      luisPage.getByRole('link', { name: 'Los del viernes' }).locator('img'),
    ).toHaveAttribute('src', /klang-attachments\/iconos\//, { timeout: 15_000 });
  });

  await test.step('only whoever created the group can kick someone out', async () => {
    // Luis isn't the owner: he doesn't see the button.
    await expect(luisPage.getByRole('button', { name: /^Quitar a/ })).toHaveCount(0);

    // Like a person: hovering over their row and the button appears.
    const remove = anaPage.getByRole('button', { name: 'Quitar a Marta del grupo' });
    await remove.locator('..').hover();
    await remove.click();
    await expect(peopleOf(anaPage)).toHaveCount(2, { timeout: 10_000 });
    await expect(peopleOf(luisPage)).toHaveCount(2, { timeout: 10_000 });
  });

  await test.step('Luis leaves, with confirmation, and the group disappears for him', async () => {
    await luisPage.getByRole('button', { name: 'Opciones del grupo' }).click();
    await luisPage.getByRole('menuitem', { name: 'Salir del grupo' }).click();
    await luisPage
      .getByRole('dialog', { name: '¿Salir de Los del viernes?' })
      .getByRole('button', { name: 'Salir del grupo' })
      .click();

    await expect(
      luisPage.getByRole('heading', { level: 1, name: 'Amigos', exact: true }),
    ).toBeVisible();
    await expect(luisPage.getByRole('link', { name: 'Los del viernes' })).toBeHidden();

    await expect(peopleOf(anaPage)).toHaveCount(1, { timeout: 10_000 });
  });
});
