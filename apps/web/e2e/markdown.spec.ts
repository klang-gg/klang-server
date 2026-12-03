import { expect, test } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * Message Markdown (docs/00): what one person writes reaches the other with its formatting,
 * and spoilers covered until clicked.
 */
test("a message's Markdown shows with its formatting, and the spoiler is revealed when clicked", async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const { channelId } = await openDm(anaContext, ana, [luis.id]);

  const anaPage = await (await browser.newContext()).newPage();
  const luisPage = await (await browser.newContext()).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto(`/messages/${channelId}`);
  await expect(luisPage.getByRole('heading', { level: 1, name: 'Ana' })).toBeVisible();

  const text = [
    '# Bienvenida',
    'Esto es **importante** y esto *no tanto*, con `código` y ||un secreto||.',
    '- primero',
    '- segundo',
    '> una cita',
    '```',
    'const a = 1;',
    '```',
  ].join('\n');
  await anaPage.getByLabel('Escribe un mensaje').fill(text);
  await anaPage.getByRole('button', { name: 'Enviar' }).click();

  const message = luisPage.locator('article').filter({ hasText: 'Bienvenida' });
  await expect(message.getByRole('heading', { name: 'Bienvenida' })).toBeVisible();
  await expect(message.locator('strong', { hasText: 'importante' })).toBeVisible();
  await expect(message.locator('em', { hasText: 'no tanto' })).toBeVisible();
  await expect(message.locator('code', { hasText: 'código' })).toBeVisible();
  await expect(message.getByRole('listitem')).toHaveText(['primero', 'segundo']);
  await expect(message.locator('blockquote')).toHaveText('una cita');
  await expect(message.locator('pre')).toHaveText('const a = 1;');
  // Not a single stray asterisk.
  await expect(message).not.toContainText('**');

  const spoiler = message.getByRole('button', { name: 'Spoiler: pulsa para verlo' });
  await expect(spoiler).toBeVisible();
  await spoiler.click();
  await expect(spoiler).toHaveCount(0);
  await expect(message.getByText('un secreto')).toBeVisible();
});

test('editing a multi-line message keeps them, and Shift+Enter adds another', async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const { channelId } = await openDm(anaContext, ana, [luis.id]);
  const page = await (await browser.newContext()).newPage();
  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Luis' })).toBeVisible();

  await page.getByLabel('Escribe un mensaje').fill('Primera línea\n- uno\n- dos');
  await page.getByRole('button', { name: 'Enviar' }).click();
  const message = page.locator('article').filter({ hasText: 'Primera línea' });
  await expect(message.getByRole('listitem')).toHaveText(['uno', 'dos']);

  await message.hover();
  await message.getByRole('button', { name: 'Más acciones' }).click();
  await page.getByRole('menuitem', { name: 'Editar mensaje' }).click();
  const editor = page.getByLabel('Editar el mensaje');
  await expect(editor).toHaveValue('Primera línea\n- uno\n- dos');
  await editor.press('Shift+Enter');
  await editor.pressSequentially('- tres');
  await editor.press('Enter');

  await expect(message.getByRole('listitem')).toHaveText(['uno', 'dos', 'tres']);
  await expect(message).toContainText('Primera línea');
});

test('editing a message with a mention shows it by name and keeps it on saving', async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const { channelId } = await openDm(anaContext, ana, [luis.id]);
  const messagesUrl = `${API}/api/v1/channels/${channelId}/messages`;
  const sent = await anaContext.post(messagesUrl, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: `<@${luis.id}> hola` },
  });
  expect(sent.ok()).toBe(true);
  const { id } = (await sent.json()) as { id: string };

  const page = await (await browser.newContext()).newPage();
  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  const message = page.locator('article').filter({ hasText: 'hola' });
  await expect(message).toBeVisible();

  await message.hover();
  await message.getByRole('button', { name: 'Más acciones' }).click();
  await page.getByRole('menuitem', { name: 'Editar mensaje' }).click();
  const editor = page.getByLabel('Editar el mensaje');
  // Without the ID: as it's read.
  await expect(editor).toHaveValue('@Luis hola');
  await editor.press('End');
  await editor.pressSequentially(' y más');
  await editor.press('Enter');

  await expect(message).toContainText('hola y más');
  const history = (await (
    await anaContext.get(`${messagesUrl}?limit=10`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
    })
  ).json()) as { id: string; content: string }[];
  expect(history.find((m) => m.id === id)?.content).toBe(`<@${luis.id}> hola y más`);
});

test('when editing in a DM, @ suggests the other person and # suggests nothing', async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const { channelId } = await openDm(anaContext, ana, [luis.id]);
  const messagesUrl = `${API}/api/v1/channels/${channelId}/messages`;
  const sent = await anaContext.post(messagesUrl, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: 'oye' },
  });
  const { id } = (await sent.json()) as { id: string };

  const page = await (await browser.newContext()).newPage();
  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  const message = page.locator('article').filter({ hasText: 'oye' });
  await expect(message).toBeVisible();
  await message.hover();
  await message.getByRole('button', { name: 'Más acciones' }).click();
  await page.getByRole('menuitem', { name: 'Editar mensaje' }).click();
  const editor = page.getByLabel('Editar el mensaje');

  await editor.press('End');
  await editor.pressSequentially(' #gen');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await editor.pressSequentially(' @Lu');
  await page.getByRole('option', { name: /Luis/ }).click();
  await expect(editor).toHaveValue('oye #gen @Luis ');
  await editor.press('Enter');

  await expect(message).toContainText('oye #gen @Luis');
  const history = (await (
    await anaContext.get(`${messagesUrl}?limit=10`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
    })
  ).json()) as { id: string; content: string }[];
  expect(history.find((m) => m.id === id)?.content).toBe(`oye #gen <@${luis.id}>`);
});

