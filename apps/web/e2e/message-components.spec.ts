import { ButtonStyle, MessageFlag, type Message } from '@klang/shared';

import { snowflake } from './utils/bots.js';
import {
  IMAGES,
  componentsStage,
  publish,
  readMessage,
  recordComponentPresses,
  setComponents,
  v1Rows,
} from './utils/components.js';
import { simulateImageProxy } from './utils/image-proxy.js';
import { landscape } from './utils/images.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, signIn } from './utils/users.js';

/**
 * A bot's message components in the web (Klang 0.0.27, U4 and U5; docs/08, "Componentes de
 * bots"): the v1 rows (the five button styles, a link, one off, the text, person and channel
 * selects) and a v2 message (a container with its colour, text with a mention, a section with a
 * thumbnail, one with a button, a separator, a gallery, a file), an ephemeral one with a button,
 * and the v2 text where a message is quoted (a reply, the pinned list).
 *
 * The messages are written in the database in their stored form (utils/components.ts), as the
 * API keeps them; what the API and the gateway hand out is the real thing. Pressing goes to
 * `POST /api/v1/interactions`, answered here with an id (the route is U3's), and what follows
 * (the end of the interaction, its failure, the message updated by the bot) is published on
 * Valkey as the API would. The press against a real bot: message-components-bot.spec.ts.
 */

