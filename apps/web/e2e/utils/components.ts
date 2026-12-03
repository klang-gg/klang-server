import { execFileSync } from 'node:child_process';

import {
  ButtonStyle,
  ComponentType,
  MessageFlag,
  type Message,
  type MessageComponent,
} from '@klang/shared';
import { expect, request as apiRequest, type APIRequestContext, type Page } from '@playwright/test';

import { seedBot, snowflake } from './bots.js';
import { landscape } from './images.js';
import { sql } from './staff.js';
import { API, ORIGIN, createUser, type TestUser } from './users.js';

/**
 * A bot's message components in the e2e (Klang 0.0.27, docs/02, "Componentes de mensajes"): the
 * messages written straight in the database in their stored form (camelCase, internal ids), as
 * the API keeps them, so what the people's API and gateway hand out is the real thing; their
 * attachments uploaded the app's way and moved to the bot's message; and the events the API
 * would publish (an update, the end of an interaction, an ephemeral message), published on
 * Valkey as it does (`apps/api/src/gateway.ts`).
 */

/** A message of the bot with components, as the API stores it. */
export function seedComponentsMessage(input: {
  readonly guildId: string;
  readonly channelId: string;
  readonly botId: string;
  readonly content?: string;
  readonly flags?: number;
  readonly components: readonly MessageComponent[];
}): string {
  const id = snowflake();
  const json = JSON.stringify(input.components);
  sql(`
    INSERT INTO messages (id, channel_id, guild_id, author_id, content, flags, components)
      VALUES (${id}, ${input.channelId}, ${input.guildId}, ${input.botId},
        $c$${input.content ?? ''}$c$, ${String(input.flags ?? 0)}, $j$${json}$j$::jsonb);
  `);
  return id;
}

/** Changes a stored message's components, as an edit (or the bot's callback 7) would. */
export function setComponents(messageId: string, components: readonly MessageComponent[]): void {
  sql(
    `UPDATE messages SET components = $j$${JSON.stringify(components)}$j$::jsonb, edited_at = now() WHERE id = ${messageId};`,
  );
}

/**
 * A file uploaded the app's way (request, upload to the bucket), then made the bot's message's,
 * as U7's multipart leaves it. Its id.
 */
export async function attachTo(
  context: APIRequestContext,
  user: TestUser,
  input: {
    readonly channelId: string;
    readonly messageId: string;
    readonly botId: string;
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Buffer;
    readonly width?: number;
    readonly height?: number;
  },
): Promise<string> {
  const requested = await context.post(`${API}/api/v1/channels/${input.channelId}/attachments`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.bytes.length,
      ...(input.width === undefined ? {} : { width: input.width, height: input.height }),
    },
  });
  if (!requested.ok()) throw new Error(`attachment ${String(requested.status())}`);
  const ticket = (await requested.json()) as {
    id: string;
    uploadUrl: string;
    contentType: string;
    contentDisposition: string | null;
  };
  const id = ticket.id;
  // What the API signed, repeated as is (lib/attachments.ts, `uploadAttachment`).
  const uploaded = await context.put(ticket.uploadUrl, {
    headers: {
      'content-type': ticket.contentType,
      ...(ticket.contentDisposition === null
        ? {}
        : { 'content-disposition': ticket.contentDisposition }),
    },
    data: input.bytes,
  });
  if (!uploaded.ok()) throw new Error(`upload ${String(uploaded.status())}`);
  sql(
    `UPDATE attachments SET message_id = ${input.messageId}, uploader_id = ${input.botId} WHERE id = ${id};`,
  );
  return id;
}

/** A message as the API hands it out now (with `proxyUrl` on its external images). */
export async function readMessage(
  context: APIRequestContext,
  user: TestUser,
  channelId: string,
  messageId: string,
): Promise<Message> {
  const response = await context.get(
    `${API}/api/v1/channels/${channelId}/messages?around=${messageId}&limit=3`,
    { headers: { cookie: user.cookie } },
  );
  const messages = (await response.json()) as Message[];
  const message = messages.find((item) => item.id === messageId);
  if (message === undefined) throw new Error(`message ${messageId} not found`);
  return message;
}

