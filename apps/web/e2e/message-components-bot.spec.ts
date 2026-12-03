import { request as apiRequest } from '@playwright/test';

import { compat } from './utils/bots.js';
import {
  answer,
  connectBot,
  developer,
  editOriginal,
  installBot,
  type GatewayFrame,
} from './utils/commands.js';
import { IMAGES } from './utils/components.js';
import { simulateImageProxy } from './utils/image-proxy.js';
import { landscape } from './utils/images.js';
import { expect, test } from './utils/test.js';
import { API, ORIGIN, signIn } from './utils/users.js';

/**
 * A bot's components against the real stack (Klang 0.0.27, U3 and U4; docs/07, acceptance 1 and
 * 2): the bot sends a message with buttons and a select through `/api/v10` as a library does,
 * Ana presses them in the web and the bot gets `INTERACTION_CREATE` (type 3) on the bots'
 * gateway and answers: changing the message (callback 7), "later" and then editing it (6),
 * "thinking…" and a new message (5), and nothing at all (the app didn't respond). And a v2
 * message (a container with its colour, a section, a separator, a gallery), painted.
 */

interface ComponentInteractionFrame {
  readonly id: string;
  readonly token: string;
  readonly type: number;
  readonly data: {
    readonly custom_id: string;
    readonly component_type: number;
    readonly values?: string[];
  };
  readonly message?: { readonly id: string };
}

function componentInteractions(frames: readonly GatewayFrame[]): ComponentInteractionFrame[] {
  return frames
    .filter((frame) => frame.t === 'INTERACTION_CREATE')
    .map((frame) => frame.d as ComponentInteractionFrame)
    .filter((interaction) => interaction.type === 3);
}

const rows = (count: number) => [
  {
    type: 1,
    components: [
      { type: 2, style: 1, label: `Sumar (${String(count)})`, custom_id: 'add' },
      { type: 2, style: 2, label: 'Lento', custom_id: 'slow' },
      { type: 2, style: 4, label: 'Nada', custom_id: 'nothing' },
      { type: 2, style: 5, label: 'Web', url: 'https://klang.gg/' },
    ],
  },
  {
    type: 1,
    components: [
      {
        type: 3,
        custom_id: 'pick',
        placeholder: 'Elige una fruta',
        options: [
          { label: 'Manzana', value: 'apple', emoji: { name: '🍎' } },
          { label: 'Pera', value: 'pear' },
        ],
      },
    ],
  },
];

