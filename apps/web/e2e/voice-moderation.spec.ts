import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * Voice moderation (docs/05): mute, deafen, move and disconnect. What's checked is that it's
 * **enforced**, not just painted: whoever is muted really stops being heard (the SFU doesn't
 * let them publish), and whoever is moved ends up connected to the other channel without
 * touching anything.
 */
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
    ],
  },
  permissions: ['microphone'],
});

/** The people in a voice channel, in the channel list of whoever is looking. */
function inChannel(page: Page, channel: string) {
  return page.getByRole('list', { name: `En ${channel}` }).getByRole('listitem');
}

/** Opens someone's menu in the voice list (right click) and picks an action. */
async function moderate(page: Page, channel: string, name: string, action: string | RegExp) {
  await inChannel(page, channel)
    .filter({ hasText: name })
    .getByRole('button', { name: new RegExp(`^${name}: ver perfil`) })
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: action }).click();
}

test('a moderator mutes, moves and disconnects, and it is enforced', async ({ browser }) => {
  test.setTimeout(120_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ca.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const luis = await createUser(cb, 'Luis');
  // Without noise suppression: the fake microphone is noise and RNNoise would erase it.
  for (const [ctx, person] of [
    [ca, ana],
    [cb, luis],
  ] as const) {
    await ctx.patch(`${API}/api/v1/users/@me/settings`, {
      headers: { ...ORIGIN, cookie: person.cookie },
      data: { noiseSuppression: false },
    });
  }

  // Ana is the owner: she can moderate everyone.
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Moderado' });
  const general = server.channels[0]?.id ?? '';
  for (const name of ['Charla', 'Sala dos']) {
    await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
      type: 'voice',
      name,
    });
  }
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);

  const anaPage = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  const luisPage = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/servers/${server.id}/${general}`);
  await luisPage.goto(`/servers/${server.id}/${general}`);

  for (const page of [anaPage, luisPage]) {
    await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  }
  const luisInChat = inChannel(anaPage, 'Charla').filter({ hasText: 'Luis' });
  await expect(luisInChat).toHaveAttribute('data-speaking', 'yes', { timeout: 15_000 });

  await test.step("whoever doesn't moderate doesn't see the actions", async () => {
    await inChannel(luisPage, 'Charla')
      .filter({ hasText: 'Ana' })
      .getByRole('button', { name: /^Ana: ver perfil/ })
      .click({ button: 'right' });
    await expect(luisPage.getByRole('menuitem', { name: 'Ver perfil' })).toBeVisible();
    await expect(luisPage.getByRole('menuitem', { name: 'Silenciar en el servidor' })).toHaveCount(
      0,
    );
    await luisPage.keyboard.press('Escape');
  });

  await test.step('server-muted: he really stops being heard', async () => {
    await moderate(anaPage, 'Charla', 'Luis', 'Silenciar en el servidor');
    await expect(luisInChat.getByLabel('Silenciado por un moderador')).toBeVisible();
    await expect(
      luisPage.getByRole('button', { name: 'Te ha silenciado un moderador' }),
    ).toBeVisible();
    // The SFU no longer lets him publish the microphone: nothing of his reaches Ana.
    await expect(luisInChat).not.toHaveAttribute('data-speaking', 'yes', { timeout: 10_000 });

    await moderate(anaPage, 'Charla', 'Luis', 'Quitar el silencio del servidor');
    await expect(luisInChat.getByLabel('Silenciado por un moderador')).toHaveCount(0);
    await expect(luisInChat).toHaveAttribute('data-speaking', 'yes', { timeout: 15_000 });
  });

  await test.step('moved to another channel: his client connects there on its own', async () => {
    await moderate(anaPage, 'Charla', 'Luis', 'Sala dos');
    await expect(inChannel(anaPage, 'Sala dos').filter({ hasText: 'Luis' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(inChannel(anaPage, 'Charla').filter({ hasText: 'Luis' })).toHaveCount(0);
    // In his bar: connected, and in the new room.
    await expect(luisPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    await expect(luisPage.getByText('Sala dos / Moderado')).toBeVisible();
    await expect(luisPage.getByText('Te han desconectado de la voz.')).toHaveCount(0);
  });

  await test.step('disconnected: he leaves and is told', async () => {
    await moderate(anaPage, 'Sala dos', 'Luis', 'Desconectar de la voz');
    await expect(inChannel(anaPage, 'Sala dos')).toHaveCount(0, { timeout: 10_000 });
    await expect(luisPage.getByText('Te han desconectado de la voz.')).toBeVisible({
      timeout: 10_000,
    });
    await expect(luisPage.getByText('Voz conectada')).toHaveCount(0);
  });
});
