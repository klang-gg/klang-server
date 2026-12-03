import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';

import { LANGUAGE_NAMES } from '@klang/shared';

import {
  expect,
  request as apiRequest,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from './utils/test.js';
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
 * Languages (docs/00, languages): the app comes up in the device's one, the one you pick is
 * saved in the account and reaches your other sessions right away, and with the app in
 * English nothing in Spanish slips through.
 *
 * The texts looked for come from the same JSON files the app uses: if a translation changes,
 * the test still knows what to look for.
 */
const LOCALES = join(import.meta.dirname, '..', 'src', 'i18n', 'locales');

interface Tree {
  readonly [key: string]: string | Tree;
}

function readNamespace(language: string, namespace: string): Tree {
  return JSON.parse(readFileSync(join(LOCALES, language, `${namespace}.json`), 'utf8')) as Tree;
}

/** A text of the app in a language, with its variables filled in. */
function appText(
  language: string,
  namespace: string,
  key: string,
  variables: Record<string, string> = {},
): string {
  let node: string | Tree = readNamespace(language, namespace);
  for (const part of key.split('.')) {
    const next: string | Tree | undefined = typeof node === 'string' ? undefined : node[part];
    if (next === undefined) throw new Error(`No ${namespace}:${key}`);
    node = next;
  }
  if (typeof node !== 'string') throw new Error(`${namespace}:${key} is not a text`);
  return node.replace(/\{\{\s*(\w+)[^}]*\}\}/g, (_, name: string) => variables[name] ?? '');
}

async function session(
  browser: Browser,
  user: TestUser,
  locale: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ locale });
  const page = await context.newPage();
  await signIn(page, user);
  return { context, page };
}

const languageOf = (page: Page) => page.locator('html');

test("without picking one, the app comes up in the device's language", async ({ browser }) => {
  for (const [locale, language] of [
    ['de-DE', 'de'],
    ['ja-JP', 'ja'],
    ['pt-PT', 'pt-BR'],
  ] as const) {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    await page.goto('/');
    await expect(languageOf(page)).toHaveAttribute('lang', language);
    await expect(
      page.getByRole('button', {
        name: appText(language, 'auth', 'landing.continueAsGuest'),
      }),
    ).toBeVisible();
    await context.close();
  }
});

test('picking a language saves it in the account and changes it right away in your other sessions', async ({
  browser,
  playwright,
}) => {
  const ana = await createUser(await playwright.request.newContext(), 'Ana');

  // Two sessions open at once, on two devices with different languages.
  const spanish = await session(browser, ana, 'es-ES');
  const english = await session(browser, ana, 'en-US');
  await spanish.page.goto('/messages');
  await english.page.goto('/messages');
  await expect(languageOf(spanish.page)).toHaveAttribute('lang', 'es');
  await expect(languageOf(english.page)).toHaveAttribute('lang', 'en');
  await expect(
    english.page.getByRole('heading', { name: appText('en', 'people', 'friends.title') }),
  ).toBeVisible();

  await test.step('in Settings › Language, each language in its own name; German is picked', async () => {
    const page = spanish.page;
    await page.getByRole('button', { name: appText('es', 'people', 'card.settings') }).click();
    await page.getByRole('tab', { name: appText('es', 'settings', 'sections.language') }).click();
    const options = page
      .getByRole('radiogroup')
      .or(page.locator('fieldset[data-setting="language"]'));
    for (const name of ['English', 'Deutsch', '日本語', 'Русский', 'Português (Brasil)']) {
      await expect(options.getByText(name, { exact: true })).toBeVisible();
    }
    await options.getByText('Deutsch', { exact: true }).click();
    // Right away, without reloading: the section's title is already in German.
    await expect(languageOf(page)).toHaveAttribute('lang', 'de');
    await expect(
      page.getByRole('heading', { name: appText('de', 'settings', 'language.title'), exact: true }),
    ).toBeVisible();
  });

  await test.step('the other open session changes on its own, through the gateway', async () => {
    await expect(languageOf(english.page)).toHaveAttribute('lang', 'de');
    await expect(
      english.page.getByRole('heading', { name: appText('de', 'people', 'friends.title') }),
    ).toBeVisible();
  });

  await test.step('it survives reloading, without painting in another language first', async () => {
    await spanish.page.reload();
    // From the first frame: the language is decided before painting.
    await expect(languageOf(spanish.page)).toHaveAttribute('lang', 'de');
    await expect(
      spanish.page.getByRole('heading', { name: appText('de', 'people', 'friends.title') }),
    ).toBeVisible();
  });

  await test.step('a new session, on a device in Japanese, comes up in German', async () => {
    const japanese = await session(browser, ana, 'ja-JP');
    await japanese.page.goto('/messages');
    await expect(
      japanese.page.getByRole('heading', { name: appText('de', 'people', 'friends.title') }),
    ).toBeVisible();
    await expect(languageOf(japanese.page)).toHaveAttribute('lang', 'de');

    // Back to "like the device": each session, to its own one.
    await japanese.page
      .getByRole('button', { name: appText('de', 'people', 'card.settings') })
      .click();
    await japanese.page
      .getByRole('tab', { name: appText('de', 'settings', 'sections.language') })
      .click();
    await japanese.page
      .getByText(appText('de', 'common', 'language.sameAsDevice'), { exact: true })
      .click();
    await expect(languageOf(japanese.page)).toHaveAttribute('lang', 'ja');
    await expect(languageOf(spanish.page)).toHaveAttribute('lang', 'es');
    await expect(languageOf(english.page)).toHaveAttribute('lang', 'en');
    await japanese.context.close();
  });

  const saved = (await (
    await (
      await apiRequest.newContext()
    ).get(`${API}/api/v1/users/@me/settings`, { headers: { cookie: ana.cookie } })
  ).json()) as { locale: string | null };
  expect(saved.locale).toBeNull();

  await spanish.context.close();
  await english.context.close();
});

