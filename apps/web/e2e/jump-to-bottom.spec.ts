import { expect, test } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/** Far up in a chat "Jump to present" shows, and takes you all the way down. */
test('scrolling far up in a chat shows the button to jump back down', async ({
  browser,
  playwright,
}) => {
  const anaCtx = await playwright.request.newContext();
  const luisCtx = await playwright.request.newContext();
  const ana = await createUser(anaCtx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
  await makeFriends({ context: anaCtx, user: ana }, { context: luisCtx, user: luis });
  const { channelId } = await openDm(anaCtx, ana, [luis.id]);
  // Few, long messages: the sending limit goes by messages, not by lines.
  const long = Array.from({ length: 25 }, (_, n) => `línea ${String(n + 1)}`).join('\n');
  for (let i = 1; i <= 8; i += 1) {
    if (i === 5) await new Promise((resolve) => setTimeout(resolve, 5500));
    const sent = await luisCtx.post(`${API}/api/v1/channels/${channelId}/messages`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
      data: { content: `mensaje ${String(i)}\n${long}` },
    });
    expect(sent.ok()).toBe(true);
  }

  const page = await (await browser.newContext()).newPage();
  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  const last = page.getByText(/mensaje 8/);
  await expect(last).toBeInViewport();
  const jump = page.getByRole('button', { name: 'Ir a lo más reciente' });
  await expect(jump).toHaveCount(0);

  // Upwards, as with the wheel.
  const list = page.getByRole('log');
  await list.hover();
  for (let i = 0; i < 12; i += 1) await page.mouse.wheel(0, -800);
  await expect(jump).toBeVisible();
  await expect(last).not.toBeInViewport();

  await jump.click();
  await expect(last).toBeInViewport();
  await expect(jump).toHaveCount(0);
});
