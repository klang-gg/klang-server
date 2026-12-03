import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, createUser, signIn } from './utils/users.js';

/**
 * "Klang needs to update" (docs/01, forced update; docs/08): a desktop app
 * below `MIN_DESKTOP_VERSION` gets only that screen, over the whole window, and nothing of the
 * app behind it. The minimum is 0.0.20, so the apps here are 0.0.19 or earlier (blocked) and
 * 0.0.20 or later (not blocked).
 *
 * The desktop is imitated with a fake bridge that records what it's asked for and lets the test
 * send the updater's states: the new one (`window.klangDesktop`) and the old one of the
 * installed 0.0.17-0.0.19 apps (`window.klangEscritorio`, docs/17), which the web judges by its
 * version too. The real updater is tested by apps/desktop/e2e.
 */

interface FakeDesktop {
  /** The version the bridge says. */
  readonly version: string;
  /** The 0.0.17-0.0.19 bridge, in Spanish, instead of the new one. */
  readonly legacy?: boolean;
}

interface Recorded {
  checks: number;
  installs: number;
  loaded: number;
}

async function likeOnDesktop(page: Page, { version, legacy = false }: FakeDesktop): Promise<void> {
  await page.addInitScript(
    ({ version, legacy }) => {
      const w = window as unknown as {
        __recorded: Recorded;
        __sendUpdate: (status: unknown) => void;
        klangDesktop?: unknown;
        klangEscritorio?: unknown;
      };
      const recorded: Recorded = { checks: 0, installs: 0, loaded: 0 };
      w.__recorded = recorded;
      const listeners = new Set<(status: unknown) => void>();
      w.__sendUpdate = (status) => {
        for (const listener of listeners) listener(status);
      };
      const onUpdate = (listener: (status: unknown) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      };
      const noop = (): void => undefined;
      const unsubscribe = () => noop;
      if (legacy) {
        w.klangEscritorio = {
          version,
          sistema: 'windows',
          barraDeTitulo: { alto: 32, controles: 'derecha' }, // spanish-ok: the 0.0.17 desktop bridge
          colorearBarra: noop,
          ponerIdioma: noop, // spanish-ok: the 0.0.17 desktop bridge
          cargada: () => {
            recorded.loaded += 1;
          },
          alPedirPantalla: unsubscribe, // spanish-ok: the 0.0.17 desktop bridge
          elegirPantalla: noop, // spanish-ok: the 0.0.17 desktop bridge
          abrirPermisoDePantalla: noop, // spanish-ok: the 0.0.17 desktop bridge
          teclaDeHablar: noop,
          alTeclaDeHablar: unsubscribe,
          contador: noop,
          enfocar: noop,
          ventanaEnfocada: () => true, // spanish-ok: the 0.0.17 desktop bridge
          arranqueConElSistema: () => Promise.resolve(false),
          ponerArranqueConElSistema: () => Promise.resolve(),
          alActualizacion: onUpdate,
          instalarActualizacion: () => {
            recorded.installs += 1;
          },
          buscarActualizacion: () => {
            // spanish-ok: the 0.0.17 desktop bridge
            recorded.checks += 1;
          },
        };
        return;
      }
      w.klangDesktop = {
        version,
        os: 'windows',
        titleBar: { height: 32, controls: 'right' },
        setTitleBarColors: noop,
        setLanguage: noop,
        loaded: () => {
          recorded.loaded += 1;
        },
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
        onUpdate,
        installUpdate: () => {
          recorded.installs += 1;
        },
        checkForUpdate: () => {
          recorded.checks += 1;
        },
      };
    },
    { version, legacy },
  );
}

const recorded = (page: Page) =>
  page.evaluate(() => (window as unknown as { __recorded: Recorded }).__recorded);

const sendUpdate = (page: Page, status: unknown) =>
  page.evaluate((s) => {
    (window as unknown as { __sendUpdate: (status: unknown) => void }).__sendUpdate(s);
  }, status);

const screen = (page: Page) => page.getByRole('main', { name: 'Klang necesita actualizarse' });

test('an app below the minimum only gets the update screen, without asking the API', async ({
  page,
}) => {
  const apiCalls: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(API)) apiCalls.push(request.url());
  });
  await likeOnDesktop(page, { version: '0.0.19' });
  await page.goto('/messages');

  const main = screen(page);
  await expect(main).toBeVisible();
  await expect(main.getByRole('heading', { name: 'Klang necesita actualizarse' })).toBeFocused();
  await expect(main.getByRole('status')).toHaveText('Buscando la versión nueva…');
  await expect(
    main.getByText('Tienes la versión 0.0.19 y hace falta la 0.0.20 o una posterior.'),
  ).toBeVisible();
  // The title bar strip, to drag the window.
  await expect(page.locator('[data-title-bar]')).toBeVisible();

  // It asked the app to check, and told it that it can take its loading screen away.
  await expect.poll(async () => (await recorded(page)).checks).toBeGreaterThan(0);
  await expect.poll(async () => (await recorded(page)).loaded).toBe(1);

  // Nothing of the app: no sign-in redirect, no rail, no session, no gateway.
  await expect(page).toHaveURL(/\/messages$/);
  await expect(page.getByRole('navigation', { name: 'Servidores' })).toHaveCount(0);
  expect(apiCalls).toEqual([]);

  // Wherever you open it.
  await page.goto('/auth/login');
  await expect(screen(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Entrar' })).toHaveCount(0);
});