test('timestamps read in your language and zone, R changes live, and -# is subtext', async ({
  browser,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const { channelId } = await openDm(anaContext, ana, [luis.id]);
  const messagesUrl = `${API}/api/v1/channels/${channelId}/messages`;

  // Midday UTC two days ahead: the same day in any time zone the machine has.
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + 2);
  day.setUTCHours(12, 0, 0, 0);
  const at = Math.floor(day.getTime() / 1000);
  const soon = Math.floor(Date.now() / 1000) + 40;
  const content = [
    `Quedamos el <t:${String(at)}:D> a las <t:${String(at)}:t>.`,
    `<t:${String(at)}:T> <t:${String(at)}:d> <t:${String(at)}:f> <t:${String(at)}:F> <t:${String(at)}>`,
    `Empieza <t:${String(soon)}:R>, y en código no: \`<t:${String(at)}:R>\``,
    `-# Si no puedes, avisa antes del <t:${String(at)}:d>`,
  ].join('\n');
  const sent = await anaContext.post(messagesUrl, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content },
  });
  expect(sent.ok()).toBe(true);
  const { id } = (await sent.json()) as { id: string };
  await anaContext.post(messagesUrl, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: 'Te respondo', replyToId: id },
  });

  // Luis reads it in English and in Tokyo's time zone: each reader in their own.
  const luisPage = await (
    await browser.newContext({ locale: 'en-US', timezoneId: 'Asia/Tokyo' })
  ).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/messages/${channelId}`);
  const message = luisPage.locator(`article[data-message-id="${id}"]`);
  await expect(message).toBeVisible();

  const expected = await luisPage.evaluate((ms) => {
    const format = (options: Intl.DateTimeFormatOptions): string =>
      new Intl.DateTimeFormat('en', options).format(ms);
    return {
      t: format({ timeStyle: 'short' }),
      T: format({ timeStyle: 'medium' }),
      d: format({ day: '2-digit', month: '2-digit', year: 'numeric' }),
      D: format({ dateStyle: 'long' }),
      f: format({ dateStyle: 'long', timeStyle: 'short' }),
      F: format({ dateStyle: 'full', timeStyle: 'short' }),
    };
  }, at * 1000);
  // In Tokyo, midday UTC is 9 PM.
  expect(expected.t).toBe('9:00 PM');

  for (const style of ['t', 'T', 'D', 'f', 'F'] as const) {
    await expect(message.locator(`time[data-timestamp="${style}"]`).first()).toHaveText(
      expected[style],
    );
  }
  // Without a style, `f`; the `d` twice (one in the subtext).
  await expect(message.locator('time[data-timestamp="f"]')).toHaveCount(2);
  await expect(message.locator('time[data-timestamp="d"]')).toHaveText([expected.d, expected.d]);
  await expect(message.locator('time[data-timestamp]').first()).toHaveAttribute(
    'datetime',
    new Date(at * 1000).toISOString(),
  );
  // Inside code it stays as written.
  await expect(message.locator('code')).toHaveText(`<t:${String(at)}:R>`);
  await expect(message).not.toContainText(`<t:${String(at)}:D>`);

  await test.step('R counts down by itself', async () => {
    const relative = message.locator('time[data-timestamp="R"]');
    await expect(relative).toHaveText(/^in \d+ seconds$/);
    const first = await relative.textContent();
    await expect(relative).not.toHaveText(first ?? '', { timeout: 5_000 });
    await expect(relative).toHaveText(/^in \d+ seconds$/);
  });

  await test.step('on hover, the whole date', async () => {
    await message.locator('time[data-timestamp="D"]').hover();
    await expect(luisPage.getByRole('tooltip')).toHaveText(expected.F);
  });

  await test.step('-# is a line of small muted text', async () => {
    const subtext = message.locator('[data-subtext]');
    await expect(subtext).toHaveText(`Si no puedes, avisa antes del ${expected.d}`);
    const sizes = await message.evaluate((article) => {
      const line = article.querySelector('[data-subtext]');
      const body = article.querySelector('time[data-timestamp="t"]')?.parentElement;
      return {
        subtext: parseFloat(line ? getComputedStyle(line).fontSize : '0'),
        body: parseFloat(body ? getComputedStyle(body).fontSize : '0'),
      };
    });
    expect(sizes.subtext).toBeLessThan(sizes.body);
  });

  await test.step('in the quote of a reply, the date as text, not the markup', async () => {
    const reply = luisPage.locator('article').filter({ hasText: 'Te respondo' });
    const quote = reply.getByRole('button', { name: /Jump to the message this replies to/ });
    await expect(quote).toContainText(`Quedamos el ${expected.D} a las ${expected.t}.`);
    // Only what was in code keeps its markup.
    await expect(quote).not.toContainText(`<t:${String(at)}:D>`);
  });
});