// --- Nothing in Spanish with the app in English ---

/** A text's words: letters of any alphabet, in lower case. */
function words(plainText: string): string[] {
  return (plainText.toLowerCase().match(/\p{L}+/gu) ?? []).filter((w) => w.length >= 4);
}

function textsOf(language: string): string[] {
  const output: string[] = [];
  const walk = (node: string | Tree): void => {
    if (typeof node === 'string') {
      // Without variables and tags: only what is read.
      output.push(node.replace(/\{\{[^}]*\}\}/g, ' ').replace(/<[^>]+>/g, ' '));
    } else for (const child of Object.values(node)) walk(child);
  };
  for (const file of readdirSync(join(LOCALES, language)).filter((f) => f.endsWith('.json'))) {
    walk(JSON.parse(readFileSync(join(LOCALES, language, file), 'utf8')) as Tree);
  }
  return output;
}

/**
 * The words only the app's Spanish has: if any shows on screen with the app in English, it's
 * a text left untranslated (or hard-coded).
 */
const ONLY_IN_SPANISH = (() => {
  const english = new Set(textsOf('en').flatMap(words));
  return new Set(
    textsOf('es')
      .flatMap(words)
      .filter((w) => !english.has(w)),
  );
})();

async function sweep(page: Page, where: string, userContent: readonly string[]): Promise<void> {
  // What is read, and also what labels and tooltips tell a screen reader.
  const read = await page.evaluate(() => {
    const attributes = [...document.querySelectorAll('[aria-label],[title],[placeholder],[alt]')]
      .flatMap((el) => ['aria-label', 'title', 'placeholder', 'alt'].map((a) => el.getAttribute(a)))
      .filter(Boolean)
      .join('\n');
    return `${document.body.innerText}\n${attributes}`;
  });
  const own = new Set(userContent.flatMap(words));
  // Language names go in their own language on purpose (`Español`, `Français`).
  const visible = Object.values(LANGUAGE_NAMES).reduce(
    (rest, name) => rest.replaceAll(name, ' '),
    read,
  );
  const spanishWords = [...new Set(words(visible))].filter(
    (w) => ONLY_IN_SPANISH.has(w) && !own.has(w),
  );
  expect(spanishWords, `Spanish words in ${where}`).toEqual([]);
  // The letters, without what others wrote (a Klipy GIF title in Spanish isn't ours).
  const ours = userContent
    .filter((text) => text.trim() !== '')
    .reduce((rest, text) => rest.replaceAll(text, ' '), visible);
  expect(ours.match(/[ñ¿¡áéíóú]/giu) ?? [], `Spanish letters in ${where}`).toEqual([]);
}