test('a bot’s buttons and select: the bot gets each press and answers with 7, 6, 5 and nothing', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const ana = await developer(ctx, 'Ana');
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Botones' },
    })
  ).json()) as { id: string; channels: { id: string }[] };
  const channelId = server.channels[0]?.id ?? '';
  const bot = await installBot(
    ctx,
    ana,
    server.id,
    `Contador ${Math.random().toString(36).slice(2, 5)}`,
  );
  const auth = { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' };
  const gateway = await connectBot(bot.token);

  try {
    const sent = await ctx.post(`${API}/api/v10/channels/${compat(channelId)}/messages`, {
      headers: auth,
      data: { content: 'Pulsa para sumar', components: rows(0) },
    });
    expect(sent.ok(), await sent.text()).toBe(true);
    const sentMessage = (await sent.json()) as { components: unknown[] };
    expect(sentMessage.components).toHaveLength(2);

    await signIn(page, ana);
    await page.goto(`/servers/${server.id}/${channelId}`);
    const first = page.locator('article', { hasText: 'Pulsa para sumar' });
    await expect(first.getByRole('button', { name: 'Sumar (0)' })).toBeVisible();
    // By its id: its text changes with the bot's answers.
    const messageId = await first.getAttribute('data-message-id');
    const message = page.locator(`article[data-message-id="${messageId ?? ''}"]`);

    await test.step('callback 7: the message changes in place', async () => {
      await message.getByRole('button', { name: 'Sumar (0)' }).click();
      await expect.poll(() => componentInteractions(gateway.frames).length).toBe(1);
      const interaction = componentInteractions(gateway.frames)[0];
      if (interaction === undefined) throw new Error('no interaction');
      expect(interaction.data).toMatchObject({ custom_id: 'add', component_type: 2 });
      await answer(ctx, interaction as never, {
        type: 7,
        data: { content: 'Llevas 1', components: rows(1) },
      });
      await expect(message.getByRole('button', { name: 'Sumar (1)' })).toBeVisible();
      await expect(message).toContainText('Llevas 1');
      await expect(message.locator('[data-component-button="add"]')).not.toHaveAttribute(
        'aria-busy',
      );
      await expect(message.locator('[data-component-failed]')).toHaveCount(0);
    });

    await test.step('callback 6 and an edit: the values arrive, then the message changes', async () => {
      await message.getByRole('combobox', { name: 'Elige una fruta' }).click();
      await page.getByRole('option', { name: /Pera/ }).click();
      await expect.poll(() => componentInteractions(gateway.frames).length).toBe(2);
      const interaction = componentInteractions(gateway.frames)[1];
      if (interaction === undefined) throw new Error('no interaction');
      expect(interaction.data).toMatchObject({
        custom_id: 'pick',
        component_type: 3,
        values: ['pear'],
      });
      await answer(ctx, interaction as never, { type: 6 });
      await expect(message.locator('[data-component-select="pick"]')).not.toHaveAttribute(
        'aria-busy',
      );
      await editOriginal(ctx, bot, interaction as never, { content: 'Has elegido pera' });
      await expect(message).toContainText('Has elegido pera');
      await expect(message.locator('[data-component-failed]')).toHaveCount(0);
    });

    await test.step('callback 5: "thinking…", then its message', async () => {
      await message.getByRole('button', { name: 'Lento' }).click();
      await expect.poll(() => componentInteractions(gateway.frames).length).toBe(3);
      const interaction = componentInteractions(gateway.frames)[2];
      if (interaction === undefined) throw new Error('no interaction');
      await answer(ctx, interaction as never, { type: 5 });
      const row = page.locator('[data-interaction-row]');
      await expect(row).toContainText(`${bot.name} está pensando…`);
      await editOriginal(ctx, bot, interaction as never, {
        content: 'Ya está, perdona la espera.',
      });
      const reply = page.locator('article', { hasText: 'Ya está, perdona la espera.' });
      await expect(reply).toBeVisible();
      // A component's answer has no "Ana used /slow" over it, as in Discord.
      await expect(reply.locator('[data-command-use]')).toHaveCount(0);
      await expect(row).toHaveCount(0);
    });

    await test.step('no answer: the app didn’t respond', async () => {
      await message.getByRole('button', { name: 'Nada' }).click();
      await expect.poll(() => componentInteractions(gateway.frames).length).toBe(4);
      await expect(message.locator('[data-component-failed]')).toContainText(
        'La aplicación no ha respondido.',
        { timeout: 10_000 },
      );
    });
  } finally {
    gateway.close();
  }
});

test('a bot’s v2 message: container, section, separator and gallery, as Discord paints them', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ctx = await apiRequest.newContext();
  const ana = await developer(ctx, 'Ana');
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'V2' },
    })
  ).json()) as { id: string; channels: { id: string }[] };
  const channelId = server.channels[0]?.id ?? '';
  const bot = await installBot(
    ctx,
    ana,
    server.id,
    `Anuncios ${Math.random().toString(36).slice(2, 5)}`,
  );
  const sent = await ctx.post(`${API}/api/v10/channels/${compat(channelId)}/messages`, {
    headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' },
    data: {
      flags: 1 << 15,
      components: [
        {
          type: 17,
          accent_color: 0xe8590c,
          components: [
            {
              type: 9,
              components: [
                { type: 10, content: '## Torneo del sábado' },
                { type: 10, content: 'Apúntate antes del viernes.' },
              ],
              accessory: { type: 11, media: { url: `${IMAGES}/torneo.png` } },
            },
            { type: 14, divider: true, spacing: 1 },
            {
              type: 12,
              items: [{ media: { url: `${IMAGES}/a.png` } }, { media: { url: `${IMAGES}/b.png` } }],
            },
            {
              type: 1,
              components: [{ type: 2, style: 3, label: 'Me apunto', custom_id: 'join' }],
            },
          ],
        },
      ],
    },
  });
  expect(sent.ok(), await sent.text()).toBe(true);

  await simulateImageProxy(page, await landscape(page, 640, 360), [IMAGES]);
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${channelId}`);
  const tree = page.locator('[data-components="v2"]');
  await expect(tree.getByRole('heading', { name: 'Torneo del sábado' })).toBeVisible();
  await expect(tree).toContainText('Apúntate antes del viernes.');
  await expect(tree.locator('[data-component-container]')).toBeVisible();
  await expect(tree.locator('[data-component-separator]')).toHaveCount(1);
  await expect(tree.locator('[data-component-gallery="2"] img')).toHaveCount(2);
  await expect(tree.getByRole('button', { name: 'Me apunto' })).toBeVisible();
});
