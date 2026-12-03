import { test as base } from '@playwright/test';

/**
 * Playwright's `test`, with one thing more: when each test ends, the browser contexts it
 * opened itself (`browser.newContext()`) are closed.
 *
 * Playwright only closes the `page` one; the rest stayed alive until the end of the
 * suite. Halfway through the suite there were about forty: forty copies of the app
 * connected to the gateway, painting and, the voice ones, sending camera and microphone to
 * LiveKit. Under that load, the tests that measure or wait for something from the browser
 * failed now and then (the performance scroll, a call's video, a page that never finished
 * loading).
 *
 * The tests import `test` and `expect` from here instead of `@playwright/test`.
 */
export * from '@playwright/test';

export const test = base.extend<{ closeOpenContexts: undefined }>({
  closeOpenContexts: [
    async ({ browser }, use) => {
      const before = new Set(browser.contexts());
      await use(undefined);
      const open = browser.contexts().filter((context) => !before.has(context));
      await Promise.all(open.map((context) => context.close()));
    },
    { auto: true },
  ],
});