test('with the app in English nothing shows in Spanish', async ({ browser, playwright }) => {
  test.setTimeout(240_000);
  const ctx = await playwright.request.newContext();
  const alice = await createUser(ctx, 'Alice');
  const bob = await createUser(await playwright.request.newContext(), 'Bob');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: alice.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Alice',
      email: `e2e${suffix}@example.com`,
      password: 'a-long-enough-password',
    },
  });
  await makeFriends(
    { context: ctx, user: alice },
    { context: await playwright.request.newContext(), user: bob },
  );
  const dm = await openDm(ctx, alice, [bob.id]);
  await ctx.post(`${API}/api/v1/channels/${dm.channelId}/messages`, {
    headers: { ...ORIGIN, cookie: alice.cookie },
    data: { content: 'Hello Bob' },
  });
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: alice.cookie },
      data: { name: 'Test HQ' },
    })
  ).json()) as { id: string; channels: { id: string; name: string }[] };
  // What people write stays as it is: it doesn't count.
  const userContent = [
    'Alice',
    'Bob',
    'Hello Bob',
    'Test HQ',
    // Anonymous accounts' usernames are generated like this (`guest-…`): they're data.
    bob.username,
    ...server.channels.map((c) => c.name),
  ];

  const { context, page } = await session(browser, alice, 'en-US');

  await page.goto('/messages');
  await expect(
    page.getByRole('heading', { name: appText('en', 'people', 'friends.title') }),
  ).toBeVisible();
  await sweep(page, 'Friends', userContent);

  await page.goto(`/messages/${dm.channelId}`);
  await expect(page.getByText('Hello Bob')).toBeVisible();
  await sweep(page, 'a direct message', userContent);

  const channel = server.channels[0]?.id ?? '';
  await page.goto(`/servers/${server.id}/${channel}`);
  await expect(page.getByLabel(appText('en', 'chat', 'composer.label'))).toBeVisible();
  await sweep(page, 'a server channel', userContent);

  await test.step('each Settings section', async () => {
    await page.getByRole('button', { name: appText('en', 'people', 'card.settings') }).click();
    const dialog = page.getByRole('dialog', { name: appText('en', 'settings', 'dialog.title') });
    await expect(dialog).toBeVisible();
    for (const section of [
      'profile',
      'account',
      'security',
      'privacy',
      'subscription',
      'appearance',
      'messages',
      'voice',
      'games',
      'language',
    ]) {
      await dialog
        .getByRole('tab', { name: appText('en', 'settings', `sections.${section}`) })
        .click();

      await sweep(page, `Settings › ${section}`, userContent);
    }
    await page.keyboard.press('Escape');
  });

  await test.step('the server settings', async () => {
    await page.getByRole('button', { name: 'Test HQ' }).first().click();
    await page
      .getByRole('menuitem', { name: appText('en', 'servers', 'sidebar.menu.settings') })
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const tabs = dialog.getByRole('tab');
    await expect(tabs.first()).toBeVisible();
    const total = await tabs.count();
    expect(total).toBeGreaterThan(3);
    for (let i = 0; i < total; i++) {
      await tabs.nth(i).click();
      await sweep(page, `Server settings, tab ${String(i + 1)}`, userContent);
    }
    await page.keyboard.press('Escape');
  });

  await test.step('the search box and its results', async () => {
    const box = page.getByRole('combobox', {
      name: appText('en', 'search', 'box.searchIn', { title: 'Test HQ' }),
    });
    await box.click();
    // The filters' suggestions, with the box empty.
    await sweep(page, 'the search suggestions', userContent);
    await box.fill('Hello');
    await box.press('Enter');
    await expect(
      page.getByRole('complementary', { name: appText('en', 'search', 'results.label') }),
    ).toBeVisible();
    await sweep(page, 'the search results', userContent);
    await page.keyboard.press('Escape');
  });

  await test.step('the pinned ones', async () => {
    await page.getByRole('button', { name: appText('en', 'search', 'pinned.title') }).click();
    await sweep(page, 'the pinned messages', userContent);
    await page.keyboard.press('Escape');
  });

  await test.step('invite people', async () => {
    await page.getByRole('button', { name: 'Test HQ' }).first().click();
    await page
      .getByRole('menuitem', { name: appText('en', 'servers', 'sidebar.menu.invite') })
      .click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await sweep(page, 'Invite people', userContent);
    await page.keyboard.press('Escape');
  });

  await test.step('the GIFs, with the favourites', async () => {
    await page.getByRole('button', { name: appText('en', 'chat', 'composer.gifs') }).click();
    await page.waitForTimeout(500);
    // The GIFs' titles are Klipy's, in whatever language their uploader wrote them.
    const gifTitles = await page
      .getByRole('list', { name: /^(GIFs|Saved GIFs)$/ })
      .locator('button[aria-label^="Send “"]')
      .evaluateAll((buttons) =>
        buttons.map((b) => (b.getAttribute('aria-label') ?? '').slice('Send “'.length, -1)),
      );
    // From here on: the picker stays on the page, hidden, with its labels.
    userContent.push(...gifTitles);
    await sweep(page, 'the GIF picker', userContent);
    await page.keyboard.press('Escape');
  });

  await test.step('create a server, with its templates', async () => {
    await page.getByRole('button', { name: appText('en', 'people', 'rail.addServer') }).click();
    await expect(
      page.getByRole('dialog', { name: appText('en', 'servers', 'createServer.title') }),
    ).toBeVisible();
    await sweep(page, 'Create your server', userContent);
    await page.keyboard.press('Escape');
  });

  await context.close();
});

// --- A language we don't have: everything in English ---

/** The built landing (`pnpm build` leaves it in apps/landing/dist), with no server. */
const LANDING = join(import.meta.dirname, '..', '..', 'landing', 'dist');
const LANDING_ORIGIN = 'https://portada.klang.test';

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

