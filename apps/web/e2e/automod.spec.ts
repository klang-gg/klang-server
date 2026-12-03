import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * AutoMod end to end (docs/02, AutoMod): the owner sets a rule in Server settings › AutoMod
 * (words, block, alert in #alertas and an exempt role); a member gets the message blocked and
 * sees why, without it getting stuck; the alert reaches the alerts channel; and whoever has
 * the exempt role writes the same thing with no problem.
 */

async function registered(name: string): Promise<TestUser> {
  const ctx = await apiRequest.newContext();
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `am${suffix}`,
      displayName: name,
      email: `am${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  return { ...user, username: `am${suffix}` };
}

test('set a rule that blocks with a notice, alerts in its channel and lets an exempt role through', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const ana = await registered('Ana');
  const luis = await createUser(ctx, 'Luis');
  const carla = await createUser(await apiRequest.newContext(), 'Carla');
  const headersOf = (user: TestUser) => ({ ...ORIGIN, cookie: user.cookie });

  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { headers: headersOf(ana), data: { name: 'Moderada' } })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const alerts = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/channels`, {
      headers: headersOf(ana),
      data: { name: 'alertas', type: 'text' },
    })
  ).json()) as { id: string };
  const invite = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/invites`, {
      headers: headersOf(ana),
      data: {},
    })
  ).json()) as { code: string };
  for (const who of [luis, carla]) {
    await ctx.post(`${API}/api/v1/invites/${invite.code}`, { headers: headersOf(who) });
  }
  const role = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, {
      headers: headersOf(ana),
      data: { name: 'Veterano' },
    })
  ).json()) as { id: string };
  await ctx.put(`${API}/api/v1/guilds/${server.id}/members/${carla.id}/roles/${role.id}`, {
    headers: headersOf(ana),
  });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  await test.step('Ana sets the rule in Server settings › AutoMod', async () => {
    await page.getByRole('button', { name: 'Moderada', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'AutoMod' }).click();
    await expect(settings.getByText('Todavía no hay reglas.', { exact: false })).toBeVisible();
    await expect(settings.getByText('0 / 10')).toBeVisible();

    await settings.locator('[data-add-rule="keyword"]').click();
    await settings.getByLabel('Nombre de la regla').fill('Palabrotas');
    await settings.getByLabel('Palabras o frases').fill('tonto\nfeo*');
    await settings.getByRole('switch', { name: 'Avisar en un canal' }).click();
    await settings.getByLabel('Canal de avisos').selectOption({ label: '#alertas' });
    await settings.getByRole('button', { name: 'Añadir un rol' }).click();
    await page.getByRole('menuitem', { name: '@Veterano' }).click();
    await expect(settings.getByText('@Veterano')).toBeVisible();
    await settings.getByRole('button', { name: 'Guardar la regla' }).click();

    const row = settings.locator('[data-automod-rule="Palabrotas"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText('2 palabras o frases. Bloquea el mensaje y avisa en #alertas.');
    await expect(settings.getByText('1 / 10')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  const luisPage = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${general}`);

  await test.step("Luis's message is blocked: he sees why and it doesn't get stuck", async () => {
    const field = luisPage.getByLabel('Escribe un mensaje');
    await field.fill('eres un TÓNTO');
    await field.press('Enter');
    const notice = luisPage.getByRole('alert');
    await expect(notice).toContainText(
      'No se ha enviado: lleva palabras que este servidor no permite',
    );
    await expect(notice).toContainText('Palabrotas');
    // The optimistic one has been removed and the text goes back to the field to change it.
    await expect(luisPage.locator('article', { hasText: 'eres un TÓNTO' })).toHaveCount(0);
    await expect(field).toHaveValue('eres un TÓNTO');

    // What doesn't match goes out as usual.
    await field.fill('hola a todos');
    await field.press('Enter');
    await expect(luisPage.locator('article', { hasText: 'hola a todos' })).toBeVisible();
  });

  await test.step('Ana gets the alert in #alertas, with the rule and the text', async () => {
    await page.goto(`/servers/${server.id}/${alerts.id}`);
    const row = page.locator('[data-automod-alert="keyword"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText('El AutoMod ha bloqueado un mensaje de Luis en #general');
    await expect(row).toContainText('Regla: Palabrotas');
    await expect(row).toContainText('Palabra: tonto');
    await expect(row).toContainText('eres un TÓNTO');
  });

  await test.step('Carla, with the exempt role, writes the same with no problem', async () => {
    const carlaPage = await (await browser.newContext({ locale: 'es-ES' })).newPage();
    await signIn(carlaPage, carla);
    await carlaPage.goto(`/servers/${server.id}/${general}`);
    const field = carlaPage.getByLabel('Escribe un mensaje');
    await field.fill('qué tonto es esto');
    await field.press('Enter');
    await expect(carlaPage.locator('article', { hasText: 'qué tonto es esto' })).toBeVisible();
    await expect(carlaPage.getByRole('alert')).toHaveCount(0);
    // And it reaches Luis, like any message.
    await expect(luisPage.locator('article', { hasText: 'qué tonto es esto' })).toBeVisible();
  });

  await test.step('turning it off in its row shows on the next message', async () => {
    await page.getByRole('button', { name: 'Moderada', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'AutoMod' }).click();
    const toggle = settings.getByRole('switch', { name: 'Palabrotas, encendida' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    const field = luisPage.getByLabel('Escribe un mensaje');
    await field.fill('ahora sí, tonto');
    await field.press('Enter');
    await expect(luisPage.locator('article', { hasText: 'ahora sí, tonto' })).toBeVisible();
  });

  await test.step('a rule that times out: Luis is left reading, with no field', async () => {
    const settings = page.getByRole('dialog');
    await settings.locator('[data-add-rule="keyword"]').click();
    await settings.getByLabel('Nombre de la regla').fill('Castigo');
    await settings.getByLabel('Palabras o frases').fill('castigo');
    await settings.getByRole('switch', { name: 'Aislar a quien lo envía' }).click();
    await settings.getByLabel('Cuánto tiempo').selectOption({ label: '5 minutos' });
    await settings.getByRole('button', { name: 'Guardar la regla' }).click();
    await expect(settings.locator('[data-automod-rule="Castigo"]')).toContainText(
      '1 palabra o frase. Bloquea el mensaje. Aísla 5 minutos.',
    );
    await page.keyboard.press('Escape');

    const field = luisPage.getByLabel('Escribe un mensaje');
    await field.fill('un castigo');
    await field.press('Enter');
    await expect(luisPage.locator('[data-timed-out]')).toContainText(/Te quedan (4:5\d|5:00)/);
    await expect(luisPage.getByLabel('Escribe un mensaje')).toHaveCount(0);
  });
});