/** An event on Valkey, as the API publishes it: `guild:{id}` or `user:{id}`. */
export function publish(
  channel: `guild:${string}` | `user:${string}`,
  event: string,
  data: unknown,
): void {
  execFileSync('docker', ['exec', '-i', 'klang-valkey', 'valkey-cli', '-x', 'PUBLISH', channel], {
    input: JSON.stringify({ event, data }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** A component interaction the web sent, as the bot would get it (before U3, the request only). */
export interface ComponentRequest {
  readonly kind: 'component';
  readonly channelId: string;
  readonly messageId: string;
  readonly ephemeral?: boolean;
  readonly customId: string;
  readonly componentType: number;
  readonly values?: string[];
  readonly nonce: string;
}

/**
 * `POST /api/v1/interactions` answered in the browser with an id, as the API does (U3 builds the
 * real one): what the web sent is recorded. Everything else goes to the API.
 */
export async function recordComponentPresses(page: Page): Promise<ComponentRequest[]> {
  const sent: ComponentRequest[] = [];
  await page.route(`${API}/api/v1/interactions`, async (route) => {
    const origin = route.request().headers()['origin'] ?? '*';
    const cors = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
    };
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'content-type',
        },
      });
      return;
    }
    const body = route.request().postDataJSON() as { kind?: string };
    if (body.kind !== 'component') {
      await route.continue();
      return;
    }
    sent.push(body as ComponentRequest);
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({ id: snowflake() }),
    });
  });
  return sent;
}

// --- A server with a bot and its two messages, for the specs and the screenshots ---------------

export const IMAGES = 'https://images.klang.test';

export async function registered(name: string): Promise<TestUser> {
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

export async function serverOf(
  user: TestUser,
  name: string,
): Promise<{ id: string; channel: string }> {
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name },
  });
  const server = (await created.json()) as { id: string; channels: { id: string; type: string }[] };
  return { id: server.id, channel: server.channels.find((c) => c.type === 'text')?.id ?? '' };
}

/** The v1 rows: the five styles (one off), a string select, a person and a channel select. */
export function v1Rows(label = 'Rojo'): MessageComponent[] {
  return [
    {
      type: ComponentType.ACTION_ROW,
      id: 1,
      components: [
        { type: 2, id: 2, style: ButtonStyle.PRIMARY, label, customId: 'red' },
        { type: 2, id: 3, style: ButtonStyle.SECONDARY, label: 'Gris', customId: 'grey' },
        {
          type: 2,
          id: 4,
          style: ButtonStyle.SUCCESS,
          label: 'Aceptar',
          customId: 'ok',
          emoji: { name: '✅' },
        },
        { type: 2, id: 5, style: ButtonStyle.DANGER, label: 'Borrar', customId: 'delete' },
        {
          type: 2,
          id: 6,
          style: ButtonStyle.LINK,
          label: 'Documentación',
          url: 'https://docs.klang.gg/',
        },
      ],
    },
    {
      type: 1,
      id: 7,
      components: [
        {
          type: 2,
          id: 8,
          style: ButtonStyle.SECONDARY,
          label: 'Apagado',
          customId: 'off',
          disabled: true,
        },
      ],
    },
    {
      type: 1,
      id: 9,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          id: 10,
          customId: 'colour',
          placeholder: 'Elige un color',
          options: [
            { label: 'Azul', value: 'blue', description: 'El del cielo', emoji: { name: '🔵' } },
            { label: 'Verde', value: 'green', description: 'El del bosque' },
            { label: 'Naranja', value: 'orange' },
          ],
        },
      ],
    },
    {
      type: 1,
      id: 11,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          id: 12,
          customId: 'several',
          placeholder: 'Elige hasta dos',
          minValues: 1,
          maxValues: 2,
          options: [
            { label: 'Uno', value: '1' },
            { label: 'Dos', value: '2' },
            { label: 'Tres', value: '3' },
          ],
        },
      ],
    },
    {
      type: 1,
      id: 13,
      components: [
        {
          type: ComponentType.USER_SELECT,
          id: 14,
          customId: 'who',
          placeholder: 'Elige a alguien',
        },
      ],
    },
  ];
}

