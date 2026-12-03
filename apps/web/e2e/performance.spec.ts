import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
import { openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * Phase 3 acceptance criterion (docs/07-roadmap.md):
 *
 *   "With 10,000 messages in a DM, scrolling runs at 60 fps and the initial load takes
 *    under 400 ms in the production build. Measure it with the profiler, not by eye.
 *    A sent message is seen painted in under 16 ms (optimistic) and confirmed in
 *    under 150 ms."
 *
 * Everything here is measurements taken in the browser with `performance.now()`, not waits or
 * approximations. The numbers are always printed, pass or not: a threshold met by a small
 * margin is useful information.
 */
/**
 * Only on a real machine. GitHub Actions' have 2 cores, no GPU and serve the web unbundled:
 * there the machine is measured, not the application (the load comes out at 1.6 s and the
 * scroll drops 42 of 59 frames, with sending at 4 ms). It's run by hand before closing a phase.
 */
test.skip(Boolean(process.env['CI']), "CI machines aren't fit to measure this.");

const MESSAGE_COUNT = 10_000;

/**
 * The initial load (docs/07, Phase 3, revised in October 2026): under 400 ms in the
 * **production build**, which is what people use. Against Vite's development server (two
 * hundred unbundled modules and development React) the number is different and says nothing
 * about the product: there only a loose cap is set that trips if something really breaks (one
 * more serial request, a heavy module at startup).
 *
 * To measure production: `pnpm --filter @klang/web build` and, with the web's `pnpm dev`
 * stopped, `pnpm --filter @klang/web exec vite preview --port 5173 --strictPort`. The test
 * detects on its own which of the two it has in front of it.
 */
const MAX_INITIAL_LOAD_MS = { production: 400, development: 600 } as const;

/** From the roadmap, in milliseconds. */
const MAX_CONFIRMATION_MS = 150;

/**
 * The roadmap asks for the message to be seen painted "in under 16 ms", that is, within the
 * frame. That's checked in two halves, because measuring it with a single clock mostly
 * measures the vsync and not the code:
 *
 * - the work the application does on sending has to fit in one frame's budget;
 * - and the message has to be on screen in the **first** frame after sending, not the second.
 *
 * Counting frames is also more demanding than timing: it doesn't matter at which point of the
 * refresh cycle the send falls, which is what the previous number depended on.
 */
const MAX_FRAME_BUDGET_MS = 16;
const MAX_FRAMES_TO_PAINT = 1;
/**
 * 60 fps is 16.67 ms per frame, and `requestAnimationFrame` is tied to the vsync: the average
 * **can't** go below that however much power is to spare. So the average's threshold only
 * serves to detect that it's clearly worse, and what really tells whether there's jank is how
 * many frames are dropped.
 */
const MAX_MEAN_FRAME_MS = 20;

/** A frame beyond this is a dropped one, and it's noticeable to the naked eye. */
const DROPPED_FRAME_MS = 25;
const MAX_DROPPED_FRAMES = 2;

interface SeededConversation {
  readonly channelId: string;
}

/**
 * Prepares a conversation with 10,000 messages.
 *
 * The users and the DM are created through the API, which is the real path. The messages are
 * inserted by the seed script: ten thousand HTTP requests would take minutes and wouldn't test
 * anything one doesn't.
 */
async function seedConversation(
  page: Page,
  newContext: () => Promise<APIRequestContext>,
): Promise<SeededConversation> {
  const anaContext = await newContext();
  const luisContext = await newContext();

  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');

  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });

  const dm = await openDm(anaContext, ana, [luis.id]);

  // Through the package's script and not with `pnpm exec`: that way tsx's flags are received
  // by tsx and not by pnpm, which would take them as its own.
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@klang/db',
      'run',
      'seed',
      '--',
      '--channel',
      dm.channelId,
      '--guild',
      dm.guildId,
      '--authors',
      `${ana.id},${luis.id}`,
      '--count',
      String(MESSAGE_COUNT),
    ],
    // `shell: true` is needed on Windows so that `pnpm.cmd` is resolved.
    { cwd: join(process.cwd(), '..', '..'), stdio: 'pipe', shell: true },
  );

  // The browser's session is Ana's.
  await signIn(page, ana);

  return { channelId: dm.channelId };
}

