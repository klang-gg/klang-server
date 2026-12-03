import { expect, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Push to talk with a mouse button (docs/05): it's assigned in Settings › Voice, it reads with
 * its name, the button stops doing its own thing on the page and the API doesn't let invalid
 * ones be saved. What happens in the call (opening the microphone and the two blips) is tested
 * by the unit tests of sounds, sonidos-de-voz and tecla-de-hablar.
 *
 * Since 0.0.30 the key belongs to this machine (lib/voice-devices.ts): it's saved in
 * `localStorage`, and the account keeps the one it had (voice-devices.spec.ts).
 */

async function accountSettingsOf(page: Page, me: TestUser): Promise<{ pttKeybind: string | null }> {
  const response = await page.request.get(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: me.cookie },
  });
  return (await response.json()) as { pttKeybind: string | null };
}

/** The talk key this machine keeps. */
async function settingsOf(page: Page): Promise<{ pttKeybind: string | null }> {
  return page.evaluate(
    () =>
      JSON.parse(localStorage.getItem('klang:voice:devices') ?? '{"pttKeybind":null}') as {
        pttKeybind: string | null;
      },
  );
}

/** A mouse button Playwright can't press (the side ones), as an event. */
function pressButton(page: Page, type: 'mousedown' | 'mouseup', button: number) {
  return page.evaluate(
    ({ type, button }) => {
      const event = new MouseEvent(type, { button, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    },
    { type, button },
  );
}

test("a mouse button is assigned in Settings › Voice, and the left one isn't allowed", async ({
  page,
  playwright,
}) => {
  const context = await playwright.request.newContext();
  const me = await createUser(context, 'Marta');
  await context.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: me.cookie },
    data: { pttEnabled: true, pttKeybind: 'KeyV' },
  });
  await signIn(page, me);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await settings.getByRole('tab', { name: 'Voz' }).click();

  const key = settings.getByRole('button', { name: 'V', exact: true });
  await key.click();
  const waiting = settings.getByRole('button', { name: 'Pulsa una tecla o un botón del ratón…' });
  await expect(waiting).toBeVisible();

  await test.step("a normal click is still a click: it's neither assigned nor cuts the wait", async () => {
    await settings.getByText('Tecla para hablar', { exact: true }).click();
    await expect(waiting).toBeVisible();
    expect((await settingsOf(page)).pttKeybind).toBe('KeyV');
  });

  await test.step('the middle button is saved as Mouse3 and reads "Middle mouse button"', async () => {
    const box = await waiting.boundingBox();
    if (!box) throw new Error('The button has no box.');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.up({ button: 'middle' });
    await expect(settings.getByRole('button', { name: 'Botón central' })).toBeVisible();
    await expect.poll(async () => (await settingsOf(page)).pttKeybind).toBe('Mouse3');
  });

  await test.step('a side one, "Mouse button 4", and on releasing it doesn\'t navigate', async () => {
    await settings.getByRole('button', { name: 'Botón central' }).click();
    await expect(waiting).toBeVisible();
    expect(await pressButton(page, 'mousedown', 3)).toBe(true);
    // What "back" would do on releasing it doesn't happen either: it's the assignment.
    expect(await pressButton(page, 'mouseup', 3)).toBe(true);
    await expect(settings.getByRole('button', { name: 'Botón 4 del ratón' })).toBeVisible();
    await expect.poll(async () => (await settingsOf(page)).pttKeybind).toBe('Mouse4');
    // Once assigned, "back" still doesn't navigate on the page; the other side one does.
    await expect.poll(() => pressButton(page, 'mouseup', 3)).toBe(true);
    expect(await pressButton(page, 'mouseup', 4)).toBe(false);
  });

  await test.step('and back to a keyboard key', async () => {
    await settings.getByRole('button', { name: 'Botón 4 del ratón' }).click();
    await page.keyboard.press('KeyB');
    await expect(settings.getByRole('button', { name: 'B', exact: true })).toBeVisible();
    await expect.poll(async () => (await settingsOf(page)).pttKeybind).toBe('KeyB');
    // None of it went to the account: it keeps the one it had.
    expect((await accountSettingsOf(page, me)).pttKeybind).toBe('KeyV');
  });

  await test.step("the API doesn't let the left or the right one be saved", async () => {
    for (const pttKeybind of ['Mouse1', 'Mouse2', 'Mouse9']) {
      const response = await context.patch(`${API}/api/v1/users/@me/settings`, {
        headers: { ...ORIGIN, cookie: me.cookie },
        data: { pttKeybind },
      });
      expect(response.status(), pttKeybind).toBe(400);
    }
  });
});
