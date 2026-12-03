import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { createUser, signIn } from './utils/users.js';

/**
 * The top bar on the desktop (docs/08, the top bar and the inbox; docs/01, updates): with a
 * version downloaded, a green "Update" that says which one in its tooltip and installs it
 * on click; the inbox clear of the window buttons; ⌘I on macOS.
 *
 * The desktop is imitated with a fake bridge, like forced-update.spec.ts; the real title bar is
 * tested by apps/desktop/e2e.
 */

async function likeOnDesktop(page: Page, os: 'windows' | 'macos'): Promise<void> {
  await page.addInitScript((os) => {
    const w = window as unknown as {
      __installs: number;
      __sendUpdate: (status: unknown) => void;
      klangDesktop?: unknown;
    };
    w.__installs = 0;
    const listeners = new Set<(status: unknown) => void>();
    w.__sendUpdate = (status) => {
      for (const listener of listeners) listener(status);
    };
    const noop = (): void => undefined;
    const unsubscribe = () => noop;
    w.klangDesktop = {
      version: '0.0.21',
      os,
      titleBar: { height: 32, controls: os === 'macos' ? 'left' : 'right' },
      setTitleBarColors: noop,
      setLanguage: noop,
      loaded: noop,
      onScreenPickerRequest: unsubscribe,
      chooseScreen: noop,
      openScreenPermission: noop,
      setPushToTalkKey: noop,
      onPushToTalk: unsubscribe,
      setBadgeCount: noop,
      focus: noop,
      isWindowFocused: () => true,
      getLaunchAtLogin: () => Promise.resolve(false),
      setLaunchAtLogin: () => Promise.resolve(),
      onUpdate: (listener: (status: unknown) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      installUpdate: () => {
        w.__installs += 1;
      },
      checkForUpdate: noop,
    };
  }, os);
}

const sendUpdate = (page: Page, status: unknown) =>
  page.evaluate((s) => {
    (window as unknown as { __sendUpdate: (status: unknown) => void }).__sendUpdate(s);
  }, status);
const installs = (page: Page) =>
  page.evaluate(() => (window as unknown as { __installs: number }).__installs);

test('a downloaded version: "Update" in the bar, with its version, installs it', async ({
  page,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await likeOnDesktop(page, 'windows');
  await signIn(page, ana);
  await page.goto('/messages');
  const bar = page.locator('[data-title-bar]');
  await expect(bar.getByRole('button', { name: /^Bandeja de entrada/ })).toBeVisible();
  const update = bar.getByRole('button', { name: 'Actualizar' });
  await expect(update).toHaveCount(0);

  // The inbox stays clear of the system's buttons (3 × 46 px on the right).
  const width = page.viewportSize()?.width ?? 0;
  const inbox = await bar.getByRole('button', { name: /^Bandeja de entrada/ }).boundingBox();
  expect((inbox?.x ?? 0) + (inbox?.width ?? 0)).toBeLessThanOrEqual(width - 138);

  // Downloading isn't ready yet.
  await sendUpdate(page, { status: 'downloading', version: '0.0.22', percent: 40 });
  await expect(update).toHaveCount(0);

  await sendUpdate(page, { status: 'ready', version: '0.0.22' });
  await expect(update).toBeVisible();
  // Out of the window's drag area, or it couldn't be clicked.
  expect(await update.evaluate((b) => getComputedStyle(b).getPropertyValue('app-region'))).toBe(
    'no-drag',
  );
  await update.hover();
  await expect(page.getByRole('tooltip')).toHaveText(
    'La versión 0.0.22 está lista. Reinicia Klang para instalarla.',
  );
  await update.click();
  expect(await installs(page)).toBe(1);

  // The old strip at the top is gone: the bar is the way in.
  await expect(page.getByText('Hay una versión nueva de Klang')).toHaveCount(0);
});

test('on macOS the inbox is ⌘I', async ({ page }) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await likeOnDesktop(page, 'macos');
  await signIn(page, ana);
  await page.goto('/messages');
  const button = page.getByRole('button', { name: 'Bandeja de entrada (⌘I)' });
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('aria-keyshortcuts', 'Meta+I');
  await page.keyboard.press('Meta+i');
  await expect(page.getByRole('dialog', { name: 'Bandeja de entrada' })).toBeVisible();
  // Ctrl+I is not it there.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+i');
  await expect(page.getByRole('dialog', { name: 'Bandeja de entrada' })).toHaveCount(0);
});
