import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * Voice end to end: two browsers, real LiveKit and a fake microphone that sounds non-stop, so
 * even who's speaking can be checked.
 */
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
    ],
  },
  permissions: ['microphone'],
});

test("joining a voice channel: it's seen, who's speaking is heard, muting and leaving", async ({
  browser,
}) => {
  test.setTimeout(90_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ca.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const luis = await createUser(cb, 'Luis');
  // The fake microphone is noise, not a voice: without turning off noise suppression, RNNoise
  // would erase it and nobody would "speak". It's turned on mid-test, on purpose.
  for (const [ctx, person] of [
    [ca, ana],
    [cb, luis],
  ] as const) {
    await ctx.patch(`${API}/api/v1/users/@me/settings`, {
      headers: { ...ORIGIN, cookie: person.cookie },
      data: { noiseSuppression: false },
    });
  }

  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Con voz' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);

  const anaContext = await browser.newContext({ permissions: ['microphone'] });
  // The sounds played on Ana's page. They're prerendered (lib/synthesis.ts): each one is
  // recognised by its buffer's length, in tenths of a second.
  await anaContext.addInitScript(() => {
    const notes: number[] = [];
    (window as unknown as { __notes: number[] }).__notes = notes;
    // `start` is spied through the prototype: that way each sound is seen without touching the
    // app.
    const original = Object.getOwnPropertyDescriptor(AudioBufferSourceNode.prototype, 'start');
    Object.defineProperty(AudioBufferSourceNode.prototype, 'start', {
      value: function (this: AudioBufferSourceNode, ...args: number[]) {
        notes.push(Math.round((this.buffer?.duration ?? 0) * 10) / 10);
        (original?.value as (this: AudioBufferSourceNode, ...args: number[]) => void).apply(
          this,
          args,
        );
      },
    });
  });
  const luisContext = await browser.newContext({ permissions: ['microphone'] });
  const anaPage = await anaContext.newPage();
  const luisPage = await luisContext.newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/servers/${server.id}/${general}`);
  await luisPage.goto(`/servers/${server.id}/${general}`);

  const anaNotes = () =>
    anaPage.evaluate(() => (window as unknown as { __notes: number[] }).__notes);

  const inCharla = (page: typeof anaPage) =>
    page.getByRole('list', { name: 'En Charla' }).getByRole('listitem');

  await test.step('Ana joins and Luis sees her in the channel without having joined', async () => {
    await anaPage.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(anaPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    await expect(inCharla(luisPage)).toHaveText([/Ana$/]);
  });

  await test.step('Luis joins, and each one is seen speaking by the other', async () => {
    await luisPage.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(luisPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    await expect(inCharla(anaPage)).toHaveCount(2);

    // Ana has heard her own join and Luis's (D → A, the join sound: 1.1 s, twice).
    await expect.poll(async () => (await anaNotes()).filter((n) => n === 1.1).length).toBe(2);
    // And next to the channel it shows since when there are people.
    await expect(luisPage.getByLabel(/^Con gente desde hace/)).toBeVisible();

    // The fake microphone sounds non-stop: the SFU has to mark Ana as speaking.
    await expect(inCharla(luisPage).filter({ hasText: 'Ana' })).toHaveAttribute(
      'data-speaking',
      'yes',
      { timeout: 15_000 },
    );
  });

  await test.step('Ana turns on noise suppression mid-call, without leaving', async () => {
    // The button shows whether RNNoise is really on the published track, not just requested.
    // That the filter cleans the noise is measured by the microphone test, which is
    // deterministic; here, with the SFU's "speaking" threshold, the residue made it depend on
    // chance.
    await anaPage.getByRole('button', { name: 'Supresión de ruido desactivada' }).click();
    await expect(
      anaPage.getByRole('button', { name: 'Supresión de ruido activada' }),
    ).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
  });

  await test.step('and turns it off again, without leaving and without errors', async () => {
    await anaPage.getByRole('button', { name: 'Supresión de ruido activada' }).click();
    await expect(
      anaPage.getByRole('button', { name: 'Supresión de ruido desactivada' }),
    ).toHaveAttribute('aria-pressed', 'false', { timeout: 10_000 });
    await expect(anaPage.getByText('No se ha podido cambiar el micrófono.')).toBeHidden();
  });

  await test.step('clicking someone opens their profile; right click, their volume, without moving the channel', async () => {
    const luisForAna = inCharla(anaPage).filter({ hasText: 'Luis' }).getByRole('button');

    await luisForAna.click();
    await expect(anaPage.getByRole('dialog').getByRole('heading', { name: 'Luis' })).toBeVisible();
    await anaPage.keyboard.press('Escape');

    // Ana is the owner: she can reorder channels. Moving the volume with the mouse can't drag
    // the channel underneath.
    const channels = anaPage.getByRole('navigation', { name: 'Canales de Con voz' });
    const countBefore = await channels.getByRole('button', { name: /canal de voz/ }).count();
    await luisForAna.click({ button: 'right' });
    const slider = anaPage.getByRole('slider', { name: /Volumen de Luis/ });
    const box = await slider.boundingBox();
    if (!box) throw new Error('The slider has no box.');
    await anaPage.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
    await anaPage.mouse.down();
    // Down to near the start: the slider reaches 500 % (volume.spec.ts).
    await anaPage.mouse.move(box.x + box.width * 0.08, box.y + box.height / 2, { steps: 8 });
    await anaPage.mouse.up();
    expect(Number(await slider.inputValue())).toBeLessThan(60);
    await anaPage.keyboard.press('Escape');
    await expect(channels.getByRole('button', { name: /Mover/, pressed: true })).toHaveCount(0);
    await expect(channels.getByRole('button', { name: /canal de voz/ })).toHaveCount(countBefore);
  });

  await test.step('on reload, Ana rejoins the channel on her own', async () => {
    await anaPage.reload();
    await expect(anaPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    await expect(inCharla(luisPage)).toHaveCount(2);
  });

  await test.step('Ana mutes: Luis gets the icon and stops seeing her speak', async () => {
    await anaPage.getByRole('button', { name: 'Silenciar el micrófono' }).click();
    const anaRow = inCharla(luisPage).filter({ hasText: 'Ana' });
    await expect(anaRow.getByLabel('Silenciado')).toBeVisible();
    // And she has heard the mute sound (A → F♯, the shortest: 0.7 s).
    await expect.poll(() => anaNotes()).toContain(0.7);
    await expect(anaRow).not.toHaveAttribute('data-speaking');
  });

  await test.step('Ana leaves and disappears for Luis', async () => {
    await anaPage.getByRole('button', { name: 'Salir de la voz' }).click();
    await expect(inCharla(luisPage)).toHaveText([/Luis$/]);
    await expect(anaPage.getByText('Voz conectada')).toBeHidden();
  });

  // So the next test doesn't start with Ana's microphone muted.
  await anaPage.evaluate(() => {
    localStorage.removeItem('klang:voice:muted');
  });
});

test('testing the microphone: it goes through RNNoise like the call, and the processing is saved', async ({
  page,
}) => {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  await signIn(page, ana);
  await page.goto('/messages');

  await page.getByRole('button', { name: 'Ajustes' }).click();
  await page.getByRole('tab', { name: 'Voz' }).click();
  await page.getByRole('button', { name: 'Probar el micrófono' }).click();

  // The fake noise sounds non-stop. With suppression (RNNoise, on by default) it almost
  // disappears; without it, the bar fills up. The difference is the proof that what's heard
  // when testing goes through the same filter as the call.
  const bar = page.getByTestId('nivel-del-microfono');
  const level = () => bar.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  // RNNoise takes a moment to load the first time (its WebAssembly): the test waits for the
  // level to drop, not a fixed time. The noise comes in at about -23 dB (bar ~0.6); with the
  // filter, well below.
  await expect.poll(level, { timeout: 10_000 }).toBeLessThan(0.4);

  await page.getByRole('switch', { name: 'Supresión de ruido' }).click();
  await expect.poll(level, { timeout: 10_000 }).toBeGreaterThan(0.5);

  // Turning off echo cancellation is remembered in this browser.
  await page.getByRole('switch', { name: 'Cancelación de eco' }).click();
  await expect(page.getByRole('switch', { name: 'Cancelación de eco' })).not.toBeChecked();
  expect(await page.evaluate(() => localStorage.getItem('klang:voice:echo-cancellation'))).toBe(
    '0',
  );
});

/**
 * Screen sharing: watching it is optional, the plan's limit is set by the server, and on
 * stopping it disappears. Chromium provides a fake screen (with
 * `--use-fake-ui-for-media-stream` the picker accepts itself).
 */
test('screen sharing: it shows on opening it, and the free plan allows two per channel', async ({
  browser,
}) => {
  test.setTimeout(120_000);

  const contexts = await Promise.all([1, 2, 3].map(() => apiRequest.newContext()));
  const [ca, cb, cc] = contexts as [APIRequestContext, APIRequestContext, APIRequestContext];
  const ana = await createUser(ca, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ca.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const luis = await createUser(cb, 'Luis');
  const eva = await createUser(cc, 'Eva');

  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Con pantallas' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);
  await callApi(cc, eva, 'POST', `/api/v1/invites/${code}`);

  const pages = [];
  for (const person of [ana, luis, eva]) {
    const context = await browser.newContext({ permissions: ['microphone'] });
    const page = await context.newPage();
    await signIn(page, person);
    await page.goto(`/servers/${server.id}/${general}`);
    await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    pages.push(page);
  }
  const [anaPage, luisPage, evaPage] = pages as [
    (typeof pages)[number],
    (typeof pages)[number],
    (typeof pages)[number],
  ];

  await test.step('Ana shares and Luis gets "Live"', async () => {
    await anaPage.getByRole('button', { name: 'Compartir pantalla' }).click();
    await expect(anaPage.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(luisPage.getByRole('button', { name: 'Ver la pantalla de Ana' })).toBeVisible();
    // Its name starts with the word on screen (WCAG 2.5.3, label in name).
    await expect(
      luisPage.getByRole('button', { name: 'En directo, Ver la pantalla de Ana', exact: true }),
    ).toBeVisible();
  });

  await test.step('Luis opens it: the picture shows; on closing it, it stops being received', async () => {
    await luisPage.getByRole('button', { name: 'Ver la pantalla de Ana' }).click();
    const viewer = luisPage.getByRole('region', { name: 'Pantalla de Ana' });
    await expect
      .poll(() => viewer.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), {
        timeout: 15_000,
      })
      .toBeGreaterThan(0);

    // Its sound has its own volume, and the browser doesn't draw its picture-in-picture button
    // on top (ours is already there).
    await expect(viewer.getByRole('slider', { name: 'Volumen de la pantalla' })).toBeVisible();
    await expect(viewer.locator('video')).toHaveAttribute('disablepictureinpicture', '');
    await expect(anaPage.getByText(/sin sonido/)).toBeHidden();
    // Full screen: the same button goes in and out.
    await viewer.getByRole('button', { name: 'Pantalla completa' }).click();
    await viewer.getByRole('button', { name: 'Salir de pantalla completa' }).click();
    await expect(viewer.getByRole('button', { name: 'Pantalla completa' })).toBeVisible();

    // Minimised it stays there while Luis goes to talk in private.
    await viewer.getByRole('button', { name: 'Minimizar' }).click();
    await luisPage.getByRole('link', { name: 'Mensajes directos' }).click();
    await expect(luisPage).toHaveURL(/\/messages/);
    await expect(viewer).toBeVisible();
    await expect
      .poll(() => viewer.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth))
      .toBeGreaterThan(0);

    // The little window is dragged and snaps to the nearest corner: from top right to bottom
    // left.
    const before = await viewer.boundingBox();
    if (!before) throw new Error('The little window has no box.');
    await luisPage.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await luisPage.mouse.down();
    await luisPage.mouse.move(420, 650, { steps: 10 });
    await luisPage.mouse.up();
    await expect
      .poll(async () => {
        const after = await viewer.boundingBox();
        return after ? after.x < before.x && after.y > before.y : false;
      })
      .toBe(true);
    await viewer.hover();
    await viewer.getByRole('button', { name: 'Ampliar' }).click();
    await expect(viewer.getByRole('button', { name: 'Minimizar' })).toBeVisible();
    await viewer.getByRole('button', { name: 'Cerrar la pantalla' }).click();
    await expect(viewer).toBeHidden();
  });

  await test.step('with two screens, the server says no to the third', async () => {
    await luisPage.getByRole('button', { name: 'Compartir pantalla' }).click();
    await expect(luisPage.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible(
      { timeout: 10_000 },
    );

    await evaPage.getByRole('button', { name: 'Compartir pantalla' }).click();
    await expect(evaPage.getByText(/ya hay 2 pantallas compartidas/)).toBeVisible();
    await expect(evaPage.getByRole('button', { name: 'Compartir pantalla' })).toBeVisible();
  });

  await test.step('Ana stops, and is no longer shown live', async () => {
    await anaPage.getByRole('button', { name: 'Dejar de compartir pantalla' }).click();
    await expect(evaPage.getByRole('button', { name: 'Ver la pantalla de Ana' })).toBeHidden();
    // And now there's room for Eva.
    await evaPage.getByRole('button', { name: 'Compartir pantalla' }).click();
    await expect(evaPage.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
      timeout: 10_000,
    });
  });
});

/**
 * System sound on Windows (docs/05, system audio): it's requested without voice
 * processing and with `restrictOwnAudio` (process loopback, which doesn't fail with a 7.1
 * output and leaves out the call's voices), and if it still doesn't start, it's shared
 * without sound and the reason is shown. The browser is simulated to give exactly the error of
 * the 7.1 output's loopback.
 */
test("if the screen's sound doesn't start, it's shared without it and a notice shows", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const server = await callApi(ctx, ana, 'POST', '/api/v1/guilds', { name: 'Sonido' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ctx, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });

  const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  // What Windows gives when the system sound doesn't start.
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    const log: unknown[] = [];
    (window as unknown as { __requests: unknown[] }).__requests = log;
    navigator.mediaDevices.getDisplayMedia = (options?: DisplayMediaStreamOptions) => {
      log.push(options?.audio);
      if (options?.audio) {
        return Promise.reject(new DOMException('Could not start audio source', 'NotReadableError'));
      }
      return original(options);
    };
  });
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'Compartir pantalla' }).click();

  await expect(page.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByText(/Se comparte la pantalla sin sonido/)).toBeVisible();
  const requests = await page.evaluate(
    () => (window as unknown as { __requests: unknown[] }).__requests,
  );
  // First with sound, without voice processing and without what plays in the browser; then
  // without sound.
  expect(requests[0]).toMatchObject({
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    restrictOwnAudio: true,
  });
  expect(requests[1]).toBe(false);
});

/**
 * On macOS, without the "System Audio Recording" permission, the sound track arrives
 * already ended and without an error (docs/05): the picture is shared, the sound isn't
 * published and a notice shows. The browser is simulated to give a track like that.
 */
test("if the sound track arrives ended, it's shared without it and a notice shows", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const server = await callApi(ctx, ana, 'POST', '/api/v1/guilds', { name: 'Sonido' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ctx, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });

  const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async (options?: DisplayMediaStreamOptions) => {
      const picture = await original({ video: true });
      if (!options?.audio) return picture;
      const sound = new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0];
      sound?.stop();
      return new MediaStream([...picture.getVideoTracks(), ...(sound ? [sound] : [])]);
    };
  });
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'Compartir pantalla' }).click();
  await expect(page.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByText(/Se comparte la pantalla sin sonido/)).toBeVisible();
});

test("with a Bluetooth headset's microphone, Settings warns about what happens", async ({
  page,
}) => {
  // That's how Windows names a Bluetooth headset's microphone in hands-free mode.
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    navigator.mediaDevices.enumerateDevices = async () => [
      {
        deviceId: 'default',
        groupId: 'bt',
        kind: 'audioinput',
        label: 'Predeterminado - Micrófono con auriculares (WH-1000XM4 Hands-Free AG Audio)',
        toJSON: () => ({}),
      },
      ...(await original()).filter((d) => d.kind !== 'audioinput'),
    ];
  });
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await signIn(page, ana);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await page.getByRole('tab', { name: 'Voz' }).click();
  await expect(page.getByText(/auriculares Bluetooth/)).toBeVisible();
});
