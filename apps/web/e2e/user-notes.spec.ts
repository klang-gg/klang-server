import { expect, test, type Browser, type Page } from './utils/test.js';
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
 * User notes (docs/02, `user_notes`; October 2026): a note about
 * someone that only you see. It's saved when leaving the field, it's still there when the
 * profile is opened again, your other tabs see it change without reloading
 * (`USER_NOTE_UPDATE`) and the person the note is about sees nothing.
 */

async function tab(browser: Browser, user: TestUser): Promise<Page> {
  const context = await browser.newContext({ locale: 'es-ES' });
  const page = await context.newPage();
  await signIn(page, user);
  return page;
}

test('write a note, reopen the profile and see it in another tab; the other person sees nothing', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  // Two tabs of Ana's (another device, as far as the gateway is concerned) and Luis's.
  const first = await tab(browser, ana);
  const second = await tab(browser, ana);
  const luisPage = await tab(browser, luis);
  for (const page of [first, second, luisPage]) await page.goto(`/messages/${channelId}`);

  const luisPanel = second.getByRole('complementary', { name: 'Perfil de Luis' });
  const noteInSecond = luisPanel.getByRole('textbox', { name: 'Nota' });

  await test.step('without a note, the field invites to write one', async () => {
    await expect(noteInSecond).toHaveValue('');
    await expect(noteInSecond).toHaveAttribute('placeholder', 'Haz clic para añadir una nota');
  });

  const profile = first.getByRole('dialog', { name: 'Luis' });
  await test.step('it is written in the profile and saved when leaving the field', async () => {
    await first
      .getByRole('complementary', { name: 'Perfil de Luis' })
      .getByRole('button', { name: 'Ver perfil completo' })
      .click();
    const note = profile.getByRole('textbox', { name: 'Nota' });
    await expect(note).toBeVisible();
    await note.click();
    await note.fill('  El de la bici roja\nMe debe 10 €  ');
    const saved = first.waitForResponse(
      (r) =>
        r.url().includes(`/api/v1/users/@me/notes/${luis.id}`) && r.request().method() === 'PUT',
    );
    // Leaving the field: focus to something else in the dialog.
    await profile.getByText('Miembro desde').click();
    expect((await saved).status()).toBe(200);
    // Trimmed.
    await expect(note).toHaveValue('El de la bici roja\nMe debe 10 €');
  });

  await test.step("close and reopen the profile: it's still there", async () => {
    await first.keyboard.press('Escape');
    await expect(profile).toHaveCount(0);
    await first.reload();
    await first
      .getByRole('complementary', { name: 'Perfil de Luis' })
      .getByRole('button', { name: 'Ver perfil completo' })
      .click();
    await expect(profile.getByRole('textbox', { name: 'Nota' })).toHaveValue(
      'El de la bici roja\nMe debe 10 €',
    );
  });

  await test.step("Ana's other tab sees it change without reloading", async () => {
    await expect(noteInSecond).toHaveValue('El de la bici roja\nMe debe 10 €');
  });

  await test.step('Ctrl+Enter also saves it, and the other tab sees it', async () => {
    const note = profile.getByRole('textbox', { name: 'Nota' });
    await note.click();
    await note.fill('Compañero de pádel');
    await note.press('Control+Enter');
    await expect(note).not.toBeFocused();
    await expect(noteInSecond).toHaveValue('Compañero de pádel');
  });

  await test.step("Luis sees nothing: neither in his view of Ana's profile nor through the API", async () => {
    const anaPanel = luisPage.getByRole('complementary', { name: 'Perfil de Ana' });
    await expect(anaPanel.getByRole('textbox', { name: 'Nota' })).toHaveValue('');
    await expect(luisPage.getByText('Compañero de pádel')).toHaveCount(0);
    // His note about himself and about Ana: empty. Ana's has no route that reads it.
    for (const about of [ana.id, luis.id]) {
      const response = await cl.get(`${API}/api/v1/users/@me/notes/${about}`, {
        headers: { ...ORIGIN, cookie: luis.cookie },
      });
      expect(await response.json()).toEqual({ note: null });
    }
  });

  await test.step('emptying it deletes it, also in the other tab', async () => {
    const note = profile.getByRole('textbox', { name: 'Nota' });
    await note.click();
    await note.fill('');
    await note.press('Control+Enter');
    await expect(noteInSecond).toHaveValue('');
    const response = await ca.get(`${API}/api/v1/users/@me/notes/${luis.id}`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
    });
    expect(await response.json()).toEqual({ note: null });
  });
});

test('closing the profile with the note half-written saves it anyway, and your own profile has a note too', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const { channelId } = await openDm(ca, ana, [luis.id]);
  const page = await tab(browser, ana);
  await page.goto(`/messages/${channelId}`);

  await page
    .getByRole('complementary', { name: 'Perfil de Luis' })
    .getByRole('button', { name: 'Ver perfil completo' })
    .click();
  const profile = page.getByRole('dialog', { name: 'Luis' });
  const note = profile.getByRole('textbox', { name: 'Nota' });
  await note.click();
  await note.fill('Del grupo de escalada');
  // Escape closes the dialog with the field still focused.
  await page.keyboard.press('Escape');
  await expect(profile).toHaveCount(0);
  await expect
    .poll(async () => {
      const response = await ca.get(`${API}/api/v1/users/@me/notes/${luis.id}`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
      });
      return ((await response.json()) as { note: string | null }).note;
    })
    .toBe('Del grupo de escalada');
  await expect(
    page
      .getByRole('complementary', { name: 'Perfil de Luis' })
      .getByRole('textbox', { name: 'Nota' }),
  ).toHaveValue('Del grupo de escalada');

  // Your own profile also has a note, as in Discord: from a message of yours.
  await ca.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: 'hola' },
  });
  // From the card, to the full profile, which is where the note is.
  await page.getByRole('log').getByRole('button', { name: 'Ver el perfil de Ana' }).click();
  await page
    .getByRole('dialog', { name: 'Perfil de Ana' })
    .getByRole('button', { name: 'Ver perfil completo' })
    .click();
  const myNote = page
    .getByRole('dialog', { name: 'Ana', exact: true })
    .getByRole('textbox', { name: 'Nota' });
  await myNote.click();
  await myNote.fill('Yo');
  await myNote.press('Control+Enter');
  await expect
    .poll(async () => {
      const response = await ca.get(`${API}/api/v1/users/@me/notes/${ana.id}`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
      });
      return ((await response.json()) as { note: string | null }).note;
    })
    .toBe('Yo');
});
