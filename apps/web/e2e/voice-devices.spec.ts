import { expect, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The microphone, the speakers and the talk key belong to each machine (Klang 0.0.30;
 * lib/voice-devices.ts; docs/02, what belongs to each device). The first time, this machine
 * takes what an older Klang saved in the account; from then on it keeps its own in
 * `localStorage`, never writes them to the account, and what another session saves there
 * doesn't move them.
 */

interface Devices {
  inputDeviceId: string | null;
  outputDeviceId: string | null;
  pttKeybind: string | null;
}

async function accountOf(page: Page, me: TestUser): Promise<Devices & { outputVolume: number }> {
  const response = await page.request.get(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: me.cookie },
  });
  return (await response.json()) as Devices & { outputVolume: number };
}

function machineOf(page: Page): Promise<Devices | null> {
  return page.evaluate(
    () => JSON.parse(localStorage.getItem('klang:voice:devices') ?? 'null') as Devices | null,
  );
}

test('devices and the talk key: taken from the account once, then this machine’s', async ({
  page,
  playwright,
}) => {
  // Two microphones and two outputs, with their names (without permission they'd have none).
  await page.addInitScript(() => {
    const device = (deviceId: string, kind: MediaDeviceKind, label: string) =>
      ({ deviceId, groupId: deviceId, kind, label, toJSON: () => ({}) }) as MediaDeviceInfo;
    navigator.mediaDevices.enumerateDevices = () =>
      Promise.resolve([
        device('mic-old', 'audioinput', 'Micrófono de la placa'),
        device('mic-usb', 'audioinput', 'Micrófono USB'),
        device('speakers-old', 'audiooutput', 'Altavoces'),
        device('headphones', 'audiooutput', 'Auriculares'),
      ]);
  });
  const context = await playwright.request.newContext();
  const me = await createUser(context, 'Nerea');
  // What a 0.0.29 client saved in the account.
  const older = { inputDeviceId: 'mic-old', outputDeviceId: 'speakers-old', pttKeybind: 'KeyB' };
  await context.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: me.cookie },
    data: { ...older, pttEnabled: true },
  });
  await signIn(page, me);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await settings.getByRole('tab', { name: 'Voz' }).click();
  const microphone = settings.locator('[data-setting="devices"] select').nth(0);
  const output = settings.locator('[data-setting="devices"] select').nth(1);

  await test.step('the first time, the account’s are taken and kept on this machine', async () => {
    await expect(microphone).toHaveValue('mic-old');
    await expect(output).toHaveValue('speakers-old');
    await expect(settings.getByRole('button', { name: 'B', exact: true })).toBeVisible();
    expect(await machineOf(page)).toEqual(older);
  });

  await test.step('choosing others saves them here, and not in the account', async () => {
    await microphone.selectOption('mic-usb');
    await output.selectOption('headphones');
    await settings.getByRole('button', { name: 'B', exact: true }).click();
    await page.keyboard.press('KeyN');
    await expect(settings.getByRole('button', { name: 'N', exact: true })).toBeVisible();
    expect(await machineOf(page)).toEqual({
      inputDeviceId: 'mic-usb',
      outputDeviceId: 'headphones',
      pttKeybind: 'KeyN',
    });
    expect(await accountOf(page, me)).toMatchObject(older);
  });

  await test.step('an older client elsewhere saves its own in the account: nothing moves here', async () => {
    await context.patch(`${API}/api/v1/users/@me/settings`, {
      headers: { ...ORIGIN, cookie: me.cookie },
      data: { inputDeviceId: 'mic-elsewhere', pttKeybind: 'KeyX', outputVolume: 50 },
    });
    // The volume, which is the account's, arrives (USER_SETTINGS_UPDATE)...
    await expect(settings.getByText('50%', { exact: true })).toBeVisible();
    // ...and the devices stay this machine's.
    await expect(microphone).toHaveValue('mic-usb');
    await expect(settings.getByRole('button', { name: 'N', exact: true })).toBeVisible();
  });

  await test.step('and after reloading, the same', async () => {
    await page.reload();
    await page.getByRole('button', { name: 'Ajustes' }).click();
    await settings.getByRole('tab', { name: 'Voz' }).click();
    await expect(microphone).toHaveValue('mic-usb');
    await expect(output).toHaveValue('headphones');
    await expect(settings.getByRole('button', { name: 'N', exact: true })).toBeVisible();
    expect((await accountOf(page, me)).inputDeviceId).toBe('mic-elsewhere');
  });
});
