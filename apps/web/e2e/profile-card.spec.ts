import { expect, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The profile card (docs/08, profile card): clicking someone in a message, a mention
 * or the member list opens a card next to what was clicked, not the whole profile. Clicking
 * again or Escape close it; from it you go to the full profile or to message them. Yours offers
 * editing it. When narrow, the full profile, as always.
 */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<void> {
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
  expect(response.ok()).toBe(true);
}

test('clicking someone opens their card, and from it their full profile or messaging them', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const asAna = { ...ORIGIN, cookie: ana.cookie };
  const asLuis = { ...ORIGIN, cookie: luis.cookie };

  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers: asAna, data: { name: 'Tarjetas' } })
  ).json()) as { id: string; systemChannelId: string };
  const channel = server.systemChannelId;
  const other = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers: asAna, data: { name: 'Otro' } })
  ).json()) as { id: string };
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${channel}/invites`, { headers: asAna, data: {} })
  ).json()) as { code: string };
  await cl.patch(`${API}/api/v1/users/@me`, {
    headers: asLuis,
    data: { bio: 'Juego casi todas las noches.' },
  });
  expect((await cl.post(`${API}/api/v1/invites/${code}`, { headers: asLuis })).ok()).toBe(true);
  const role = (await (
    await ca.post(`${API}/api/v1/guilds/${server.id}/roles`, {
      headers: asAna,
      data: { name: 'Veterano' },
    })
  ).json()) as { id: string };
  await ca.put(`${API}/api/v1/guilds/${server.id}/members/${luis.id}/roles/${role.id}`, {
    headers: asAna,
  });
  await cl.post(`${API}/api/v1/channels/${channel}/messages`, {
    headers: asLuis,
    data: { content: 'Buenas a todos' },
  });

  await signIn(page, ana);
  await page.setViewportSize({ width: 1400, height: 820 });
  await page.goto(`/servers/${server.id}/${channel}`);

  const card = page.getByRole('dialog', { name: 'Perfil de Luis' });

  await test.step('from his message: his card, with his bio and his roles here', async () => {
    const avatar = page.getByRole('log').getByRole('button', { name: 'Ver el perfil de Luis' });
    await avatar.first().click();
    await expect(card.getByRole('heading', { name: 'Luis' })).toBeVisible();
    await expect(card.getByText('Juego casi todas las noches.')).toBeVisible();
    await expect(
      card.getByRole('list', { name: 'Roles en Tarjetas' }).getByRole('listitem'),
    ).toHaveText(['Veterano']);
    // It isn't the whole profile: no tabs.
    await expect(card.getByRole('tab')).toHaveCount(0);

    // Clicking the same thing again closes it.
    await avatar.first().click();
    await expect(card).toHaveCount(0);
  });

  await test.step('from the member list, and Escape closes it', async () => {
    const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
    await members.getByText('Luis', { exact: true }).click();
    await expect(card).toBeVisible();

    // The ring is a perfect circle (docs/08): a 92 px square with the 80 px avatar centred,
    // 6 px on every side (an inline box around the avatar's button added the line's descender,
    // and the ring came out 5 px thicker at the bottom). The dot stays inside its outer circle,
    // and the ring and the dot's gap are cut, not painted: masks, no background. Measured once
    // the card has finished growing in (it enters from 0.96).
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((animation) => animation.finished)),
    );
    const geometry = await card.locator('[data-avatar-ring]').evaluate((ring) => {
      const box = (el: Element) => el.getBoundingClientRect();
      const r = box(ring);
      const face = [...ring.querySelectorAll('span')].find(
        (el) => Math.round(box(el).width) === 80 && el.style.maskImage !== '',
      );
      const dot = ring.querySelector('svg[role="img"]');
      if (!face || !dot) throw new Error('No avatar or no dot.');
      const f = box(face);
      const d = box(dot);
      const centre = { x: f.x + f.width / 2, y: f.y + f.height / 2 };
      const strip = ring.parentElement?.previousElementSibling?.firstElementChild;
      return {
        width: r.width,
        height: r.height,
        sides: [f.y - r.y, r.right - f.right, r.bottom - f.bottom, f.x - r.x],
        dotReach:
          Math.hypot(d.x + d.width / 2 - centre.x, d.y + d.height / 2 - centre.y) + d.width / 2,
        ringBackground: getComputedStyle(ring).backgroundColor,
        faceMask: face.style.maskImage,
        stripMask: strip instanceof HTMLElement ? strip.style.maskImage : '',
      };
    });
    expect(geometry.width).toBe(92);
    expect(geometry.height).toBe(92);
    expect(geometry.sides).toEqual([6, 6, 6, 6]);
    expect(geometry.dotReach).toBeLessThanOrEqual(46);
    expect(geometry.ringBackground).toBe('rgba(0, 0, 0, 0)');
    expect(geometry.faceMask).toContain('radial-gradient');
    expect(geometry.stripMask).toContain('radial-gradient');

    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
  });

  await test.step('going to another server closes it: it does not come back on returning', async () => {
    const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
    await members.getByText('Luis', { exact: true }).click();
    await expect(card).toBeVisible();
    const rail = page.getByRole('navigation', { name: 'Servidores' });
    await rail.getByRole('link', { name: 'Otro' }).click();
    await expect(page).toHaveURL(new RegExp(`/servers/${other.id}/`));
    await expect(card).toHaveCount(0);
    await rail.getByRole('link', { name: 'Tarjetas' }).click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}/`));
    await expect(members.getByText('Luis', { exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);
  });

  await test.step('with one open, clicking another person opens theirs', async () => {
    await page
      .getByRole('log')
      .getByRole('button', { name: 'Ver el perfil de Luis' })
      .first()
      .click();
    await expect(card).toBeVisible();
    const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
    await members.getByText('Ana', { exact: true }).click();
    const anaCard = page.getByRole('dialog', { name: 'Perfil de Ana' });
    await expect(anaCard).toBeVisible();
    await expect(card).toHaveCount(0);
    // And it stays open: the focus going back to the previous thing doesn't close it.
    await page.waitForTimeout(500);
    await expect(anaCard).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('his avatar opens the usual full profile', async () => {
    await page
      .getByRole('log')
      .getByRole('button', { name: 'Ver el perfil de Luis' })
      .first()
      .click();
    await card.getByRole('button', { name: 'Ver perfil completo' }).click();
    await expect(card).toHaveCount(0);
    const full = page.getByRole('dialog', { name: 'Luis', exact: true });
    await expect(full.getByRole('tab', { name: 'Actividad' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(full).toHaveCount(0);
  });

  await test.step('"Send message" leads to your DM', async () => {
    await page
      .getByRole('log')
      .getByRole('button', { name: 'Ver el perfil de Luis' })
      .first()
      .click();
    await card.getByRole('button', { name: 'Enviar un mensaje' }).click();
    await expect(page).toHaveURL(/\/messages\/\d+$/);
    await expect(card).toHaveCount(0);
  });

  await test.step('yours offers editing your profile', async () => {
    await page.goto(`/servers/${server.id}/${channel}`);
    const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
    await members.getByText('Ana', { exact: true }).click();
    const mine = page.getByRole('dialog', { name: 'Perfil de Ana' });
    await expect(mine.getByRole('button', { name: 'Editar tu perfil' })).toBeVisible();
    await expect(mine.getByRole('button', { name: 'Enviar un mensaje' })).toHaveCount(0);
    await page.keyboard.press('Escape');
  });

  await test.step('when narrow, the full profile, as always', async () => {
    await page.setViewportSize({ width: 700, height: 820 });
    await page
      .getByRole('log')
      .getByRole('button', { name: 'Ver el perfil de Luis' })
      .first()
      .click();
    await expect(page.getByRole('dialog', { name: 'Luis', exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);
  });
});
