import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * A voice channel's status (docs/05, voice channel status) end to end: Luis sets it from
 * the call bar, Ana sees it under the channel without being in it, Luis changes it from the
 * channel's right click, and when the last one leaves it's cleared on its own (the gateway
 * removes it when it sees them leave).
 *
 * Without the audio: the status depends on who's in the channel according to the gateway (the
 * voice state in Valkey), not on the SFU. So the LiveKit token request is left hanging on
 * purpose and the call stays "Connecting…", with the bar in view and Luis in the channel for
 * everyone. Besides, with several stacks against the same LiveKit, its webhooks go to a single
 * API, which kicks out of the room whoever it doesn't know: really connecting here would throw
 * Luis out of voice.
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

test("a voice channel's status: set in the call, shown in the list and gone when it empties", async ({
  browser,
}) => {
  test.setTimeout(90_000);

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

  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Con estado' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);

  const anaPage = await (await browser.newContext()).newPage();
  const luisPage = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/servers/${server.id}/${general}`);
  await luisPage.goto(`/servers/${server.id}/${general}`);

  const channel = (page: typeof anaPage) =>
    page.getByRole('button', { name: /^Charla, canal de voz/ });
  const statusInList = (page: typeof anaPage) => page.locator('[data-voice-status]');

  await test.step("from outside and without managing the channel, there's nowhere to set it", async () => {
    await expect(channel(luisPage)).toBeVisible();
    await channel(luisPage).click({ button: 'right' });
    await expect(luisPage.getByRole('menuitem', { name: 'Abrir el chat' })).toBeVisible();
    await expect(luisPage.getByRole('menuitem', { name: 'Poner un estado' })).toHaveCount(0);
    await luisPage.keyboard.press('Escape');
  });

  await test.step('Luis joins and sets it from the call bar, with Enter', async () => {
    await luisPage.route('**/api/v1/channels/*/voice', () => {
      // No response: the token doesn't arrive and it doesn't connect to the SFU (see above).
    });
    await channel(luisPage).click();
    await expect(luisPage.getByText('Conectando…')).toBeVisible({ timeout: 15_000 });
    await expect(anaPage.getByRole('list', { name: 'En Charla' }).getByRole('listitem')).toHaveText(
      [/Luis$/],
    );
    await luisPage.getByRole('button', { name: 'Poner un estado' }).click();
    const field = luisPage.getByRole('textbox', { name: 'Estado del canal' });
    await expect(field).toBeFocused();
    await field.fill('Ranked, no molestar');
    await field.press('Enter');
    await expect(field).toBeHidden();
    await expect(luisPage.locator('[data-call-bar-status]')).toHaveText('Ranked, no molestar');
  });

  await test.step('Ana, without being in, sees it under the channel right away', async () => {
    await expect(statusInList(anaPage)).toHaveText(/Ranked, no molestar/);
    // The screen reader is told what it is.
    await expect(channel(anaPage)).toHaveAccessibleDescription(/Estado: Ranked, no molestar/);
  });

  await test.step("Luis changes it from the channel's right click", async () => {
    await channel(luisPage).click({ button: 'right' });
    await luisPage.getByRole('menuitem', { name: 'Cambiar el estado' }).click();
    const field = luisPage.getByRole('textbox', { name: 'Estado del canal' });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('Ranked, no molestar');
    // Escape leaves without saving.
    await field.fill('Esto no se guarda');
    await field.press('Escape');
    await expect(field).toBeHidden();
    await expect(statusInList(anaPage)).toHaveText(/Ranked, no molestar/);

    await channel(luisPage).click({ button: 'right' });
    await luisPage.getByRole('menuitem', { name: 'Cambiar el estado' }).click();
    await expect(field).toBeFocused();
    // Near the limit the counter shows up.
    await field.fill('Viendo la final 🏆 '.padEnd(85, '.'));
    await expect(luisPage.getByText(/^\d+\/100$/)).toBeVisible();
    await field.fill('Viendo la final 🏆');
    await field.press('Enter');
    await expect(statusInList(anaPage)).toHaveText(/Viendo la final 🏆/);
  });

  await test.step('when the last one leaves, the status goes with the call', async () => {
    await luisPage.getByRole('button', { name: 'Salir de la voz' }).click();
    await expect(statusInList(anaPage)).toHaveCount(0);
    await expect(statusInList(luisPage)).toHaveCount(0);
    // And in the database too: the server, requested again, no longer brings it.
    const view = (await (
      await ca.get(`${API}/api/v1/guilds/${server.id}`, { headers: { cookie: ana.cookie } })
    ).json()) as { channels: { name: string; voiceStatus?: string }[] };
    expect(view.channels.find((c) => c.name === 'Charla')?.voiceStatus).toBeUndefined();
  });
});
