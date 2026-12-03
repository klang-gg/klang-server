import { expect, request as apiRequest, test, type Locator } from './utils/test.js';
import { createUser, signIn } from './utils/users.js';

/**
 * The plan's colored gem and the light of its button (docs/08, the plan gem, decided by the
 * user on 28 November 2026): the conversation list's "Upgrade to Plus" row and Settings ›
 * Subscription shine as a whole (a tint, a band of light and a border with a glow going
 * round), with the gem inside, always moving and still with reduced motion. Everything that
 * moves only animates `transform` and `opacity`, so the compositor runs it.
 */
async function animations(button: Locator): Promise<string[]> {
  return button.evaluate((node) =>
    ['.plan-shine-sheen', '.plan-shine-arc', '.plan-gem-sparkle'].map((selector) => {
      const layer = node.querySelector(selector);
      return layer ? getComputedStyle(layer).animationName : 'missing';
    }),
  );
}

/** Every property that a running animation of the button touches. */
async function animatedProperties(button: Locator): Promise<Set<string>> {
  const properties = await button.evaluate((node) =>
    node
      .getAnimations({ subtree: true })
      .flatMap((animation) =>
        (animation.effect as KeyframeEffect)
          .getKeyframes()
          .flatMap((frame) =>
            Object.keys(frame).filter(
              (key) => !['offset', 'computedOffset', 'easing', 'composite'].includes(key),
            ),
          ),
      ),
  );
  return new Set(properties);
}

/** The gem's own light is off inside a shining button: one light crosses it all. */
async function gemLightShown(button: Locator): Promise<boolean> {
  return button.evaluate((node) => {
    const lens = node.querySelector('.plan-gem-lens');
    return lens !== null && getComputedStyle(lens).display !== 'none';
  });
}

for (const motion of ['no-preference', 'reduce'] as const) {
  test(`the plan gem and its button's light, in the list and in Settings, with motion ${motion}`, async ({
    browser,
  }) => {
    const ana = await createUser(await apiRequest.newContext(), 'Ana');
    const context = await browser.newContext({ reducedMotion: motion, locale: 'es-ES' });
    const page = await context.newPage();
    await signIn(page, ana);
    await page.goto('/messages');

    const expected =
      motion === 'reduce' ? ['none', 'none', 'none'] : ['shine-sweep', 'shine-turn', 'gem-sparkle'];

    // The light's layers don't change the row's name: it's still "Upgrade to Plus".
    const row = page.getByRole('button', { name: 'Mejorar a Plus' });
    const inList = row.locator('[data-plan-gem]');
    await expect(inList).toBeVisible();
    // Drawings, out of the accessibility tree: the row already says what it is.
    await expect(inList).toHaveAttribute('aria-hidden', 'true');
    await expect(row.locator('[data-plan-shine]')).toHaveAttribute('aria-hidden', 'true');
    await expect(inList.locator('svg path')).toHaveCount(7);
    expect(await animations(row)).toEqual(expected);
    expect(await gemLightShown(row)).toBe(false);
    // Only compositor properties move: nothing animates what repaints.
    const moving = motion === 'reduce' ? new Set() : new Set(['transform', 'opacity']);
    expect(await animatedProperties(row)).toEqual(moving);

    // Settings is modal: from here on the list is out of the accessibility tree.
    await page.getByRole('button', { name: 'Ajustes' }).click();
    const tab = page
      .getByRole('dialog', { name: 'Ajustes' })
      .getByRole('tab', { name: 'Suscripción' });
    await expect(tab.locator('[data-plan-gem]')).toBeVisible();
    await expect(tab.locator('[data-plan-shine]')).toHaveCount(1);
    expect(await animations(tab)).toEqual(expected);
    expect(await gemLightShown(tab)).toBe(false);

    expect(await animatedProperties(tab)).toEqual(moving);
    // Still or not, the tint and the border are there.
    const ring = await tab
      .locator('.plan-shine-ring')
      .evaluate((node) => getComputedStyle(node).backgroundImage);
    expect(ring).toContain('linear-gradient');

    // Selected, the tab keeps its own marks: the selection's light and its label.
    await tab.click();
    await expect(tab).toHaveAttribute('data-state', 'active');
    await context.close();
  });
}
