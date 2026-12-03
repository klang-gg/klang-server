import { eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  ErrorCode,
  MessageFlag,
  Permission,
  fromAnyId,
  generate,
  interactionsChannel,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
  type Message,
} from '@klang/shared';
import { COMMANDS_INVALIDATION_CHANNEL, interactionModalKey } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Bot message components and modals, the API side (Klang 0.0.27, U3; docs/02, "Componentes de
 * mensajes"; docs/04, "Componentes de bots"; docs/12, 12.4), against the API of the `.env`:
 * storing and editing components through `/api/v10` (v1 and v2, the flag's rules, the empty
 * message, the mentions of a text display, AutoMod), pressing a component (type 3: what the bot
 * gets, callbacks 4, 6 and 7, `@original`, the ephemeral ones, the timeout), modals (callback 9,
 * `INTERACTION_MODAL`, the submit, type 5, callbacks after it) and every refusal of docs/07,
 * "Pruebas". The bot is played with `fetch`; the person's events are read from Valkey's
 * channels, which is what the gateway forwards.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'a-long-enough-password';

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly body: T;
}
interface Event {
  readonly channel: string;
  readonly event: string;
  readonly data: Json;
}

const compat = (id: string | bigint): string => toCompatId(BigInt(id)).toString();
const internal = (id: unknown): string => String(fromAnyId(BigInt(String(id))));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `c${suffix}`,
      displayName: 'Components tester',
      email: `c${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) throw new Error(`Could not register (${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User) {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

/** A request as a bot library sends it: with its token, or none (the interaction routes). */
async function asBot<T = Json>(
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer<T>> {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      ...(token === null ? {} : { authorization: `Bot ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

const button = (customId: string, extra: Json = {}) => ({
  type: 2,
  style: 1,
  label: customId,
  custom_id: customId,
  ...extra,
});
const row = (...components: unknown[]) => ({ type: 1, components });
const colours = (extra: Json = {}) => ({
  type: 3,
  custom_id: 'colour',
  min_values: 1,
  max_values: 2,
  options: [
    { label: 'Red', value: 'red' },
    { label: 'Blue', value: 'blue' },
    { label: 'Green', value: 'green' },
  ],
  ...extra,
});

describe('message components and modals', () => {
  let ana: User;
  let luis: User;
  let carla: User;
  let asAna: ReturnType<typeof as>;
  let asLuis: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let hidden: string;
  let everyoneRole: string;
  let botId: string;
  let token: string;
  let commandId: string;
  let listener: Valkey;
  const delivered: Json[] = [];
  const events: Event[] = [];

  const bot = <T = Json>(method: string, path: string, body?: unknown) =>
    asBot<T>(token, method, path, body);

  /** The bot posts a message in #general; its internal id and what the bot got back. */
  async function post(body: Json, channel = general): Promise<{ id: string; api: Json }> {
    const answer = await bot('POST', `/channels/${compat(channel)}/messages`, body);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return { id: internal(answer.body['id']), api: answer.body };
  }

  async function stored(id: string) {
    const [row] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, BigInt(id)))
      .limit(1);
    return row ?? null;
  }

  /** A person presses (or chooses); the answer, and the interaction as the bot got it. */
  async function press(
    who: ReturnType<typeof as>,
    body: Json,
  ): Promise<Answer<Json> & { interaction: Json | null; nonce: string }> {
    const nonce = `n-${Math.random().toString(36).slice(2, 10)}`;
    const answer = await who('POST', '/api/v1/interactions', {
      kind: 'component',
      channelId: general,
      nonce,
      ...body,
    });
    if (answer.status !== 201) return { ...answer, interaction: null, nonce };
    const id = String(answer.body['id']);
    await expect.poll(() => delivered.some((d) => d['id'] === compat(id))).toBe(true);
    return { ...answer, interaction: delivered.find((d) => d['id'] === compat(id)) ?? null, nonce };
  }

  /** Ana uses /panel; the interaction as the bot got it. */
  async function useCommand(): Promise<{ id: string; token: string; nonce: string }> {
    const [command] = await db
      .select({ version: schema.applicationCommands.version })
      .from(schema.applicationCommands)
      .where(eq(schema.applicationCommands.id, BigInt(commandId)))
      .limit(1);
    const nonce = `n-${Math.random().toString(36).slice(2, 10)}`;
    const answer = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
      kind: 'command',
      commandId,
      commandVersion: command?.version.toString(),
      channelId: general,
      nonce,
    });
    expect(answer.status).toBe(201);
    const id = answer.body.id;
    await expect.poll(() => delivered.some((d) => d['id'] === compat(id))).toBe(true);
    const payload = delivered.find((d) => d['id'] === compat(id)) ?? {};
    return { id, token: String(payload['token']), nonce };
  }

  const callback = (interaction: Json | { id: string; token: string }, body: unknown, query = '') =>
    asBot(
      null,
      'POST',
      `/interactions/${String(interaction.id)}/${String(interaction.token)}/callback${query}`,
      body,
    );

  function eventsOf(id: string): Event[] {
    return events.filter(
      (e) =>
        e.data['id'] === id || (e.data['interactionMetadata'] as Json | undefined)?.['id'] === id,
    );
  }

  async function waitForEvent(id: string, event: string): Promise<Event> {
    await expect
      .poll(() => eventsOf(id).some((e) => e.event === event), { timeout: 5000 })
      .toBe(true);
    const found = eventsOf(id).find((e) => e.event === event);
    if (found === undefined) throw new Error(`No ${event} for ${id}.`);
    return found;
  }

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = as(ana);
    asLuis = as(luis);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    }>('POST', '/api/v1/guilds', { name: 'Components' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    everyoneRole = guild.body.roles.find((role) => role.isEveryone)?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    hidden = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        name: 'hidden',
        type: 'text',
      })
    ).body.id;

    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Roles',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    botId = created.body.application.id;
    token = created.body.token;
    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: String(
        DiscordPermission.VIEW_CHANNEL |
          DiscordPermission.SEND_MESSAGES |
          DiscordPermission.READ_MESSAGE_HISTORY,
      ),
    });
    expect(installed.status).toBe(201);

    const id = generate();
    await db.insert(schema.applicationCommands).values({
      id,
      applicationId: BigInt(botId),
      guildId: null,
      type: 1,
      name: 'panel',
      description: 'A panel',
      options: [],
      version: generate(),
    });
    commandId = id.toString();
    await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify({ applicationId: botId }));
    await sleep(100);

    listener = new Valkey(process.env['VALKEY_URL'] ?? '');
    listener.on('message', (channel: string, raw: string) => {
      if (channel === interactionsChannel(botId)) {
        delivered.push((JSON.parse(raw) as { d: Json }).d);
        return;
      }
      const parsed = JSON.parse(raw) as { event: string; data: Json };
      events.push({ channel, event: parsed.event, data: parsed.data });
    });
    await listener.subscribe(
      interactionsChannel(botId),
      `user:${ana.id}`,
      `user:${luis.id}`,
      `guild:${server}`,
    );
  }, 60_000);

  beforeEach(async () => {
    const keys = await valkey.keys('rl:*');
    if (keys.length > 0) await valkey.del(...keys);
  });

  afterAll(async () => {
    await listener.quit();
    await sql.end();
    valkey.disconnect();
  });

  // --- Storing and editing ---------------------------------------------------------------------

  describe('storing and editing through /api/v10', () => {
    it('v1: buttons and a menu are stored, each with its id, and come back in Discord’s shape', async () => {
      const { id, api } = await post({
        content: 'Pick your roles',
        components: [row(button('give'), button('take')), row(colours())],
      });
      expect(api['components']).toMatchObject([
        { type: 1, id: 1, components: [{ type: 2, id: 2, custom_id: 'give' }, { id: 3 }] },
        { type: 1, components: [{ type: 3, custom_id: 'colour', max_values: 2 }] },
      ]);
      const row0 = await stored(id);
      expect(row0?.components).toMatchObject([
        { type: 1, components: [{ customId: 'give' }, { customId: 'take' }] },
        { type: 1, components: [{ customId: 'colour', maxValues: 2 }] },
      ]);
      expect((row0?.flags ?? 0) & MessageFlag.IS_COMPONENTS_V2).toBe(0);
      const read = await asLuis<Message[]>('GET', `/api/v1/channels/${general}/messages?limit=5`);
      expect(read.body.find((m) => m.id === id)?.components).toHaveLength(2);
    });

    it('v2: no content, no 50006; its text displays mention like the text', async () => {
      const { id } = await post({
        flags: MessageFlag.IS_COMPONENTS_V2,
        components: [
          { type: 10, content: `Welcome <@${compat(luis.id)}>` },
          { type: 17, accent_color: 0xff0000, components: [{ type: 10, content: 'Rules' }] },
        ],
      });
      const row0 = await stored(id);
      expect(row0?.content).toBe('');
      expect((row0?.flags ?? 0) & MessageFlag.IS_COMPONENTS_V2).not.toBe(0);
      expect(row0?.mentionUserIds.map(String)).toEqual([luis.id]);
      // The bell's excerpt is the v2 text (no `content` to read).
      await expect
        .poll(async () =>
          (
            await db
              .select({ data: schema.notifications.data })
              .from(schema.notifications)
              .where(eq(schema.notifications.userId, BigInt(luis.id)))
              .limit(20)
          ).some((n) => String((n.data as Json)['excerpt']).startsWith('Welcome @')),
        )
        .toBe(true);
    });

    it('allowed_mentions narrows a text display’s mentions like the text’s', async () => {
      const { id } = await post({
        flags: MessageFlag.IS_COMPONENTS_V2,
        allowed_mentions: { parse: [] },
        components: [{ type: 10, content: `Hi <@${compat(luis.id)}>` }],
      });
      expect((await stored(id))?.mentionUserIds).toEqual([]);
    });

    it('what doesn’t fit: Discord’s 50035 with the field; nothing at all: 50006', async () => {
      const send = (body: Json) => bot('POST', `/channels/${compat(general)}/messages`, body);
      const v2WithContent = await send({
        content: 'x',
        flags: MessageFlag.IS_COMPONENTS_V2,
        components: [{ type: 10, content: 'y' }],
      });
      expect(v2WithContent.body).toMatchObject({ code: 50035, errors: { content: {} } });
      const sixRows = await send({
        components: Array.from({ length: 6 }, (_, i) => row(button(`b${String(i)}`))),
      });
      expect(sixRows.body).toMatchObject({ code: 50035, errors: { components: {} } });
      const textWithoutFlag = await send({ components: [{ type: 10, content: 'x' }] });
      expect(textWithoutFlag.body).toMatchObject({ code: 50035 });
      const unknownFile = await send({
        flags: MessageFlag.IS_COMPONENTS_V2,
        components: [{ type: 13, file: { url: 'attachment://missing.pdf' } }],
      });
      expect(unknownFile.body).toMatchObject({ code: 50035, errors: { components: {} } });
      expect((await send({ components: [] })).body).toMatchObject({ code: 50006 });
    });

    it('editing: without flags the message’s own decides; the v2 flag can’t be removed', async () => {
      const v1 = await post({ content: 'v1', components: [row(button('one'))] });
      const edit = (id: string, body: Json) =>
        bot('PATCH', `/channels/${compat(general)}/messages/${compat(id)}`, body);
      // A text display without the flag, on a v1 message: refused.
      expect((await edit(v1.id, { components: [{ type: 10, content: 'x' }] })).body).toMatchObject({
        code: 50035,
      });
      // Components changed, content kept.
      const changed = await edit(v1.id, { components: [row(button('two'))] });
      expect(changed.status).toBe(200);
      expect(changed.body).toMatchObject({
        content: 'v1',
        components: [{ components: [{ custom_id: 'two' }] }],
      });
      // Removed: an empty list.
      expect((await edit(v1.id, { components: [] })).body).toMatchObject({ components: [] });
      expect((await stored(v1.id))?.components).toBeNull();

      const v2 = await post({
        flags: MessageFlag.IS_COMPONENTS_V2,
        components: [{ type: 10, content: 'v2' }],
      });
      expect((await edit(v2.id, { flags: 0 })).body).toMatchObject({
        code: 50035,
        errors: { flags: {} },
      });
      expect((await edit(v2.id, { content: 'text' })).body).toMatchObject({
        code: 50035,
        errors: { content: {} },
      });
      // Without flags, its v2 is what counts: 40 components fit, not only rows.
      const more = await edit(v2.id, {
        components: [{ type: 10, content: 'a' }, { type: 14 }, { type: 10, content: 'b' }],
      });
      expect(more.status).toBe(200);
      expect(more.body['flags']).toBe(MessageFlag.IS_COMPONENTS_V2);
      // Removing every component leaves nothing to show.
      expect((await edit(v2.id, { components: [] })).body).toMatchObject({ code: 50006 });
    });

    it('a person never sends components through /api/v1', async () => {
      const answer = await asLuis('POST', `/api/v1/channels/${general}/messages`, {
        content: 'hi',
        components: [row(button('mine'))],
      });
      expect(answer.status).toBe(400);
    });

    it('AutoMod reads a v2 message’s texts', async () => {
      const rule = await asAna('POST', `/api/v1/guilds/${server}/automod/rules`, {
        name: 'No spoilers',
        type: 'keyword',
        config: { keywords: ['spoilerword'] },
        actions: [{ type: 'block' }],
      });
      expect(rule.status).toBe(201);
      try {
        const blocked = await bot('POST', `/channels/${compat(general)}/messages`, {
          flags: MessageFlag.IS_COMPONENTS_V2,
          components: [{ type: 17, components: [{ type: 10, content: 'the spoilerword is' }] }],
        });
        expect(blocked.body).toMatchObject({ code: 200000 });
        const label = await bot('POST', `/channels/${compat(general)}/messages`, {
          content: 'ok',
          components: [row(button('x', { label: 'spoilerword' }))],
        });
        expect(label.body).toMatchObject({ code: 200000 });
      } finally {
        await asAna('DELETE', `/api/v1/guilds/${server}/automod/rules/${String(rule.body['id'])}`);
      }
    });

    it('a reported v2 message keeps its components in the report', async () => {
      const { id } = await post({
        flags: MessageFlag.IS_COMPONENTS_V2,
        components: [{ type: 10, content: 'Evidence text' }],
      });
      const report = await asLuis('POST', '/api/v1/reports', {
        targetType: 'message',
        messageId: id,
        reason: 'spam',
      });
      expect(report.status).toBe(201);
      const [saved] = await db
        .select({ snapshot: schema.reports.snapshot })
        .from(schema.reports)
        .where(eq(schema.reports.messageId, BigInt(id)))
        .limit(1);
      const messages = (saved?.snapshot as { messages: Json[] }).messages;
      expect(messages.find((m) => m['id'] === id)).toMatchObject({
        content: '',
        components: [{ type: 10, content: 'Evidence text' }],
      });
    });
  });

  // --- Pressing ----------------------------------------------------------------------------------

  describe('pressing a component (type 3)', () => {
    let panel: string;

    beforeAll(async () => {
      panel = (
        await post({
          content: 'Roles',
          components: [
            row(button('give'), button('off', { disabled: true })),
            row(colours()),
            row({ type: 5, custom_id: 'who' }),
            row({ type: 8, custom_id: 'where', channel_types: [0] }),
          ],
        })
      ).id;
    });

    it('a button: the bot gets custom_id, component_type and the message; 7 updates it', async () => {
      const pressed = await press(asLuis, {
        messageId: panel,
        customId: 'give',
        componentType: 2,
      });
      expect(pressed.status).toBe(201);
      const interaction = pressed.interaction ?? {};
      expect(interaction).toMatchObject({
        type: 3,
        data: { custom_id: 'give', component_type: 2 },
        message: { id: compat(panel), content: 'Roles' },
        member: { user: { id: compat(luis.id) } },
        channel_id: compat(general),
      });

      const answer = await callback(
        interaction,
        { type: 7, data: { content: 'Given!' } },
        '?with_response=true',
      );
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({
        interaction: { type: 3 },
        resource: { type: 7, message: { id: compat(panel), content: 'Given!' } },
      });
      const updated = events.find((e) => e.event === 'MESSAGE_UPDATE' && e.data['id'] === panel);
      expect(updated?.channel).toBe(`guild:${server}`);
      expect((updated?.data as unknown as Message).components).toHaveLength(4);
      const success = await waitForEvent(String(pressed.body['id']), 'INTERACTION_SUCCESS');
      expect(success.channel).toBe(`user:${luis.id}`);
      expect(success.data).toMatchObject({ nonce: pressed.nonce, channelId: general });
      expect((await stored(panel))?.content).toBe('Given!');
    });

    it('a menu: its values; 6 acknowledges, then @original edits the component’s message', async () => {
      const pressed = await press(asLuis, {
        messageId: panel,
        customId: 'colour',
        componentType: 3,
        values: ['red', 'blue'],
      });
      const interaction = pressed.interaction ?? {};
      expect(interaction['data']).toEqual({
        custom_id: 'colour',
        component_type: 3,
        values: ['red', 'blue'],
      });
      expect((await callback(interaction, { type: 6 })).status).toBe(204);
      await waitForEvent(String(pressed.body['id']), 'INTERACTION_SUCCESS');
      const edited = await asBot(
        null,
        'PATCH',
        `/webhooks/${compat(botId)}/${String(interaction['token'])}/messages/@original`,
        { content: 'Red and blue' },
      );
      expect(edited.status).toBe(200);
      expect(edited.body['id']).toBe(compat(panel));
      expect((await stored(panel))?.content).toBe('Red and blue');
    });

    it('4 to a component: a new message, Discord’s 0, with the message it was used on', async () => {
      const pressed = await press(asLuis, { messageId: panel, customId: 'give', componentType: 2 });
      expect(
        (await callback(pressed.interaction ?? {}, { type: 4, data: { content: 'Done' } })).status,
      ).toBe(204);
      const created = await waitForEvent(String(pressed.body['id']), 'MESSAGE_CREATE');
      expect(created.data).toMatchObject({
        type: 'default',
        content: 'Done',
        applicationId: botId,
        interactionMetadata: {
          type: 3,
          name: 'give',
          userId: luis.id,
          interactedMessageId: panel,
        },
      });
    });

    it('people, roles and channels: resolved for the bot; one not seen there, refused', async () => {
      const who = await press(asLuis, {
        messageId: panel,
        customId: 'who',
        componentType: 5,
        values: [ana.id],
      });
      expect(who.status).toBe(201);
      expect(who.interaction?.['data']).toMatchObject({
        values: [compat(ana.id)],
        resolved: { users: { [compat(ana.id)]: { id: compat(ana.id) } }, members: {} },
      });
      // Carla isn't in the server: she can't be named there.
      const outsider = await press(asLuis, {
        messageId: panel,
        customId: 'who',
        componentType: 5,
        values: [carla.id],
      });
      expect(outsider.status).toBe(400);
      expect(outsider.body).toMatchObject({
        code: ErrorCode.INVALID_COMPONENT_VALUES,
        details: { problem: { code: 'unknown_reference' } },
      });
      const where = await press(asLuis, {
        messageId: panel,
        customId: 'where',
        componentType: 8,
        values: [general],
      });
      expect(where.status).toBe(201);
      expect(where.interaction?.['data']).toMatchObject({
        values: [compat(general)],
        resolved: { channels: { [compat(general)]: { type: 0 } } },
      });
    });

    it('forged: a custom ID not in the message, a disabled one, values out of the options or too many', async () => {
      const refuse = async (body: Json, status: number, code: number) => {
        const answer = await press(asLuis, { messageId: panel, ...body });
        expect(answer.status, JSON.stringify(answer.body)).toBe(status);
        expect(answer.body['code']).toBe(code);
      };
      await refuse({ customId: 'admin', componentType: 2 }, 404, ErrorCode.UNKNOWN_COMPONENT);
      await refuse({ customId: 'off', componentType: 2 }, 404, ErrorCode.UNKNOWN_COMPONENT);
      await refuse(
        { customId: 'colour', componentType: 3, values: ['purple'] },
        400,
        ErrorCode.INVALID_COMPONENT_VALUES,
      );
      await refuse(
        { customId: 'colour', componentType: 3, values: ['red', 'blue', 'green'] },
        400,
        ErrorCode.INVALID_COMPONENT_VALUES,
      );
      await refuse(
        { customId: 'who', componentType: 5, values: [ana.id, luis.id] },
        400,
        ErrorCode.INVALID_COMPONENT_VALUES,
      );
      // A person's message has no components to press.
      const own = await asLuis<{ id: string }>('POST', `/api/v1/channels/${general}/messages`, {
        content: 'mine',
      });
      await refuse(
        { messageId: own.body.id, customId: 'give', componentType: 2 },
        404,
        ErrorCode.UNKNOWN_COMPONENT,
      );
    });

    it('a deleted message, or a channel no longer seen: refused', async () => {
      const gone = await post({ content: 'Soon gone', components: [row(button('bye'))] });
      expect(
        (await bot('DELETE', `/channels/${compat(general)}/messages/${compat(gone.id)}`)).status,
      ).toBe(204);
      const deleted = await press(asLuis, {
        messageId: gone.id,
        customId: 'bye',
        componentType: 2,
      });
      expect(deleted.status).toBe(404);
      expect(deleted.body['code']).toBe(ErrorCode.UNKNOWN_COMPONENT);

      const there = await post({ content: 'Hidden', components: [row(button('peek'))] }, hidden);
      expect(
        (
          await asAna('PUT', `/api/v1/channels/${hidden}/permissions/${everyoneRole}`, {
            targetType: 'role',
            allow: '0',
            deny: String(Permission.VIEW_CHANNEL),
          })
        ).status,
      ).toBe(204);
      const unseen = await press(asLuis, {
        channelId: hidden,
        messageId: there.id,
        customId: 'peek',
        componentType: 2,
      });
      expect(unseen.status).toBe(404);
      expect(unseen.body['code']).toBe(ErrorCode.UNKNOWN_CHANNEL);
    });

    it('nothing in 3 s: INTERACTION_FAILURE with timeout, to whoever pressed', async () => {
      const pressed = await press(asLuis, { messageId: panel, customId: 'give', componentType: 2 });
      const failure = await waitForEvent(String(pressed.body['id']), 'INTERACTION_FAILURE');
      expect(failure.channel).toBe(`user:${luis.id}`);
      expect(failure.data).toMatchObject({ reason: 'timeout', nonce: pressed.nonce });
      expect((await callback(pressed.interaction ?? {}, { type: 6 })).body).toMatchObject({
        code: 10062,
      });
    }, 10_000);

    it('a suspended bot: its components can’t be pressed', async () => {
      await db
        .update(schema.applications)
        .set({ suspendedAt: new Date(), suspensionReason: 'spam' })
        .where(eq(schema.applications.id, BigInt(botId)));
      await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify({ applicationId: botId }));
      await sleep(100);
      try {
        const answer = await press(asLuis, {
          messageId: panel,
          customId: 'give',
          componentType: 2,
        });
        expect(answer.status).toBe(404);
        expect(answer.body['code']).toBe(ErrorCode.UNKNOWN_COMPONENT);
      } finally {
        await db
          .update(schema.applications)
          .set({ suspendedAt: null, suspensionReason: null })
          .where(eq(schema.applications.id, BigInt(botId)));
        await valkey.publish(
          COMMANDS_INVALIDATION_CHANNEL,
          JSON.stringify({ applicationId: botId }),
        );
        await sleep(100);
      }
    });
  });

  // --- Ephemeral --------------------------------------------------------------------------------

  describe('the components of an ephemeral message', () => {
    it('only its person presses them; 7 rewrites it in Valkey, only to them', async () => {
      const used = await useCommand();
      expect(
        (
          await callback(used, {
            type: 4,
            data: { content: 'Only you', flags: 64, components: [row(button('mine'))] },
          })
        ).status,
      ).toBe(204);
      const created = await waitForEvent(used.id, 'EPHEMERAL_MESSAGE_CREATE');
      const ephemeral = created.data as unknown as Message;
      expect(ephemeral.components).toHaveLength(1);

      const stranger = await press(asLuis, {
        messageId: ephemeral.id,
        ephemeral: true,
        customId: 'mine',
        componentType: 2,
      });
      expect(stranger.status).toBe(404);
      expect(stranger.body['code']).toBe(ErrorCode.UNKNOWN_COMPONENT);

      const pressed = await press(asAna, {
        messageId: ephemeral.id,
        ephemeral: true,
        customId: 'mine',
        componentType: 2,
      });
      expect(pressed.status).toBe(201);
      expect(pressed.interaction?.['message']).toMatchObject({
        id: compat(ephemeral.id),
        flags: 64,
      });
      expect(
        (await callback(pressed.interaction ?? {}, { type: 7, data: { content: 'Pressed' } }))
          .status,
      ).toBe(204);
      const update = events.find(
        (e) => e.event === 'EPHEMERAL_MESSAGE_UPDATE' && e.data['id'] === ephemeral.id,
      );
      expect(update?.channel).toBe(`user:${ana.id}`);
      expect(update?.data).toMatchObject({ content: 'Pressed', components: [{ type: 1 }] });
    });
  });

  // --- Modals -----------------------------------------------------------------------------------

  describe('modals (callback 9 and type 5)', () => {
    const form = {
      custom_id: 'feedback',
      title: 'Feedback',
      components: [
        {
          type: 18,
          label: 'Name',
          component: { type: 4, custom_id: 'name', style: 1, min_length: 2, max_length: 20 },
        },
        {
          type: 1,
          components: [{ type: 4, custom_id: 'about', style: 2, label: 'About', required: false }],
        },
        {
          type: 18,
          label: 'Colour',
          component: {
            type: 3,
            custom_id: 'colour',
            options: [
              { label: 'Red', value: 'red' },
              { label: 'Blue', value: 'blue' },
            ],
          },
        },
      ],
    };

    const submit = (who: ReturnType<typeof as>, interactionId: string, fields: Json[]) =>
      who('POST', '/api/v1/interactions', {
        kind: 'modal_submit',
        interactionId,
        fields,
        nonce: 'modal-tab',
      });

    it('from a command: INTERACTION_MODAL to its tab, sent once, the bot gets what was written', async () => {
      const used = await useCommand();
      expect((await callback(used, { type: 9, data: form })).status).toBe(204);
      const opened = await waitForEvent(used.id, 'INTERACTION_MODAL');
      expect(opened.channel).toBe(`user:${ana.id}`);
      expect(opened.data).toMatchObject({
        nonce: used.nonce,
        customId: 'feedback',
        title: 'Feedback',
        components: [
          { type: 18, component: { type: 4, customId: 'name' } },
          { type: 18, label: 'About', fromActionRow: true },
          { type: 18, component: { type: 3 } },
        ],
      });
      await waitForEvent(used.id, 'INTERACTION_SUCCESS');
      // After a modal, the token's routes are Discord's 10015.
      expect(
        (await asBot(null, 'POST', `/webhooks/${compat(botId)}/${used.token}`, { content: 'x' }))
          .body,
      ).toMatchObject({ code: 10015 });

      // Someone else can't send it (and doesn't spend it).
      const stranger = await submit(asLuis, used.id, [{ customId: 'name', value: 'Luis' }]);
      expect(stranger.status).toBe(404);
      expect(stranger.body['code']).toBe(ErrorCode.UNKNOWN_MODAL);
      // A field that doesn't fit: 2113, and the modal stays open.
      const short = await submit(asAna, used.id, [
        { customId: 'name', value: 'A' },
        { customId: 'colour', values: ['red'] },
      ]);
      expect(short.status).toBe(400);
      expect(short.body).toMatchObject({
        code: ErrorCode.INVALID_MODAL_FIELDS,
        details: { problem: { code: 'too_short', customId: 'name' } },
      });
      const forged = await submit(asAna, used.id, [
        { customId: 'name', value: 'Ana' },
        { customId: 'colour', values: ['purple'] },
      ]);
      expect(forged.body).toMatchObject({ details: { problem: { code: 'not_an_option' } } });

      const sent = await submit(asAna, used.id, [
        { customId: 'name', value: 'Ana' },
        { customId: 'colour', values: ['blue'] },
      ]);
      expect(sent.status).toBe(201);
      const id = String(sent.body['id']);
      await expect.poll(() => delivered.some((d) => d['id'] === compat(id))).toBe(true);
      const interaction = delivered.find((d) => d['id'] === compat(id)) ?? {};
      expect(interaction).toMatchObject({
        type: 5,
        data: {
          custom_id: 'feedback',
          components: [
            { type: 18, component: { type: 4, custom_id: 'name', value: 'Ana' } },
            // The older form goes back as it came: a row with the text input.
            { type: 1, components: [{ type: 4, custom_id: 'about', value: '' }] },
            { type: 18, component: { type: 3, custom_id: 'colour', values: ['blue'] } },
          ],
        },
      });
      expect(interaction).not.toHaveProperty('message');
      expect(await valkey.exists(interactionModalKey(used.id))).toBe(0);
      // Sent once.
      const again = await submit(asAna, used.id, [
        { customId: 'name', value: 'Ana' },
        { customId: 'colour', values: ['blue'] },
      ]);
      expect(again.status).toBe(404);
      expect(again.body['code']).toBe(ErrorCode.UNKNOWN_MODAL);

      // After a submit from a command: 4 and 5, never 6, 7 or another modal.
      expect((await callback(interaction, { type: 7, data: { content: 'x' } })).body).toMatchObject(
        {
          code: 50035,
        },
      );
      expect((await callback(interaction, { type: 9, data: form })).body).toMatchObject({
        code: 50035,
      });
      expect(
        (await callback(interaction, { type: 4, data: { content: 'Thanks Ana' } })).status,
      ).toBe(204);
      const thanks = await waitForEvent(id, 'MESSAGE_CREATE');
      expect(thanks.data).toMatchObject({
        type: 'default',
        interactionMetadata: { type: 5, name: 'feedback' },
      });
    });

    it('a modal never opened: refused', async () => {
      const answer = await submit(asAna, generate().toString(), [{ customId: 'name', value: 'x' }]);
      expect(answer.status).toBe(404);
      expect(answer.body['code']).toBe(ErrorCode.UNKNOWN_MODAL);
    });

    it('from a button: the bot gets the message too, and 7 updates the button’s message', async () => {
      const panel = await post({ content: 'Tell us', components: [row(button('open'))] });
      const pressed = await press(asLuis, {
        messageId: panel.id,
        customId: 'open',
        componentType: 2,
      });
      expect((await callback(pressed.interaction ?? {}, { type: 9, data: form })).status).toBe(204);
      const sent = await submit(asLuis, String(pressed.body['id']), [
        { customId: 'name', value: 'Luis' },
        { customId: 'about', value: 'Hi' },
        { customId: 'colour', values: ['red'] },
      ]);
      expect(sent.status).toBe(201);
      const id = String(sent.body['id']);
      await expect.poll(() => delivered.some((d) => d['id'] === compat(id))).toBe(true);
      const interaction = delivered.find((d) => d['id'] === compat(id)) ?? {};
      expect(interaction).toMatchObject({ type: 5, message: { id: compat(panel.id) } });
      expect(
        (
          await callback(interaction, {
            type: 7,
            data: { content: 'Thanks, Luis', components: [] },
          })
        ).status,
      ).toBe(204);
      await waitForEvent(id, 'INTERACTION_SUCCESS');
      expect(await stored(panel.id)).toMatchObject({ content: 'Thanks, Luis', components: null });
    });
  });
});