/** Serves the landing from `dist` on its own origin, as Cloudflare would serve it. */
async function serveLanding(context: BrowserContext): Promise<void> {
  if (!existsSync(join(LANDING, 'index.html'))) {
    throw new Error('The built landing is missing: `pnpm --filter @klang/landing build`.');
  }
  await context.route(`${LANDING_ORIGIN}/**`, async (route) => {
    let path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = join(LANDING, ...path.split('/').filter(Boolean));
    if (!existsSync(file)) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: TYPES[extname(file)] ?? 'application/octet-stream',
      body: readFileSync(file),
    });
  });
}

/** The landing's `h1` in a language, from the built HTML (apps/landing, in Astro). */
const landingTitle = (folder: string): string => {
  const html = readFileSync(join(LANDING, folder, 'index.html'), 'utf8');
  // The text, without the tags inside (the highlighted word goes in its own element).
  const title = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1];
  if (title === undefined) throw new Error(`The landing at «/${folder}» has no h1`);
  return title
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
};
const LANDING_URL = 'https://klang.gg';

test('with a browser in Korean, everything comes up in English: the landing, the app and what it creates', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);

  await test.step('the landing: English at `/`, without redirecting, and the `x-default`', async () => {
    const context = await browser.newContext({ locale: 'ko-KR' });
    await serveLanding(context);
    const page = await context.newPage();
    await page.goto(`${LANDING_ORIGIN}/`);
    await expect(languageOf(page)).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(landingTitle(''));
    expect(new URL(page.url()).pathname).toBe('/');
    // The `hreflang` go with production's absolute URL (docs/11-seo.md).
    await expect(page.locator('link[hreflang="x-default"]')).toHaveAttribute(
      'href',
      `${LANDING_URL}/`,
    );
    await expect(page.locator('link[hreflang="es"]')).toHaveAttribute('href', `${LANDING_URL}/es/`);
    await context.close();
  });

  await test.step('the landing, with a browser in Spanish, leads to `/es/`', async () => {
    const context = await browser.newContext({ locale: 'es-ES' });
    await serveLanding(context);
    const page = await context.newPage();
    await page.goto(`${LANDING_ORIGIN}/`);
    await expect(page).toHaveURL(`${LANDING_ORIGIN}/es/`);
    await expect(languageOf(page)).toHaveAttribute('lang', 'es');
    await context.close();
  });

  await test.step('the app, and the guest account it creates: `guest-…`, "Guest"', async () => {
    const context = await browser.newContext({ locale: 'ko-KR' });
    const page = await context.newPage();
    await page.goto('/');
    await expect(languageOf(page)).toHaveAttribute('lang', 'en');
    const enter = page.getByRole('button', {
      name: appText('en', 'auth', 'landing.continueAsGuest'),
    });
    await expect(enter).toBeVisible();
    await sweep(page, 'the welcome screen', []);

    await enter.click();
    await expect
      .poll(async () => (await page.request.get(`${API}/api/v1/users/@me`)).status())
      .toBe(200);
    const me = (await (await page.request.get(`${API}/api/v1/users/@me`)).json()) as {
      username: string;
      displayName: string;
    };
    expect(me.username).toMatch(/^guest-/);
    expect(me.displayName).toBe('Guest');
    await context.close();
  });

  await test.step('a server with a template is born with its channels in English', async () => {
    const ctx = await playwright.request.newContext();
    const kim = await createUser(ctx, 'Kim');
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await ctx.post(`${API}/api/v1/users/@me/claim`, {
      headers: { ...ORIGIN, cookie: kim.cookie },
      data: {
        username: `e2e${suffix}`,
        displayName: 'Kim',
        email: `e2e${suffix}@example.com`,
        password: 'a-long-enough-password',
      },
    });
    const { context, page } = await session(browser, kim, 'ko-KR');
    await page.goto('/');
    await page.getByRole('button', { name: appText('en', 'people', 'rail.addServer') }).click();
    await page
      .getByRole('dialog', { name: appText('en', 'servers', 'createServer.title') })
      .getByText(appText('en', 'servers', 'createServer.templates.friends.title'), {
        exact: true,
      })
      .click();
    // The dialog shows the names in the language they'll be created in.
    const list = page.getByRole('list', {
      name: appText('en', 'servers', 'createServer.channelsCreated'),
    });
    await expect(list).toContainText('plans');
    await expect(list).toContainText('Lounge');
    await page
      .getByRole('button', { name: appText('en', 'servers', 'createServer.create') })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
    await expect(page.getByRole('link', { name: /plans/ }).first()).toBeVisible();
    await expect(page.getByText('Lounge')).toBeVisible();
    await context.close();
  });
});