test('10,000 messages: load, scroll and send within the thresholds', async ({
  page,
  playwright,
}) => {
  const { channelId } = await seedConversation(page, () => playwright.request.newContext());

  const { loadMs, environment } = await test.step('initial load', async () => {
    await page.goto('/messages');
    await expect(page.getByRole('heading', { name: 'Amigos', exact: true })).toBeVisible();

    // The instant is recorded by the page itself, as soon as the first message enters the
    // DOM. Reading `performance.now()` after `waitFor` also measured Playwright's wait, which
    // retries in jumps (0, 20, 50, 100, 100… ms): the same startup gave 300 or 400 ms
    // depending on which attempt it fell in. `performance.now()` counts from the navigation
    // origin: JS startup, requests and render, all inside.
    await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('article')) return;
        (window as { firstMessageMs?: number }).firstMessageMs = performance.now();
        observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
    });

    await page.goto(`/messages/${channelId}`);
    await page.locator('article').first().waitFor();

    return page.evaluate(() => ({
      loadMs: (window as { firstMessageMs?: number }).firstMessageMs ?? Infinity,
      // Vite's development server puts its client in the page; the build doesn't.
      environment: document.querySelector('script[src="/@vite/client"]')
        ? ('development' as const)
        : ('production' as const),
    }));
  });
  const maxLoadMs = MAX_INITIAL_LOAD_MS[environment];

  const virtualised = await page.locator('article').count();

  const scroll = await test.step('scroll', async () => {
    // The time between frames is measured while the list is really dragged.
    return page.evaluate(async (droppedThreshold: number) => {
      const empty = { mean: 0, worst: 0, dropped: 0 };

      const list = document.querySelector('[role="log"]');
      if (!list) return empty;

      const times: number[] = [];
      let previous = performance.now();
      let remaining = 60;

      await new Promise<void>((resolve) => {
        const step = (): void => {
          const now = performance.now();
          times.push(now - previous);
          previous = now;

          list.scrollTop = Math.max(0, list.scrollTop - 400);
          remaining--;

          if (remaining > 0) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });

      // The first one is discarded, since it carries the cost of starting the measurement.
      const useful = times.slice(1);

      if (useful.length === 0) return empty;

      return {
        mean: useful.reduce((total, value) => total + value, 0) / useful.length,
        worst: Math.max(...useful),
        dropped: useful.filter((value) => value > droppedThreshold).length,
      };
    }, DROPPED_FRAME_MS);
  });

  const { syncMs, optimisticMs, framesToPaint, confirmedMs } = await test.step('send', async () => {
    // We have to go back to the bottom: the list is virtualised and, from the top, the new
    // message wouldn't even be painted, so there'd be nothing to measure.
    await page.evaluate(() => {
      const list = document.querySelector('[role="log"]');
      if (list) list.scrollTop = list.scrollHeight;
    });

    const field = page.getByLabel('Escribe un mensaje');
    await field.fill('mensaje medido');

    return page.evaluate(async () => {
      const form = document.querySelector('form');
      const pending = (): number => document.querySelectorAll('[data-pending="true"]').length;

      const start = performance.now();
      form?.requestSubmit();

      // The submit event is "discrete", so React flushes the render before returning
      // control: this is the real cost of our code, without the wait for the vsync.
      // Separating it matters because painting is tied to the screen refresh, and the same
      // code can give 9 or 19 ms depending on the point of the frame where it's sent. If
      // this number is small and the other isn't, there's nothing to optimise: it's the
      // machine, which doesn't manage to paint the current frame.
      const sync = performance.now() - start;

      // Optimistic paint: in which frame the message appears in grey, and when.
      let optimistic = 0;
      let frames = 0;
      while (performance.now() - start < 2000) {
        await new Promise((resolve) => {
          requestAnimationFrame(resolve);
        });
        frames++;

        if (pending() > 0) {
          optimistic = performance.now() - start;
          break;
        }
      }

      // Confirmation: when it stops being grey.
      let confirmed = 0;
      while (performance.now() - start < 5000) {
        if (optimistic > 0 && pending() === 0) {
          confirmed = performance.now() - start;
          break;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 4);
        });
      }

      return {
        syncMs: sync,
        optimisticMs: optimistic,
        framesToPaint: frames,
        confirmedMs: confirmed,
      };
    });
  });

  console.log(
    [
      '',
      `  messages in the conversation   ${String(MESSAGE_COUNT)}`,
      `  articles in the DOM            ${String(virtualised)}  (virtualised)`,
      `  initial load                   ${loadMs.toFixed(1)} ms   (max ${String(maxLoadMs)}, ${environment === 'production' ? 'production build' : 'development server'})`,
      `  mean frame while dragging      ${scroll.mean.toFixed(2)} ms  (vsync sets 16.67)`,
      `  worst frame                    ${scroll.worst.toFixed(2)} ms`,
      `  dropped frames                 ${String(scroll.dropped)} of 59  (max ${String(MAX_DROPPED_FRAMES)})`,
      `  synchronous send work          ${syncMs.toFixed(2)} ms  (max ${String(MAX_FRAME_BUDGET_MS)}, without waiting for vsync)`,
      `  optimistic paint               on frame ${String(framesToPaint)}  (${optimisticMs.toFixed(1)} ms since sending)`,
      `  server confirmation            ${confirmedMs.toFixed(1)} ms  (max ${String(MAX_CONFIRMATION_MS)})`,
      '',
    ].join('\n'),
  );

  // Really virtualised: with 10,000 messages there can't be 10,000 nodes.
  expect(virtualised).toBeLessThan(100);
  expect(loadMs).toBeLessThan(maxLoadMs);
  expect(scroll.mean).toBeLessThan(MAX_MEAN_FRAME_MS);
  expect(scroll.dropped).toBeLessThanOrEqual(MAX_DROPPED_FRAMES);
  expect(optimisticMs).toBeGreaterThan(0);
  expect(syncMs).toBeLessThan(MAX_FRAME_BUDGET_MS);
  expect(framesToPaint).toBeLessThanOrEqual(MAX_FRAMES_TO_PAINT);
  expect(confirmedMs).toBeGreaterThan(0);
  expect(confirmedMs).toBeLessThan(MAX_CONFIRMATION_MS);
});
