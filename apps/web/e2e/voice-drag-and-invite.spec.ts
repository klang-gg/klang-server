import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * What's new in voice (docs/05): inviting to a voice channel (the card and the page say it's
 * voice, and "Join" puts you in the channel, whether you're already in the server or not)
 * and moving someone by dragging them to another channel.
 *
 * None of this depends on LiveKit's webhooks: who's in each channel is said by the gateway,
 * and joining the room is asking the API for the token.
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

/** The people in a voice channel, in the viewer's channel list. */
function inChannel(page: Page, channel: string) {
  return page.getByRole('list', { name: `En ${channel}` }).getByRole('listitem');
}

/** Ana, registered and owner of `Voces`, with `Charla` and `Sala dos`; and Luis inside. */
async function prepare() {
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
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Voces' });
  const general = server.channels[0]?.id ?? '';
  const channels: Record<string, string> = {};
  for (const name of ['Charla', 'Sala dos']) {
    channels[name] = (
      await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
        type: 'voice',
        name,
      })
    ).id;
  }
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);
  return { ca, cb, ana, luis, server, general, channels };
}

test('an invite to a voice channel: the card and the page say so, and "Join" puts you in it', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { ca, ana, luis, server, general, channels } = await prepare();
  const charla = channels['Charla'] ?? '';
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${charla}/invites`, {});
  await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/messages`, {
    content: `${ORIGIN.origin}/invite/${code}`,
  });

  await test.step("Luis, who's already in the server, joins voice from the card", async () => {
    const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
    await signIn(page, luis);
    await page.goto(`/servers/${server.id}/${general}`);
    const card = page.getByRole('region', { name: 'Invitación a Charla en Voces' });
    await expect(card).toBeVisible();
    await expect(card).toContainText('Ana te ha invitado a un canal de voz');
    await expect(card).toContainText('Charla');
    await card.getByRole('button', { name: 'Unirse a Charla' }).click();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Charla / Voces')).toBeVisible();
    await expect(inChannel(page, 'Charla').filter({ hasText: 'Luis' })).toBeVisible();
    // Once inside, the card no longer offers joining: it says you're in.
    await expect(card.getByRole('button', { name: 'Estás dentro' })).toBeVisible();
  });

  await test.step("Eva, who isn't in, sees on the page which channel it leads to and who's there", async () => {
    const ce = await apiRequest.newContext();
    const eva = await createUser(ce, 'Eva');
    const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
    await signIn(page, eva);
    await page.goto(`/invite/${code}`);
    await expect(page.getByText('Te lleva al canal de voz')).toBeAttached();
    await expect(page.getByText('Charla', { exact: true })).toBeVisible();
    // Luis is inside: it says how many (and his avatar).
    await expect(page.getByLabel('1 persona dentro')).toBeVisible();

    await page.getByRole('button', { name: 'Aceptar y entrar en la voz' }).click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}`));
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Charla / Voces')).toBeVisible();
  });
});

test('moving someone by dragging them to another voice channel', async ({ browser }) => {
  test.setTimeout(120_000);
  const { cb, ana, luis, server, general } = await prepare();
  // Without noise suppression, as in voice-moderation.spec.ts.
  await cb.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { noiseSuppression: false },
  });

  const anaPage = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  const luisPage = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/servers/${server.id}/${general}`);
  await luisPage.goto(`/servers/${server.id}/${general}`);

  await luisPage.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(luisPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });

  const luisInCharla = inChannel(anaPage, 'Charla')
    .filter({ hasText: 'Luis' })
    .getByRole('button', { name: /^Luis: ver perfil/ });
  await expect(luisInCharla).toHaveAttribute('data-draggable', '');
  await luisInCharla.dragTo(anaPage.getByRole('button', { name: /^Sala dos, canal de voz/ }));

  await expect(inChannel(anaPage, 'Sala dos').filter({ hasText: 'Luis' })).toBeVisible({
    timeout: 10_000,
  });
  await expect(inChannel(anaPage, 'Charla').filter({ hasText: 'Luis' })).toHaveCount(0);
  // His client connects to the new room on its own.
  await expect(luisPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  await expect(luisPage.getByText('Sala dos / Voces')).toBeVisible();

  await test.step("whoever can't move can't drag", async () => {
    const ownRow = inChannel(luisPage, 'Sala dos')
      .filter({ hasText: 'Luis' })
      .getByRole('button', { name: /^Luis: ver perfil/ });
    await expect(ownRow).not.toHaveAttribute('data-draggable');
  });
});

test('the network indicator: the ping on hover and the panel on click', async ({ browser }) => {
  test.setTimeout(90_000);
  const { luis, server, general } = await prepare();
  const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  await signIn(page, luis);
  await page.goto(`/servers/${server.id}/${general}`);
  await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });

  // Locally the ping is one millisecond or less, but it's measured: the button says it.
  const indicator = page.getByRole('button', { name: /^Conexión de voz: \d+ ms/ });
  await expect(indicator).toBeVisible({ timeout: 10_000 });
  await indicator.hover();
  await expect(page.getByRole('tooltip').getByText(/^\d+ ms$/)).toBeVisible();

  await indicator.click();
  const panel = page.getByRole('region', { name: 'Conexión de voz' });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Latencia media');
  await expect(panel).toContainText('Pérdida de paquetes de salida');
  await expect(panel).toContainText(/localhost:\d+/);
  // It tells the truth about encryption: end to end since 0.0.16 (docs/05).
  await expect(panel).toContainText('Cifrado de extremo a extremo.');
  await expect(panel).not.toContainText('Cifrado en tránsito');
  await expect(panel.getByRole('img', { name: /^Latencia de los últimos minutos/ })).toBeVisible();
});