test('an app at the minimum or above opens the app as always', async ({ page }) => {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  await signIn(page, ana);

  for (const version of ['0.0.20', '0.0.21']) {
    const tab = await page.context().newPage();
    await likeOnDesktop(tab, { version });
    await tab.goto('/messages');
    await expect(tab.getByRole('navigation', { name: 'Servidores' })).toBeVisible();
    await expect(screen(tab)).toHaveCount(0);
    await tab.close();
  }
});

test('the download shows its percent, and when ready the button installs it', async ({ page }) => {
  await likeOnDesktop(page, { version: '0.0.19' });
  await page.goto('/');
  const main = screen(page);
  await expect(main).toBeVisible();

  await sendUpdate(page, { status: 'downloading', version: '0.0.20', percent: 42 });
  await expect(main.getByRole('status')).toHaveText('Descargando la versión 0.0.20');
  await expect(main.getByText('42 %')).toBeVisible();
  await expect(main.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
  await expect(main.getByRole('button', { name: 'Reiniciar y actualizar' })).toHaveCount(0);

  await sendUpdate(page, { status: 'ready', version: '0.0.20' });
  await expect(main.getByRole('status')).toHaveText('La versión 0.0.20 está lista.');
  const restart = main.getByRole('button', { name: 'Reiniciar y actualizar' });
  await expect(restart).toBeFocused();
  await restart.click();
  expect((await recorded(page)).installs).toBe(1);
});

test('when it cannot update by itself, it leads to downloading the app again', async ({ page }) => {
  await likeOnDesktop(page, { version: '0.0.19' });
  await page.goto('/');
  const main = screen(page);
  await expect(main).toBeVisible();
  await expect.poll(async () => (await recorded(page)).checks).toBeGreaterThan(0);
  const checksBefore = (await recorded(page)).checks;

  await sendUpdate(page, { status: 'error' });
  await expect(main.getByRole('status')).toHaveText(
    'No se ha podido actualizar sola. Descarga la app otra vez e instálala encima.',
  );
  const download = main.getByRole('link', { name: 'Descargar Klang' });
  await expect(download).toHaveAttribute('href', /\/es\/download\/$/);
  await expect(download).toHaveAttribute('target', '_blank');
  await expect(download).toBeFocused();

  // "Try again" asks the app again.
  await main.getByRole('button', { name: 'Reintentar' }).click();
  await expect.poll(async () => (await recorded(page)).checks).toBeGreaterThan(checksBefore);
  await sendUpdate(page, { status: 'checking' });
  await expect(main.getByRole('status')).toHaveText('Buscando la versión nueva…');

  // "Up to date" below the minimum: the updater won't move it, so the same way out.
  await sendUpdate(page, { status: 'up-to-date' });
  await expect(main.getByRole('link', { name: 'Descargar Klang' })).toBeVisible();
});

test('the old bridge of the 0.0.17-0.0.19 apps is judged by its version too', async ({ page }) => {
  await likeOnDesktop(page, { version: '0.0.17', legacy: true });
  await page.goto('/');
  const main = screen(page);
  await expect(main).toBeVisible();
  await expect.poll(async () => (await recorded(page)).checks).toBeGreaterThan(0);

  // Its states arrive in Spanish, and are understood.
  await sendUpdate(page, { estado: 'descargando', version: '0.0.20', porcentaje: 42 }); // spanish-ok: the 0.0.17 desktop bridge
  await expect(main.getByText('42 %')).toBeVisible();
  await sendUpdate(page, { estado: 'lista', version: '0.0.20' }); // spanish-ok: the 0.0.17 desktop bridge
  await main.getByRole('button', { name: 'Reiniciar y actualizar' }).click();
  expect((await recorded(page)).installs).toBe(1);

  // The last app with that bridge, 0.0.19, is blocked too.
  const tab = await page.context().newPage();
  await likeOnDesktop(tab, { version: '0.0.19', legacy: true });
  await tab.goto('/messages');
  await expect(screen(tab)).toBeVisible();
  await expect(
    screen(tab).getByText('Tienes la versión 0.0.19 y hace falta la 0.0.20 o una posterior.'),
  ).toBeVisible();
});