test('a bot’s buttons and selects (v1): painted, pressed, waiting, failed and updated in place', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const s = await componentsStage(page);
  const sent = await recordComponentPresses(page);
  await signIn(page, s.ana);
  await page.goto(`/servers/${s.guildId}/${s.channelId}`);
  const message = page.locator(`article[data-message-id="${s.v1}"]`);

  await test.step('the five styles, the link out of the app and the one that’s off', async () => {
    await expect(message).toContainText('Elige tu color');
    await expect(message.locator('[data-components="v1"]')).toBeVisible();
    for (const name of ['Rojo', 'Gris', 'Aceptar', 'Borrar']) {
      await expect(message.getByRole('button', { name, exact: true })).toBeEnabled();
    }
    const link = message.getByRole('link', { name: 'Documentación' });
    await expect(link).toHaveAttribute('href', 'https://docs.klang.gg/');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(message.getByRole('button', { name: 'Apagado' })).toBeDisabled();
  });

  await test.step('a press: its dots at once, the request with the nonce, and the end', async () => {
    await message.getByRole('button', { name: 'Rojo', exact: true }).click();
    const red = message.locator('[data-component-button="red"]');
    await expect(red).toHaveAttribute('aria-busy', 'true');
    // The rest of the message waits too.
    await expect(message.locator('[data-component-button="grey"]')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await expect.poll(() => sent.length).toBe(1);
    const press = sent[0];
    expect(press).toMatchObject({
      kind: 'component',
      channelId: s.channelId,
      messageId: s.v1,
      customId: 'red',
      componentType: 2,
    });
    expect(press?.ephemeral).toBeUndefined();
    publish(`user:${s.ana.id}`, 'INTERACTION_SUCCESS', {
      id: snowflake(),
      nonce: press?.nonce ?? null,
      channelId: s.channelId,
      applicationId: s.bot.id,
    });
    await expect(red).not.toHaveAttribute('aria-busy');
  });

  await test.step('the bot doesn’t answer: the message says so, until dismissed', async () => {
    await message.getByRole('button', { name: 'Borrar' }).click();
    await expect.poll(() => sent.length).toBe(2);
    publish(`user:${s.ana.id}`, 'INTERACTION_FAILURE', {
      id: snowflake(),
      nonce: sent[1]?.nonce ?? null,
      channelId: s.channelId,
      applicationId: s.bot.id,
      reason: 'timeout',
    });
    const failed = message.locator('[data-component-failed]');
    await expect(failed).toContainText('La aplicación no ha respondido.');
    await expect(message.locator('[data-component-button="delete"]')).not.toHaveAttribute(
      'aria-busy',
    );
    await failed.getByRole('button', { name: 'Descartar' }).click();
    await expect(failed).toBeHidden();
  });

  await test.step('a select of one: choosing sends it, and it stays shown', async () => {
    const select = message.getByRole('combobox', { name: 'Elige un color' });
    await select.click();
    const list = page.getByRole('listbox', { name: 'Elige un color' });
    await expect(list.getByRole('option')).toHaveCount(3);
    await expect(list.getByRole('option').first()).toContainText('El del cielo');
    // With the keyboard: down to the second, Enter.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(list).toBeHidden();
    await expect.poll(() => sent.length).toBe(3);
    expect(sent[2]).toMatchObject({ customId: 'colour', componentType: 3, values: ['green'] });
    await expect(select).toContainText('Verde');
    publish(`user:${s.ana.id}`, 'INTERACTION_SUCCESS', {
      id: snowflake(),
      nonce: sent[2]?.nonce ?? null,
      channelId: s.channelId,
      applicationId: s.bot.id,
    });
    await expect(select).not.toHaveAttribute('aria-busy');
  });

  await test.step('a select of several: marked, sent on closing, never past its maximum', async () => {
    const select = message.getByRole('combobox', { name: 'Elige hasta dos' });
    await select.click();
    const list = page.getByRole('listbox', { name: 'Elige hasta dos' });
    await list.getByRole('option', { name: 'Uno' }).click();
    await list.getByRole('option', { name: 'Tres' }).click();
    await expect(list.getByRole('option', { name: 'Dos' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(sent).toHaveLength(3);
    await page.keyboard.press('Escape');
    await expect.poll(() => sent.length).toBe(4);
    expect(sent[3]).toMatchObject({ customId: 'several', values: ['1', '3'] });
    publish(`user:${s.ana.id}`, 'INTERACTION_SUCCESS', {
      id: snowflake(),
      nonce: sent[3]?.nonce ?? null,
      channelId: s.channelId,
      applicationId: s.bot.id,
    });
  });

  await test.step('a person select searches the server’s people', async () => {
    const select = message.getByRole('combobox', { name: 'Elige a alguien' });
    await select.click();
    const search = page.getByRole('combobox', { name: 'Buscar', exact: true });
    await expect(search).toBeFocused();
    await search.fill('An');
    const list = page.getByRole('listbox', { name: 'Elige a alguien' });
    await expect(list.getByRole('option', { name: /@Ana/ })).toBeVisible();
    await search.press('Enter');
    await expect.poll(() => sent.length).toBe(5);
    expect(sent[4]).toMatchObject({ customId: 'who', componentType: 5, values: [s.ana.id] });
    await expect(select).toContainText('@Ana');
  });

  await test.step('the bot changes the message (callback 7): it’s painted again in place', async () => {
    const box = await message.boundingBox();
    setComponents(s.v1, v1Rows('Rojo (3)'));
    const updated = await readMessage(await apiRequest.newContext(), s.ana, s.channelId, s.v1);
    publish(`guild:${s.guildId}`, 'MESSAGE_UPDATE', updated);
    await expect(message.getByRole('button', { name: 'Rojo (3)' })).toBeVisible();
    // The same row: nothing moved.
    expect((await message.boundingBox())?.y).toBe(box?.y);
  });
});

test('a v2 message: container, text, sections, separator, gallery and file; its text where it’s quoted', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const s = await componentsStage(page);
  await simulateImageProxy(page, await landscape(page, 800, 450), [IMAGES]);
  await signIn(page, s.ana);
  await page.goto(`/servers/${s.guildId}/${s.channelId}`);
  const message = page.locator(`article[data-message-id="${s.v2}"]`);
  const tree = message.locator('[data-components="v2"]');

  await test.step('the container with its colour, the markdown and the mention', async () => {
    await expect(tree).toBeVisible();
    const container = tree.locator('[data-component-container]');
    await expect(container).toBeVisible();
    await expect(container.getByRole('heading', { name: 'Bienvenida' })).toBeVisible();
    await expect(container).toContainText('@Ana');
    await expect(container.locator('strong')).toHaveText('elige');
    await expect(container.locator('[data-subtext]')).toHaveText('Se actualiza cada hora');
  });

  await test.step('a section with a thumbnail and one with a button; the separator', async () => {
    await expect(tree.getByRole('button', { name: 'Ver Retrato' })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Suscribirme' })).toBeVisible();
    await expect(tree.locator('[data-component-separator="large"]')).toHaveAttribute(
      'role',
      'separator',
    );
  });

  await test.step('the gallery: three pictures, the external one through the proxy; the viewer', async () => {
    const gallery = tree.locator('[data-component-gallery="3"]');
    await expect(gallery.locator('img')).toHaveCount(3);
    await expect(gallery.locator('img').nth(2)).toHaveAttribute(
      'src',
      // The image proxy's origin depends on the stack (IMAGE_PROXY_URL), never the source's.
      /^https?:\/\/(localhost:\d+|img\.klangcdn\.com)\//,
    );
    await gallery.getByRole('button', { name: 'Ver El valle' }).click();
    const viewer = page.getByRole('dialog');
    await expect(viewer).toContainText('valle.png');
    await page.keyboard.press('ArrowRight');
    await expect(viewer).toContainText('atardecer.png');
    await page.keyboard.press('Escape');
  });

  await test.step('the file, with the attachments’ card; no other attachment shows', async () => {
    await expect(tree.getByRole('button', { name: 'Ver normas.txt' })).toBeVisible();
    // The attachments only show where its components name them.
    await expect(message.locator(':scope > div > ul')).toHaveCount(0);
  });

  await test.step('quoted in a reply and in the pinned list, it reads as its text', async () => {
    const ctx = await apiRequest.newContext();
    const reply = await ctx.post(`${API}/api/v1/channels/${s.channelId}/messages`, {
      headers: { ...ORIGIN, cookie: s.ana.cookie },
      data: { content: 'me apunto', replyToId: s.v2, nonce: 'r1' },
    });
    expect(reply.ok()).toBe(true);
    const quote = page.locator('article', { hasText: 'me apunto' }).getByRole('button', {
      name: /Ir al mensaje al que responde/,
    });
    await expect(quote).toContainText('Bienvenida');
    const pinned = await ctx.put(`${API}/api/v1/channels/${s.channelId}/pins/${s.v2}`, {
      headers: { ...ORIGIN, cookie: s.ana.cookie },
    });
    expect(pinned.ok()).toBe(true);
    await page.getByRole('button', { name: 'Mensajes fijados' }).click();
    const list = page.getByRole('list', { name: 'Mensajes fijados' });
    await expect(list).toContainText('Hola @Ana, elige tu rol.');
  });
});

test('an ephemeral message with components: only yours, and its press says so', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const s = await componentsStage(page);
  const sent = await recordComponentPresses(page);
  await signIn(page, s.ana);
  await page.goto(`/servers/${s.guildId}/${s.channelId}`);
  await expect(page.locator(`article[data-message-id="${s.v1}"]`)).toBeVisible();

  const base = await readMessage(await apiRequest.newContext(), s.ana, s.channelId, s.v1);
  const id = snowflake();
  const ephemeral: Message = {
    ...base,
    id,
    content: '',
    flags: MessageFlag.EPHEMERAL | MessageFlag.IS_COMPONENTS_V2,
    createdAt: new Date().toISOString(),
    components: [
      { type: 10, id: 1, content: 'Solo para ti: **confirma** la compra.' },
      {
        type: 1,
        id: 2,
        components: [
          { type: 2, id: 3, style: ButtonStyle.SUCCESS, label: 'Confirmar', customId: 'buy' },
        ],
      },
    ],
    mentionUserIds: [],
    embeds: [],
  };
  publish(`user:${s.ana.id}`, 'EPHEMERAL_MESSAGE_CREATE', ephemeral);
  const message = page.locator(`article[data-message-id="${id}"]`);
  await expect(message).toContainText('Solo para ti: confirma la compra.');
  await expect(message.locator('[data-ephemeral-note]')).toContainText('Solo tú puedes ver esto.');

  await message.getByRole('button', { name: 'Confirmar' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ messageId: id, ephemeral: true, customId: 'buy' });

  // The bot answers by changing it (callback 7): `EPHEMERAL_MESSAGE_UPDATE`, in place.
  publish(`user:${s.ana.id}`, 'EPHEMERAL_MESSAGE_UPDATE', {
    ...ephemeral,
    components: [{ type: 10, id: 1, content: 'Compra hecha.' }],
  });
  publish(`user:${s.ana.id}`, 'INTERACTION_SUCCESS', {
    id: snowflake(),
    nonce: sent[0]?.nonce ?? null,
    channelId: s.channelId,
    applicationId: s.bot.id,
  });
  await expect(message).toContainText('Compra hecha.');
  await expect(message.getByRole('button', { name: 'Confirmar' })).toBeHidden();
});

test('an ephemeral answer with a picture and a file (0.0.28): shown like any attachment, only to you', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const s = await componentsStage(page);
  await signIn(page, s.ana);
  await page.goto(`/servers/${s.guildId}/${s.channelId}`);
  await expect(page.locator(`article[data-message-id="${s.v1}"]`)).toBeVisible();

  // The files as the API hands them in an ephemeral answer (no row; their URLs in storage): the
  // stage's picture and text file, already uploaded.
  const ctx = await apiRequest.newContext();
  const stored = await readMessage(ctx, s.ana, s.channelId, s.v2);
  const picture = stored.attachments.find((file) => file.filename === 'valle.png');
  const notes = stored.attachments.find((file) => file.filename === 'normas.txt');
  if (picture === undefined || notes === undefined) throw new Error('The stage has no files.');
  const base = await readMessage(ctx, s.ana, s.channelId, s.v1);
  const id = snowflake();
  publish(`user:${s.ana.id}`, 'EPHEMERAL_MESSAGE_CREATE', {
    ...base,
    id,
    content: 'Tu informe, solo para ti',
    flags: MessageFlag.EPHEMERAL,
    createdAt: new Date().toISOString(),
    components: [],
    mentionUserIds: [],
    embeds: [],
    attachments: [
      { ...picture, id: snowflake() },
      { ...notes, id: snowflake() },
    ],
  } satisfies Message);

  const message = page.locator(`article[data-message-id="${id}"]`);
  await expect(message).toContainText('Tu informe, solo para ti');
  await expect(message.locator('[data-ephemeral-note]')).toContainText('Solo tú puedes ver esto.');
  const image = message.getByRole('button', { name: 'Ver valle.png' }).locator('img');
  await expect(image).toHaveAttribute('src', picture.url);
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);
  await expect(message).toContainText('normas.txt');
});
