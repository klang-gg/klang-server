import { expect, test } from './utils/test.js';
import { createUser, signIn } from './utils/users.js';

/**
 * The channel column's width (lib/sidebar-width.ts): dragged from its edge, kept on this
 * device, applied before painting after a reload, back to the usual one with a double click,
 * and with the keyboard too.
 */
test('the channel column is resized from its edge and keeps its width', async ({
  page,
  playwright,
}) => {
  const user = await createUser(await playwright.request.newContext(), 'Ana');
  await signIn(page, user);
  await page.goto('/messages');

  const handle = page.getByRole('separator', { name: 'Cambiar el ancho de la lista de canales' });
  await expect(handle).toBeVisible();
  await expect(handle).toHaveAttribute('aria-valuenow', '264');
  const start = await handle.boundingBox();
  if (!start) throw new Error('No handle');
  const x = start.x + start.width / 2;
  const y = start.y + start.height / 2;

  await test.step('dragging it 60 px wider, following the pointer without jumping', async () => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 30, y);
    // Halfway, the edge is where the pointer is.
    const halfway = await handle.boundingBox();
    expect(Math.round((halfway?.x ?? 0) - start.x)).toBe(30);
    await page.mouse.move(x + 60, y);
    await page.mouse.up();
    await expect(handle).toHaveAttribute('aria-valuenow', '324');
    const moved = await handle.boundingBox();
    expect(Math.round((moved?.x ?? 0) - start.x)).toBe(60);
    expect(await page.evaluate(() => localStorage.getItem('klang:sidebar-width'))).toBe('324');
  });

  await test.step('after reloading it’s still that width, from the first frame', async () => {
    await page.reload();
    // Before the app mounts: the variable the column reads is already the saved one.
    expect(
      await page.evaluate(() =>
        document.documentElement.style.getPropertyValue('--spacing-sidebar'),
      ),
    ).toBe('324px');
    await expect(handle).toHaveAttribute('aria-valuenow', '324');
    // And once the app has started and applied the appearance (which used to remove it), the
    // column really is that wide.
    await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();
    await page.waitForTimeout(500);
    const reloaded = await handle.boundingBox();
    expect(Math.round((reloaded?.x ?? 0) - start.x)).toBe(60);
  });

  await test.step('dragging again starts from where it is, without jumping', async () => {
    const from = await handle.boundingBox();
    if (!from) throw new Error('No handle');
    await page.mouse.move(from.x + from.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 10, y);
    const after = await handle.boundingBox();
    expect(Math.round((after?.x ?? 0) - from.x)).toBe(10);
    await page.mouse.move(from.x + from.width / 2, y);
    await page.mouse.up();
    await expect(handle).toHaveAttribute('aria-valuenow', '324');
  });

  await test.step('with the keyboard, and a double click back to the usual one', async () => {
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(handle).toHaveAttribute('aria-valuenow', '308');
    await page.keyboard.press('End');
    await expect(handle).toHaveAttribute('aria-valuenow', '400');
    await handle.dblclick();
    await expect(handle).toHaveAttribute('aria-valuenow', '264');
    expect(await page.evaluate(() => localStorage.getItem('klang:sidebar-width'))).toBeNull();
  });
});
