import { clearMessageLimits } from './utils/staff.js';
import { expect, test, type APIRequestContext, type Locator, type Page } from './utils/test.js';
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
 * Polls (October 2026; docs/08, polls), through the interface:
 * creating one from the composer, voting from another account and seeing it live on the
 * creator's (without reloading: it can only arrive through the gateway), changing and
 * removing the vote, seeing who voted and closing it early.
 */

/** Creating servers requires a registered account (docs/00). */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<TestUser> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  if (!response.ok()) {
    throw new Error(`Could not register (HTTP ${String(response.status())}).`);
  }
  return { ...user, username: `e2e${suffix}` };
}

/** A poll's card, by its question. */
function card(page: Page, question: string): Locator {
  return page.getByRole('region', { name: question, exact: true });
}

async function createPoll(
  page: Page,
  data: { question: string; answers: string[]; duration: string; multiple?: boolean },
): Promise<void> {
  // The composer's +: upload a file or create a poll, as in Discord.
  await page.getByRole('button', { name: /^Adjuntar un fichero/ }).click();
  await page.getByRole('menuitem', { name: 'Crear una encuesta' }).click();
  const dialog = page.getByRole('dialog', { name: 'Crear una encuesta' });
  await expect(dialog).toBeVisible();
  // "Post" isn't possible until there's a question and two answers.
  await expect(dialog.getByRole('button', { name: 'Publicar' })).toBeDisabled();
  await dialog.getByLabel('Pregunta').fill(data.question);
  for (const [index, text] of data.answers.entries()) {
    const field = dialog.getByLabel(`Respuesta ${String(index + 1)}`, { exact: true });
    if ((await field.count()) === 0) {
      await dialog.getByRole('button', { name: 'Añadir otra respuesta' }).click();
    }
    await field.fill(text);
  }
  await dialog.getByRole('radio', { name: data.duration }).click();
  if (data.multiple)
    await dialog.getByRole('switch', { name: 'Permitir varias respuestas' }).click();
  await dialog.getByRole('button', { name: 'Publicar' }).click();
  await expect(dialog).toBeHidden();
}

