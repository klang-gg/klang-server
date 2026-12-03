import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  EPOCH,
  DASHBOARD_TEMPLATES,
  DEFAULT_RANGE,
  MIN_WIDGET_SIZE,
  templateWidgets,
  type Widget,
} from '@klang/shared';

import { sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Server stats end to end (docs/00; docs/02, stats): you enter from the server menu,
 * the shared "Overview" shows the messages just written, a dashboard of your own is created, a
 * widget is added to it, moved and resized, another admin sees the shared one and not the
 * personal one, and whoever lacks the permission doesn't see "Insights".
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
// VIEW_GUILD_INSIGHTS (bit 19) and MANAGE_GUILD (bit 25).
const VIEW = (1n << 19n).toString();
const VIEW_AND_MANAGE = ((1n << 19n) | (1n << 25n)).toString();

async function registered(name: string): Promise<TestUser> {
  const ctx = await apiRequest.newContext();
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  return { ...user, username: `e2e${suffix}` };
}

async function callAs<T>(user: TestUser, method: string, path: string, data?: unknown): Promise<T> {
  const ctx = await apiRequest.newContext();
  const r = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  expect(r.ok(), `${method} ${path}: ${String(r.status())}`).toBe(true);
  const text = await r.text();
  return (text === '' ? null : JSON.parse(text)) as T;
}

/** What the API flushes on its own every minute, right now (the `stats flush` command). */
function flush(): void {
  execSync('pnpm --filter @klang/api stats flush', { cwd: ROOT, stdio: 'ignore' });
}

/** A number widget's value, by its title. */
function numberOf(page: Page, title: string) {
  return page.getByRole('region', { name: title, exact: true }).locator('p').first();
}

/** A number widget at that spot. */
function numberWidget(id: string, metric: Widget['metric'], x: number, y: number): Widget {
  return {
    id,
    type: 'number',
    metric,
    groupBy: 'none',
    breakdown: null,
    filters: {},
    limit: 10,
    range: null,
    title: null,
    layout: { x, y, w: 3, h: 2 },
  };
}

/** One after another, left to right and going down when they don't fit. */
function placeInRow(pieces: { widget: Widget; w: number; h: number }[]): Widget[] {
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  return pieces.map(({ widget, w, h }) => {
    if (x + w > 12) {
      x = 0;
      y += rowHeight;
      rowHeight = 0;
    }
    const placed = { ...widget, layout: { x, y, w, h } };
    x += w;
    rowHeight = Math.max(rowHeight, h);
    return placed;
  });
}

test.describe('server stats', () => {
  let owner: TestUser;
  let ana: TestUser;
  let luis: TestUser;
  let server: string;
  let name: string;

  /** A dashboard of yours with these widgets, through the API. Returns its id. */
  async function ownDashboard(dashboardName: string, widgets: Widget[]): Promise<string> {
    const created = await callAs<{ id: string }>(
      owner,
      'POST',
      `/api/v1/guilds/${server}/stats/dashboards`,
      { shared: false, name: dashboardName, widgets, range: DEFAULT_RANGE, compare: false },
    );
    return created.id;
  }

  test.beforeAll(async () => {
    [owner, ana, luis] = await Promise.all([
      registered('Dueña'),
      registered('Ana'),
      registered('Luis'),
    ]);
    name = `Stats ${Date.now().toString(36)}`;
    const created = await callAs<{
      id: string;
      channels: { id: string; type: string }[];
    }>(owner, 'POST', '/api/v1/guilds', { name });
    server = created.id;
    const general = created.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await callAs<{ code: string }>(
      owner,
      'POST',
      `/api/v1/channels/${general}/invites`,
      {},
    );
    await callAs(ana, 'POST', `/api/v1/invites/${invite.code}`);
    await callAs(luis, 'POST', `/api/v1/invites/${invite.code}`);
    // Ana administers: she sees the stats and manages the server.
    const role = await callAs<{ id: string }>(owner, 'POST', `/api/v1/guilds/${server}/roles`, {
      name: 'Admin',
      permissions: VIEW_AND_MANAGE,
    });
    await callAs(owner, 'PUT', `/api/v1/guilds/${server}/members/${ana.id}/roles/${role.id}`);
    for (const text of ['hola', 'qué tal', 'buenas']) {
      await callAs(owner, 'POST', `/api/v1/channels/${general}/messages`, { content: text });
    }
    expect(VIEW).toBe('524288');
  });

  test('from the server menu, the "Overview" with today\'s messages', async ({ page }) => {
    await signIn(page, owner);
    await page.goto(`/servers/${server}`);
    await page.getByRole('button', { name }).click();
    await page.getByRole('menuitem', { name: 'Estadísticas' }).click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server}/stats`));

    const column = page.getByRole('navigation', { name: 'Estadísticas' });
    await expect(column.getByRole('link', { name: 'Resumen' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Resumen' })).toBeVisible();

    // What was just written shows as soon as it's flushed (the API does it every minute).
    await expect
      .poll(
        async () => {
          flush();
          await page.getByRole('button', { name: 'Actualizar ahora' }).click();
          await page.waitForTimeout(300);
          return numberOf(page, 'Mensajes').textContent();
        },
        { timeout: 30_000, intervals: [500, 1000, 2000] },
      )
      .toBe('3');
  });

  test('a dashboard of your own: add a widget, move it and resize it', async ({ page }) => {
    await signIn(page, owner);
    await page.goto(`/servers/${server}/stats`);
    await page.getByRole('button', { name: 'Crear un panel tuyo' }).click();
    const dialog = page.getByRole('dialog', { name: 'Crear un panel' });
    await dialog.getByLabel('Nombre').fill('Lo mío');
    await dialog.getByRole('radio', { name: /En blanco/ }).click();
    await dialog.getByRole('radio', { name: /Solo tú/ }).click();
    await dialog.getByRole('button', { name: 'Crear el panel' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Lo mío' })).toBeVisible();
    await expect(page.getByText('Este panel está vacío')).toBeVisible();

    // Add: "Messages" as a number.
    await page.getByRole('button', { name: 'Añadir un widget' }).click();
    const editor = page.getByRole('dialog', { name: 'Añadir un widget' });
    await editor.locator('[data-metric="messages"]').click();
    await editor.getByRole('radio', { name: 'Número' }).click();
    await expect(
      editor.getByRole('region', { name: 'Vista previa' }).getByText('3', { exact: true }),
    ).toBeVisible();
    await editor.getByRole('button', { name: 'Añadir al panel' }).click();

    const widget = page.locator('[data-widget]').first();
    await expect(widget).toBeVisible();
    const before = await widget.boundingBox();

    // Move it by dragging the header: three columns to the right.
    const header = widget.locator('header');
    const box = await header.boundingBox();
    if (!box || !before) throw new Error('no box');
    await page.mouse.move(box.x + 40, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 40 + before.width * 1.1, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(async () => (await widget.boundingBox())?.x ?? 0)
      .toBeGreaterThan(before.x + before.width / 2);

    // And larger with the keyboard (Shift + →).
    await widget.focus();
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowDown');
    await expect
      .poll(async () => (await widget.boundingBox())?.width ?? 0)
      .toBeGreaterThan(before.width);

    await page.getByRole('button', { name: 'Guardar el panel' }).click();
    await expect(page.getByText('Panel guardado')).toBeVisible();

    // It's saved: the API returns it with its new spot and size.
    const dashboards = await callAs<{
      mine: { name: string; widgets: { layout: { x: number; w: number; h: number } }[] }[];
    }>(owner, 'GET', `/api/v1/guilds/${server}/stats/dashboards`);
    const mine = dashboards.mine.find((p) => p.name === 'Lo mío');
    expect(mine?.widgets[0]?.layout).toEqual({ x: 3, y: 0, w: 4, h: 3 });
  });

  test("while editing, a widget's buttons do their thing and don't drag it", async ({ page }) => {
    const dashboard = await ownDashboard('Botones', [numberWidget('aaaaaa', 'messages', 0, 0)]);
    await signIn(page, owner);
    await page.goto(`/servers/${server}/stats?panel=%22${dashboard}%22`);
    await page.getByRole('button', { name: 'Editar', exact: true }).click();
    const widgets = page.locator('[data-widget]');
    await expect(widgets).toHaveCount(1);
    const before = await widgets.first().boundingBox();
    const options = page.getByRole('button', { name: 'Opciones de «Mensajes»' });

    // Duplicate, from the "⋯": another one shows up, and the first hasn't moved.
    await widgets.first().hover();
    await options.first().click();
    await page.getByRole('menuitem', { name: 'Duplicar' }).click();
    await expect(widgets).toHaveCount(2);
    expect(await widgets.first().boundingBox()).toEqual(before);
    await expect(page.locator('[data-ghost-slot]')).toHaveCount(0);

    // Remove the second.
    await widgets.nth(1).hover();
    await options.nth(1).click();
    await page.getByRole('menuitem', { name: 'Quitar del panel' }).click();
    await expect(widgets).toHaveCount(1);

    // Edit: with the pencil that shows on hover and with the menu, it opens the editor.
    const editor = page.getByRole('dialog', { name: 'Editar el widget' });
    await widgets.first().hover();
    await widgets.first().getByRole('button', { name: 'Editar el widget' }).click();
    await expect(editor).toBeVisible();
    await editor.getByRole('button', { name: 'Cancelar' }).click();
    await expect(editor).toHaveCount(0);
    await widgets.first().hover();
    await options.click();
    await page.getByRole('menuitem', { name: 'Editar el widget' }).click();
    await expect(editor).toBeVisible();
    await editor.getByRole('button', { name: 'Cancelar' }).click();
    await expect(editor).toHaveCount(0);

    // Download, also while editing.
    await widgets.first().hover();
    await options.click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Descargar en CSV' }).click();
    expect((await download).suggestedFilename()).toMatch(/\.csv$/);
    expect(await widgets.first().boundingBox()).toEqual(before);
  });

  test('dragging one over another moves it aside live, and the new order is saved', async ({
    page,
  }) => {
    const dashboard = await ownDashboard('Arrastrar', [
      numberWidget('uno111', 'messages', 0, 0),
      numberWidget('dos222', 'member_joins', 3, 0),
    ]);
    await signIn(page, owner);
    await page.goto(`/servers/${server}/stats?panel=%22${dashboard}%22`);
    await page.getByRole('button', { name: 'Editar', exact: true }).click();
    const first = page.locator('[data-widget="uno111"]');
    const second = page.locator('[data-widget="dos222"]');
    const ghost = page.locator('[data-ghost-slot]');
    const firstBox = await first.boundingBox();
    const secondBox = await second.boundingBox();
    if (!firstBox || !secondBox) throw new Error('no box');

    // It's grabbed by the header and taken over the second.
    const handle = { x: firstBox.x + 24, y: firstBox.y + 20 };
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(handle.x + 2, handle.y);
    // Below the threshold, nothing yet.
    await expect(ghost).toHaveCount(0);
    await page.mouse.move(handle.x + (secondBox.x - firstBox.x), handle.y, { steps: 10 });
    // With the pointer still pressed: the ghost is there and the other has already moved aside.
    await expect(ghost).toBeVisible();
    await expect
      .poll(async () => (await second.boundingBox())?.x ?? 0)
      .toBeLessThan(secondBox.x - 20);
    await page.mouse.up();
    await expect(ghost).toHaveCount(0);
    await expect
      .poll(async () => Math.round((await first.boundingBox())?.x ?? 0))
      .toBe(Math.round(secondBox.x));

    // Escape halfway through a drag puts everything back in place.
    const now = await first.boundingBox();
    if (!now) throw new Error('no box');
    await page.mouse.move(now.x + 24, now.y + 20);
    await page.mouse.down();
    await page.mouse.move(now.x - 200, now.y + 20, { steps: 8 });
    await expect(ghost).toBeVisible();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(ghost).toHaveCount(0);
    await expect
      .poll(async () => Math.round((await first.boundingBox())?.x ?? 0))
      .toBe(Math.round(now.x));
    // Escape hasn't left edit mode.
    await page.getByRole('button', { name: 'Guardar el panel' }).click();
    await expect(page.getByText('Panel guardado')).toBeVisible();

    await page.reload();
    await expect
      .poll(async () => {
        const a = await first.boundingBox();
        const b = await second.boundingBox();
        return a && b ? a.x > b.x : null;
      })
      .toBe(true);
    const dashboards = await callAs<{
      mine: { id: string; widgets: { id: string; layout: { x: number; y: number } }[] }[];
    }>(owner, 'GET', `/api/v1/guilds/${server}/stats/dashboards`);
    const saved = dashboards.mine.find((p) => p.id === dashboard);
    expect(saved?.widgets.map((w) => [w.id, w.layout.x, w.layout.y])).toEqual([
      ['dos222', 0, 0],
      ['uno111', 3, 0],
    ]);
  });

  test('resizing by the corner pushes the one below away and is saved', async ({ page }) => {
    const dashboard = await ownDashboard('Tamaño', [
      numberWidget('tam111', 'messages', 0, 0),
      numberWidget('tam222', 'member_joins', 0, 2),
    ]);
    await signIn(page, owner);
    await page.goto(`/servers/${server}/stats?panel=%22${dashboard}%22`);
    await page.getByRole('button', { name: 'Editar', exact: true }).click();
    const first = page.locator('[data-widget="tam111"]');
    const second = page.locator('[data-widget="tam222"]');
    const box = await first.boundingBox();
    const secondBox = await second.boundingBox();
    if (!box || !secondBox) throw new Error('no box');
    const column = box.width / 3;
    const corner = { x: box.x + box.width - 4, y: box.y + box.height - 4 };
    await page.mouse.move(corner.x, corner.y);
    await page.mouse.down();
    await page.mouse.move(corner.x + column * 1.2, corner.y + 84, { steps: 10 });
    await expect(page.locator('[data-ghost-slot]')).toBeVisible();
    // The one below goes down meanwhile.
    await expect
      .poll(async () => (await second.boundingBox())?.y ?? 0)
      .toBeGreaterThan(secondBox.y + 40);
    await page.mouse.up();
    await expect
      .poll(async () => (await first.boundingBox())?.width ?? 0)
      .toBeGreaterThan(box.width + column * 0.8);
    await page.getByRole('button', { name: 'Guardar el panel' }).click();
    await expect(page.getByText('Panel guardado')).toBeVisible();
    const dashboards = await callAs<{
      mine: { id: string; widgets: { id: string; layout: unknown }[] }[];
    }>(owner, 'GET', `/api/v1/guilds/${server}/stats/dashboards`);
    const saved = dashboards.mine.find((p) => p.id === dashboard);
    expect(saved?.widgets.find((w) => w.id === 'tam111')?.layout).toEqual({
      x: 0,
      y: 0,
      w: 4,
      h: 3,
    });
    expect(saved?.widgets.find((w) => w.id === 'tam222')?.layout).toEqual({
      x: 0,
      y: 3,
      w: 3,
      h: 2,
    });
  });

  test('no widget overflows, neither at its minimum size nor at the usual one', async ({
    page,
  }) => {
    // One of each type, taken from the templates.
    const oneOfEach = new Map<string, Widget>();
    for (const template of DASHBOARD_TEMPLATES) {
      for (const widget of templateWidgets(template)) {
        if (!oneOfEach.has(widget.type)) oneOfEach.set(widget.type, widget);
      }
    }
    expect(oneOfEach.size).toBe(9);
    const minimums = placeInRow(
      [...oneOfEach.values()].map((w) => ({ widget: w, ...MIN_WIDGET_SIZE[w.type] })),
    );
    const usual = placeInRow(
      [...oneOfEach.values()].map((w) => ({ widget: w, w: w.layout.w, h: w.layout.h })),
    );
    await signIn(page, owner);
    for (const [dashboardName, widgets] of [
      ['Mínimos', minimums],
      ['De siempre', usual],
    ] as const) {
      const dashboard = await ownDashboard(dashboardName, widgets);
      await page.goto(`/servers/${server}/stats?panel=%22${dashboard}%22`);
      await expect(page.getByRole('heading', { level: 1, name: dashboardName })).toBeVisible();
      await expect(page.locator('[data-widget]')).toHaveCount(9);
      // They must be painted (no skeletons) before measuring.
      await expect(page.locator('[data-widget-body] .animate-pulse')).toHaveCount(0);
      const overflowing = await page.locator('[data-widget-body]').evaluateAll((bodies) =>
        bodies.flatMap((body) => {
          const section = body.closest('[data-widget]');
          const overflows =
            body.scrollHeight > body.clientHeight + 1 ||
            body.scrollWidth > body.clientWidth + 1 ||
            (section !== null && section.scrollHeight > section.clientHeight + 1);
          return overflows ? [section?.getAttribute('aria-label') ?? '?'] : [];
        }),
      );
      expect(overflowing, dashboardName).toEqual([]);
    }
  });

  test("another admin sees the shared one and nobody's personal one", async ({ page }) => {
    await signIn(page, ana);
    await page.goto(`/servers/${server}/stats`);
    const column = page.getByRole('navigation', { name: 'Estadísticas' });
    await expect(column.getByRole('link', { name: 'Resumen' })).toBeVisible();
    await expect(column.getByRole('link', { name: 'Lo mío' })).toHaveCount(0);
    // She manages the server: she can create shared ones.
    await expect(page.getByRole('button', { name: 'Crear un panel compartido' })).toBeVisible();
  });

  test('without the permission "Insights" doesn\'t show and it can\'t be entered', async ({
    page,
  }) => {
    await signIn(page, luis);
    await page.goto(`/servers/${server}`);
    await page.getByRole('button', { name }).click();
    await expect(
      page
        .getByRole('menuitem', { name: 'Ajustes del servidor' })
        .or(page.getByRole('menuitem').first()),
    ).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Estadísticas' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Not in the rail's right click either.
    await page
      .getByRole('navigation', { name: 'Servidores' })
      .getByRole('link', { name })
      .click({ button: 'right' });
    await expect(page.getByRole('menuitem').first()).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Estadísticas' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.goto(`/servers/${server}/stats`);
    await expect(page.getByText('No puedes ver las estadísticas de este servidor')).toBeVisible();
  });
});

test.describe('what came before the stats', () => {
  test('a server with earlier messages shows them when opening the stats for the first time', async ({
    page,
  }) => {
    const owner = await registered('Con historia');
    const name = `Historia ${Date.now().toString(36)}`;
    const created = await callAs<{ id: string; channels: { id: string; type: string }[] }>(
      owner,
      'POST',
      '/api/v1/guilds',
      { name },
    );
    const general = created.channels.find((c) => c.type === 'text')?.id ?? '';
    // Four messages from yesterday, written before there were stats: they don't go through
    // the counter. The id carries its instant (docs/02, IDs), with the tests' worker 31.
    sql(`
      insert into messages (id, channel_id, guild_id, author_id, content)
      select (((extract(epoch from date_trunc('day', now() at time zone 'UTC') - interval '14 hours') * 1000)::bigint
               + n * 1000 + ${String(Math.floor(Math.random() * 3_000_000))} - ${String(EPOCH)}) << 22) | (31 << 17) | (31 << 12) | n,
             ${general}, ${created.id}, ${owner.id}, 'de ayer ' || n
      from generate_series(1, 4) as n;
    `);

    await signIn(page, owner);
    await page.goto(`/servers/${created.id}/stats`);
    await expect(page.getByRole('heading', { level: 1, name: 'Resumen' })).toBeVisible();
    // Without running anything by hand or pressing "Update now": the API counts them on
    // its own and the view refreshes when it's done.
    await expect(numberOf(page, 'Mensajes')).toHaveText('4', { timeout: 20_000 });
    await expect(page.getByText('Calculando lo de antes…')).toHaveCount(0);
    expect(
      sql(`select backfilled_at is not null from stats_guilds where guild_id = ${created.id}`),
    ).toBe('t');
  });
});