/** A v2 message: everything but a file in a container with its colour, then the file. */
export function v2Tree(ids: {
  readonly ana: string;
  readonly photo: string;
  readonly second: string;
  readonly notes: string;
}): MessageComponent[] {
  return [
    {
      type: ComponentType.CONTAINER,
      id: 1,
      accentColor: 0x3987e5,
      components: [
        {
          type: ComponentType.TEXT_DISPLAY,
          id: 2,
          content: '## Bienvenida\nHola <@' + ids.ana + '>, **elige** tu rol.',
        },
        {
          type: ComponentType.SECTION,
          id: 3,
          components: [
            { type: 10, id: 4, content: 'Tu perfil' },
            { type: 10, id: 5, content: '-# Se actualiza cada hora' },
          ],
          accessory: {
            type: ComponentType.THUMBNAIL,
            id: 6,
            media: { attachmentId: ids.photo },
            description: 'Retrato',
          },
        },
        { type: ComponentType.SEPARATOR, id: 7, divider: true, spacing: 2 },
        {
          type: ComponentType.SECTION,
          id: 8,
          components: [{ type: 10, id: 9, content: 'Recibe los avisos del servidor.' }],
          accessory: {
            type: 2,
            id: 10,
            style: ButtonStyle.PRIMARY,
            label: 'Suscribirme',
            customId: 'subscribe',
          },
        },
        {
          type: ComponentType.MEDIA_GALLERY,
          id: 11,
          items: [
            { media: { attachmentId: ids.photo }, description: 'El valle' },
            { media: { attachmentId: ids.second } },
            { media: { url: `${IMAGES}/gallery-1.png` }, description: 'Desde fuera' },
          ],
        },
        {
          type: 1,
          id: 12,
          components: [
            {
              type: 2,
              id: 13,
              style: ButtonStyle.SECONDARY,
              label: 'Más tarde',
              customId: 'later',
            },
          ],
        },
      ],
    },
    { type: ComponentType.SEPARATOR, id: 14, divider: false, spacing: 1 },
    { type: ComponentType.FILE, id: 15, file: { attachmentId: ids.notes } },
  ];
}

export interface ComponentsStage {
  readonly ana: TestUser;
  readonly guildId: string;
  readonly channelId: string;
  readonly bot: { readonly id: string; readonly name: string };
  readonly v1: string;
  readonly v2: string;
}

export async function componentsStage(page: Page): Promise<ComponentsStage> {
  const ctx = await apiRequest.newContext();
  const ana = await registered('Ana');
  const server = await serverOf(ana, 'Componentes');
  const bot = seedBot(server.id, ana.id, 'Rolero');
  const v1 = seedComponentsMessage({
    guildId: server.id,
    channelId: server.channel,
    botId: bot.id,
    content: 'Elige tu color',
    components: v1Rows(),
  });
  // The v2 message first without components, to attach its files to it.
  const v2 = seedComponentsMessage({
    guildId: server.id,
    channelId: server.channel,
    botId: bot.id,
    flags: MessageFlag.IS_COMPONENTS_V2,
    components: [],
  });
  await page.goto('/');
  const photo = await attachTo(ctx, ana, {
    channelId: server.channel,
    messageId: v2,
    botId: bot.id,
    filename: 'valle.png',
    contentType: 'image/png',
    bytes: await landscape(page, 640, 400),
    width: 640,
    height: 400,
  });
  const second = await attachTo(ctx, ana, {
    channelId: server.channel,
    messageId: v2,
    botId: bot.id,
    filename: 'atardecer.png',
    contentType: 'image/png',
    bytes: await landscape(page, 400, 400, ['#9ad0f5', '#5b8bd9', '#2c3e7a']),
    width: 400,
    height: 400,
  });
  const notes = await attachTo(ctx, ana, {
    channelId: server.channel,
    messageId: v2,
    botId: bot.id,
    filename: 'normas.txt',
    contentType: 'text/plain',
    bytes: Buffer.from('Sé amable.\n'),
  });
  setComponents(v2, v2Tree({ ana: ana.id, photo, second, notes }));
  return { ana, guildId: server.id, channelId: server.channel, bot, v1, v2 };
}