test('create, vote from another account and see it live, see the votes and close it', async ({
  page,
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await register(ca, await createUser(ca, 'Ana'), 'Ana');
  const luis = await createUser(cl, 'Luis');
  const headers = { ...ORIGIN, cookie: ana.cookie };

  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers, data: { name: 'Cena' } })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((channel) => channel.type === 'text')?.id ?? '';
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${general}/invites`, { headers, data: {} })
  ).json()) as { code: string };
  await cl.post(`${API}/api/v1/invites/${code}`, { headers: { ...ORIGIN, cookie: luis.cookie } });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  const question = '¿Qué cenamos el viernes?';

  await test.step('Ana creates it from the composer and it shows right away', async () => {
    await createPoll(page, {
      question,
      answers: ['Pizza', 'Tacos', 'Sushi'],
      duration: '1 hora',
    });
    const hers = card(page, question);
    await expect(hers).toBeVisible();
    await expect(hers.getByText('Elige una respuesta')).toBeVisible();
    await expect(hers.getByText('0 votos')).toBeVisible();
    await expect(hers.getByText(/Quedan? (59 minutos|1 hora)/)).toBeVisible();
    // Without voting, Ana looks at the results: that way she sees the bars move.
    await hers.getByRole('button', { name: 'Ver los resultados' }).click();
    await expect(hers.getByText(/Pizza: 0 votos, 0\s?%\./)).toBeAttached();
  });

  const luisPage = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${general}`);
  const luisCard = card(luisPage, question);
  const anaCard = card(page, question);

  await test.step('Luis votes and Ana sees it without reloading', async () => {
    await expect(luisCard).toBeVisible();
    const vote = luisCard.getByRole('button', { name: 'Votar' });
    await expect(vote).toBeDisabled();
    await luisCard.getByText('Pizza').click();
    await expect(luisCard.getByRole('radio', { name: 'Pizza' })).toBeChecked();
    await vote.click();

    await expect(luisCard.getByText('1 voto', { exact: true })).toBeVisible();
    await expect(luisCard.getByText(/Pizza: 1 voto, 100\s?%\. Es tu voto\./)).toBeAttached();
    // On Ana's tab, which hasn't done anything: through the gateway.
    await expect(anaCard.getByText('1 voto', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(anaCard.getByText(/Pizza: 1 voto, 100\s?%\./)).toBeAttached();
  });

  await test.step('Luis changes his vote and the count moves on both', async () => {
    await luisCard.getByRole('button', { name: 'Cambiar el voto' }).click();
    // It starts from what he had.
    await expect(luisCard.getByRole('radio', { name: 'Pizza' })).toBeChecked();
    await luisCard.getByText('Tacos').click();
    await luisCard.getByRole('button', { name: 'Votar' }).click();
    await expect(luisCard.getByText(/Tacos: 1 voto, 100\s?%\. Es tu voto\./)).toBeAttached();
    await expect(anaCard.getByText(/Tacos: 1 voto, 100\s?%\./)).toBeAttached({ timeout: 10_000 });
    await expect(anaCard.getByText(/Pizza: 0 votos, 0\s?%\./)).toBeAttached();
  });

  await test.step('Ana sees who voted', async () => {
    await anaCard.getByRole('button', { name: 'Ver los votos' }).click();
    const votes = page.getByRole('dialog', { name: 'Votos' });
    await expect(votes.getByRole('tab', { name: /Tacos/, selected: true })).toBeVisible();
    await expect(votes.getByText('Luis', { exact: true })).toBeVisible();
    // Each voter is a person: click, their profile (on top of the votes).
    await votes.getByRole('button', { name: /Luis/ }).click();
    const profile = page.getByRole('dialog', { name: 'Luis' });
    await expect(profile).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(profile).toBeHidden();
    await expect(votes).toBeVisible();
    await votes.getByRole('tab', { name: /Pizza/ }).click();
    await expect(votes.getByText('Nadie ha votado esta respuesta todavía.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(votes).toBeHidden();
  });

  await test.step('Ana closes it early: Tacos wins and there is no more voting', async () => {
    await anaCard.getByRole('button', { name: 'Cerrar ahora' }).click();
    await page
      .getByRole('dialog', { name: 'Cerrar encuesta' })
      .getByRole('button', { name: 'Cerrar encuesta' })
      .click();
    await expect(anaCard.getByText('Cerrada', { exact: true })).toBeVisible();
    await expect(anaCard.getByText(/Tacos: 1 voto, 100\s?%\. Es la ganadora\./)).toBeAttached();
    // Luis sees it close live, with no buttons to vote.
    await expect(luisCard.getByText('Cerrada', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(
      luisCard.getByText(/Tacos: 1 voto, 100\s?%\. Es tu voto\. Es la ganadora\./),
    ).toBeAttached();
    await expect(luisCard.getByRole('button', { name: 'Cambiar el voto' })).toHaveCount(0);
    await expect(luisCard.getByRole('button', { name: 'Quitar el voto' })).toHaveCount(0);
    // And its notice in the channel, on both (Luis's, live): who won, with its votes.
    const notice = /ha terminado\. Ganadora: Tacos \(1 voto, 100\s?%\)\./;
    await expect(page.getByText(notice)).toBeVisible();
    await expect(luisPage.getByText(notice)).toBeVisible({ timeout: 10_000 });
  });

  await test.step("a poll isn't edited: the menu doesn't offer it", async () => {
    await anaCard.getByRole('heading', { name: question }).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Borrar mensaje' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Editar mensaje' })).toHaveCount(0);
    await page.keyboard.press('Escape');
  });
});

test('with multiple answers, with the keyboard, and removing the vote in a DM', async ({
  page,
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(ca, ana, [luis.id]);
  const question = '¿Qué días puedes?';

  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);
  await createPoll(page, {
    question,
    answers: ['Lunes', 'Martes', 'Miércoles'],
    duration: '3 días',
    multiple: true,
  });
  await expect(card(page, question).getByText('Elige una o varias respuestas')).toBeVisible();

  const luisPage = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/messages/${dm.channelId}`);
  const luisCard = card(luisPage, question);
  await expect(luisCard).toBeVisible();

  await test.step('checkboxes ticked with the keyboard', async () => {
    const monday = luisCard.getByRole('checkbox', { name: 'Lunes' });
    await monday.focus();
    await luisPage.keyboard.press('Space');
    await expect(monday).toBeChecked();
    await luisPage.keyboard.press('Tab');
    await luisPage.keyboard.press('Tab');
    await luisPage.keyboard.press('Space');
    await expect(luisCard.getByRole('checkbox', { name: 'Miércoles' })).toBeChecked();
    await luisCard.getByRole('button', { name: 'Votar' }).focus();
    await luisPage.keyboard.press('Enter');
    await expect(luisCard.getByText(/Lunes: 1 voto, 100\s?%\. Es tu voto\./)).toBeAttached();
    await expect(luisCard.getByText(/Miércoles: 1 voto, 100\s?%\. Es tu voto\./)).toBeAttached();
    await expect(luisCard.getByText('1 voto', { exact: true })).toBeVisible();
    // Ana, who hasn't voted, is still choosing; the count at the bottom does move.
    await expect(card(page, question).getByText('1 voto', { exact: true })).toBeVisible({
      timeout: 10_000,
    });
  });

  await test.step('removing the vote takes it back to choosing, here and in the other tab', async () => {
    // Removing it is in changing it: at rest, the card has two buttons.
    await luisCard.getByRole('button', { name: 'Cambiar el voto' }).click();
    await luisCard.getByRole('button', { name: 'Quitar el voto' }).click();
    await expect(luisCard.getByRole('checkbox', { name: 'Lunes' })).not.toBeChecked();
    await expect(luisCard.getByText('0 votos')).toBeVisible();
    await expect(card(page, question).getByText('0 votos')).toBeVisible({ timeout: 10_000 });
  });
});

/**
 * The emoji picker opens on top of the create-poll dialog and is used: search and pick. It
 * failed when the dialog and the popover each brought their own copy of Radix's layers
 * (pnpm-workspace.yaml, `overrides`): the popover ended up below the dialog's lock, with no
 * clicks or keyboard.
 */
test("an answer's emoji is picked from the dialog", async ({ page, playwright }) => {
  const ca = await playwright.request.newContext();
  const ana = await register(ca, await createUser(ca, 'Ana'), 'Ana');
  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Merienda' },
    })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((channel) => channel.type === 'text')?.id ?? '';
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  await page.getByRole('button', { name: /^Adjuntar un fichero/ }).click();
  await page.getByRole('menuitem', { name: 'Crear una encuesta' }).click();
  const dialog = page.getByRole('dialog', { name: 'Crear una encuesta' });
  const button = dialog.getByRole('button', { name: 'Elegir un emoji para la respuesta 1' });
  await button.click();
  const search = page.getByLabel('Busca un emoji');
  await expect(search).toBeFocused();
  // The wheel moves the list (the dialog's scroll lock doesn't reach it).
  const list = page.locator('[frimousse-viewport]');
  await list.hover();
  await page.mouse.wheel(0, 600);
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await search.fill('fuego');
  await page.getByRole('gridcell', { name: /fuego/i }).first().click();
  await expect(search).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(button).toContainText('🔥');
});

/**
 * A poll's end notice (Klang 0.0.24, docs/02, polls): closed early, its channel says who won
 * (with the answer's emoji, its votes and its percentage), and “Ver encuesta” takes you to the
 * poll even when it's far above, outside what's loaded.
 */
test('closing it leaves a notice with the winner, and “Ver encuesta” jumps to the poll', async ({
  page,
  playwright,
}) => {
  test.setTimeout(150_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await register(ca, await createUser(ca, 'Ana'), 'Ana');
  const luis = await createUser(cl, 'Luis');
  const anaHeaders = { ...ORIGIN, cookie: ana.cookie };
  const luisHeaders = { ...ORIGIN, cookie: luis.cookie };

  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers: anaHeaders, data: { name: 'Cena' } })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((channel) => channel.type === 'text')?.id ?? '';
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${general}/invites`, { headers: anaHeaders, data: {} })
  ).json()) as { code: string };
  await cl.post(`${API}/api/v1/invites/${code}`, { headers: luisHeaders });

  const question = '¿Qué pedimos hoy?';
  const created = await ca.post(`${API}/api/v1/channels/${general}/messages`, {
    headers: anaHeaders,
    data: {
      content: '',
      poll: {
        question,
        answers: [{ text: 'Tacos', emoji: '🌮' }, { text: 'Pizza' }],
        allowMultiselect: false,
        duration: 24,
      },
    },
  });
  expect(created.ok()).toBe(true);
  const poll = (await created.json()) as { id: string };
  const voted = await cl.put(`${API}/api/v1/channels/${general}/polls/${poll.id}/answers/@me`, {
    headers: luisHeaders,
    data: { answerIds: [1] },
  });
  expect(voted.ok()).toBe(true);

  // More than a page (50) above the notice: the poll is left outside what's loaded.
  for (let i = 1; i <= 55; i++) {
    if (i % 5 === 1) clearMessageLimits(general, luis.id);
    const sent = await cl.post(`${API}/api/v1/channels/${general}/messages`, {
      headers: luisHeaders,
      data: { content: `mensaje ${String(i)}`, nonce: `m${String(i)}` },
    });
    expect(sent.ok()).toBe(true);
  }
  const closed = await ca.post(`${API}/api/v1/channels/${general}/polls/${poll.id}/expire`, {
    headers: anaHeaders,
  });
  expect(closed.status()).toBe(204);

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  await test.step('the notice says who won, with its emoji, votes and percentage', async () => {
    await expect(
      page.getByText(
        /^La encuesta ¿Qué pedimos hoy\? ha terminado\. Ganadora: 🌮 Tacos \(1 voto, 100\s?%\)\./,
      ),
    ).toBeVisible();
    await expect(card(page, question)).toHaveCount(0);
  });

  await test.step('“Ver encuesta” lands on the poll', async () => {
    await page.getByRole('button', { name: 'Ver encuesta' }).click();
    const theCard = card(page, question);
    await expect(theCard).toBeInViewport({ timeout: 15_000 });
    await expect(theCard.getByText('Cerrada', { exact: true })).toBeVisible();
  });
});
