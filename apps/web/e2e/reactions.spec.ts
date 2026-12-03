import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Reactions (docs/08): the chip that's painted instantly and enters with its bounce only if
 * it's new, the number that rolls when someone joins in, the tooltip with who reacted and
 * "View reactions" with one tab per emoji. And that scrolling down a channel with reactions
 * doesn't animate the chips that mount.
 */

/** An API request as someone, waiting if their bucket runs out (docs/01). */
async function as(
  context: APIRequestContext,
  user: TestUser,
  method: 'POST' | 'PUT' | 'DELETE',
  path: string,
  data?: unknown,
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const response = await context.fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(data === undefined ? {} : { data }),
    });
    if (response.status() === 429 && attempt < 20) {
      await new Promise((done) => setTimeout(done, 1_000));
      continue;
    }
    expect(response.ok(), `${method} ${path}: ${String(response.status())}`).toBe(true);
    const text = await response.text();
    return text === '' ? null : (JSON.parse(text) as unknown);
  }
}

const chip = (page: Page, text: string, emoji: string) =>
  page
    .locator('article', { hasText: text })
    .getByRole('button', { name: new RegExp(`^${emoji} \\d`) });

test('reacting shows instantly, the number rolls and you see who reacted', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);
  const messages = `/api/v1/channels/${channelId}/messages`;

  // A long history, with reactions at the top: what mounts when scrolling through it.
  const old: string[] = [];
  for (let i = 1; i <= 30; i++) {
    const [context, who] = i % 2 === 0 ? [ca, ana] : [cl, luis];
    const created = (await as(context, who, 'POST', messages, {
      content: `Mensaje viejo ${String(i)}`,
    })) as { id: string };
    old.push(created.id);
  }
  for (const id of old.slice(0, 3)) {
    await as(cl, luis, 'PUT', `${messages}/${id}/reactions/${encodeURIComponent('🔥')}/@me`);
  }
  await as(ca, ana, 'POST', messages, { content: 'Mensaje final' });

  const anaContext = await browser.newContext({ locale: 'es-ES' });
  const luisContext = await browser.newContext({ locale: 'es-ES' });
  const anaPage = await anaContext.newPage();
  const luisPage = await luisContext.newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto(`/messages/${channelId}`);
  const anaFinal = anaPage.locator('article', { hasText: 'Mensaje final' });
  await expect(anaFinal).toBeVisible();
  await expect(luisPage.locator('article', { hasText: 'Mensaje final' })).toBeVisible();

  await test.step('Ana reacts: the chip shows right away, with its bounce', async () => {
    await anaFinal.hover();
    await anaFinal.getByRole('button', { name: 'Reaccionar con 👍' }).click();
    const hers = chip(anaPage, 'Mensaje final', '👍');
    await expect(hers).toHaveAttribute('aria-pressed', 'true');
    await expect(hers).toHaveAttribute('data-entering', 'true');
    await expect(hers).toHaveAccessibleName('👍 1, la tuya');
    // It reaches Luis as new too.
    await expect(chip(luisPage, 'Mensaje final', '👍')).toHaveAttribute('data-entering', 'true');
  });

  await test.step('the tooltip says who, with the tooltips delay', async () => {
    const his = chip(luisPage, 'Mensaje final', '👍');
    await his.hover();
    await expect(luisPage.getByRole('tooltip')).toBeVisible();
    // What the screen reader hears: the sentence, without the large emoji (decorative).
    await expect(his).toHaveAccessibleDescription('Ana ha reaccionado con 👍');
  });

  await test.step('Luis joins in: the number rolls from 1 to 2 on both sides', async () => {
    const his = chip(luisPage, 'Mensaje final', '👍');
    await his.click();
    await expect(his).toHaveAttribute('aria-pressed', 'true');
    await expect(his).toHaveAccessibleName('👍 2, la tuya');
    await expect(his.locator('[data-roll]')).toHaveAttribute('data-roll', 'up');
    await expect(his).toHaveAttribute('data-bump', 'mine');

    const anaChip = chip(anaPage, 'Mensaje final', '👍');
    await expect(anaChip).toHaveAccessibleName('👍 2, la tuya');
    await expect(anaChip.locator('[data-roll]')).toHaveAttribute('data-roll', 'up');
    await expect(anaChip).toHaveAttribute('data-bump', 'other');
  });

  await test.step('Ana\'s tooltip: "You" first', async () => {
    await anaPage.mouse.move(0, 0);
    const hers = chip(anaPage, 'Mensaje final', '👍');
    await hers.hover();
    await expect(anaPage.getByRole('tooltip')).toBeVisible();
    await expect(hers).toHaveAccessibleDescription('Tú y Luis habéis reaccionado con 👍');
    // Really leaving (in several steps): Radix leaves a margin towards the tooltip.
    const tooltip = anaPage.getByRole('tooltip').filter({ hasText: 'reaccionado' });
    await anaPage.mouse.move(0, 0, { steps: 8 });
    await expect(tooltip).toBeHidden();
    // With the keyboard, focus on the chip also opens it.
    await hers.focus();
    await expect(tooltip).toBeVisible();
    await hers.blur();
  });

  await test.step('"View reactions", from the right click on a chip, with one tab per emoji', async () => {
    const latest = (await (
      await ca.get(`${API}${messages}?limit=1`, { headers: { cookie: ana.cookie } })
    ).json()) as { id: string }[];
    await as(
      cl,
      luis,
      'PUT',
      `${messages}/${latest[0]?.id ?? ''}/reactions/${encodeURIComponent('❤️')}/@me`,
    );
    await expect(chip(anaPage, 'Mensaje final', '❤️')).toBeVisible();

    await chip(anaPage, 'Mensaje final', '👍').click({ button: 'right' });
    await anaPage.getByRole('menuitem', { name: 'Ver reacciones' }).click();
    const dialog = anaPage.getByRole('dialog', { name: 'Reacciones' });
    await expect(dialog).toBeVisible();
    const tabs = dialog.getByRole('tab');
    await expect(tabs).toHaveCount(2);
    await expect(dialog.getByRole('tab', { name: '👍 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const list = dialog.getByRole('tabpanel');
    await expect(list.getByRole('button', { name: /Ana/ })).toBeVisible();
    await expect(list.getByRole('button', { name: /Luis/ })).toBeVisible();

    await dialog.getByRole('tab', { name: '❤️ 1' }).click();
    await expect(list.getByRole('button')).toHaveCount(1);
    await expect(list.getByRole('button', { name: /Luis/ })).toBeVisible();

    // Up to date while it's open: Luis removes his heart and the tab goes away, and it goes
    // back to the remaining one.
    await as(
      cl,
      luis,
      'DELETE',
      `${messages}/${latest[0]?.id ?? ''}/reactions/${encodeURIComponent('❤️')}/@me`,
    );
    await expect(tabs).toHaveCount(1);
    await expect(dialog.getByRole('tab', { name: '👍 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(list.getByRole('button')).toHaveCount(2);
    await anaPage.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  await test.step('with "reduce motion", the number changes without rolling', async () => {
    await anaPage.emulateMedia({ reducedMotion: 'reduce' });
    const latest = (await (
      await ca.get(`${API}${messages}?limit=1`, { headers: { cookie: ana.cookie } })
    ).json()) as { id: string }[];
    await as(
      cl,
      luis,
      'DELETE',
      `${messages}/${latest[0]?.id ?? ''}/reactions/${encodeURIComponent('👍')}/@me`,
    );
    const anaChip = chip(anaPage, 'Mensaje final', '👍');
    await expect(anaChip).toHaveAccessibleName('👍 1, la tuya');
    const number = anaChip.locator('[data-roll]');
    await expect(number).toHaveAttribute('data-roll', 'down');
    // The animation is still set, but it lasts nothing (theme.css): the new number shows
    // already.
    const duration = await number
      .locator('span:not([aria-hidden])')
      .evaluate((el) => getComputedStyle(el).animationDuration);
    expect(Number.parseFloat(duration)).toBeLessThan(0.001);
    await anaPage.emulateMedia({ reducedMotion: 'no-preference' });
    await as(
      cl,
      luis,
      'PUT',
      `${messages}/${latest[0]?.id ?? ''}/reactions/${encodeURIComponent('👍')}/@me`,
    );
    await expect(anaChip).toHaveAccessibleName('👍 2, la tuya');
  });

  await test.step("scrolling down the channel doesn't animate the chips that mount", async () => {
    const log = anaPage.getByRole('log');
    // What loaded on entering (the history with 🔥) didn't enter with a bounce.
    await log.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(anaPage.locator('article', { hasText: 'Mensaje viejo 1' }).first()).toBeVisible();
    await expect(chip(anaPage, 'Mensaje viejo 1', '🔥')).toBeVisible();
    await expect(chip(anaPage, 'Mensaje viejo 1', '🔥')).not.toHaveAttribute('data-entering');
    // The final row has unmounted (the list is virtual)…
    await expect(anaFinal).toHaveCount(0);
    // …and once the moment has passed, on coming back it mounts still: no bounce and no
    // rolling number.
    await anaPage.waitForTimeout(1_200);
    await log.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const back = chip(anaPage, 'Mensaje final', '👍');
    await expect(back).toBeVisible();
    await expect(back).not.toHaveAttribute('data-entering');
    await expect(back).not.toHaveAttribute('data-bump');
    await expect(back.locator('[data-roll]')).toHaveCount(0);
  });

  await anaContext.close();
  await luisContext.close();
});
