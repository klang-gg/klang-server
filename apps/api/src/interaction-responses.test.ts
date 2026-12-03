import { schema, eq } from '@klang/db';
import {
  CommandOptionType as T,
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  MessageFlag,
  Permission,
  fromAnyId,
  generate,
  interactionsChannel,
  toCompatId,
  type CommandOption,
  type CreatedApplication,
  type GuildBot,
  type Message,
} from '@klang/shared';
import {
  COMMANDS_INVALIDATION_CHANNEL,
  INTERACTION_DEADLINES_KEY,
  answerDeadlineMember,
  ephemeralMessageKey,
  interactionAckKey,
  interactionKey,
  parseInteractionRecord,
} from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * A bot's answer to an interaction (Klang 0.0.26, U6; docs/12, 6.4 and 12.4; docs/03, commands
 * and interactions) against the API of the `.env`: the callback (4, 5 and 8, the wrong types,
 * twice, a wrong token, too late), the application's webhook routes with the token (`@original`
 * and the follow-ups), the ephemeral messages (never stored, only to the person), the timeout
 * sweep, and the permission and AutoMod decisions. The bot is played with `fetch` (the
 * acceptance with discord.js and discord.py is apart); the person's events are read from
 * Valkey's channels, which is what the gateway forwards.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'a-long-enough-password';

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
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
      username: `r${suffix}`,
      displayName: 'Answers tester',
      email: `r${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) throw new Error(`Could not register (${String(registration.status)}).`);
  return { cookie, id: me.id, username: `r${suffix}` };
}

function as(user: User) {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        'accept-language': 'es-ES',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

/** A request as a bot library sends it to the interaction routes: no `Authorization`. */
async function asApp<T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

async function insertCommand(
  applicationId: string,
  seed: { name: string; type?: 1 | 2 | 3; options?: CommandOption[] },
): Promise<string> {
  const id = generate();
  await db.insert(schema.applicationCommands).values({
    id,
    applicationId: BigInt(applicationId),
    guildId: null,
    type: seed.type ?? 1,
    name: seed.name,
    description: (seed.type ?? 1) === 1 ? 'A command' : '',
    options: seed.options ?? [],
    version: generate(),
  });
  return id.toString();
}

describe('a bot answering an interaction', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let botId: string;
  let managedRole: string;
  const commands: Record<string, string> = {};
  let listener: Valkey;
  const delivered: Json[] = [];
  const events: Event[] = [];

  async function versionOf(id: string): Promise<string> {
    const [row] = await db
      .select({ version: schema.applicationCommands.version })
      .from(schema.applicationCommands)
      .where(eq(schema.applicationCommands.id, BigInt(id)))
      .limit(1);
    return row?.version.toString() ?? '';
  }

  /** Ana uses a command; the interaction as the bot got it (with its token). */
  async function use(
    command: string,
    extra: Json = {},
  ): Promise<{ id: string; token: string; nonce: string }> {
    const nonce = `n-${Math.random().toString(36).slice(2, 10)}`;
    const answer = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
      kind: 'command',
      commandId: commands[command],
      commandVersion: await versionOf(commands[command] ?? '0'),
      channelId: general,
      nonce,
      ...extra,
    });
    expect(answer.status).toBe(201);
    const id = answer.body.id;
    await expect.poll(() => delivered.some((d) => d['id'] === compat(id))).toBe(true);
    const payload = delivered.find((d) => d['id'] === compat(id)) ?? {};
    return { id, token: String(payload['token']), nonce };
  }

  const callback = (interaction: { id: string; token: string }, body: unknown, query = '') =>
    asApp(
      'POST',
      `/interactions/${compat(interaction.id)}/${interaction.token}/callback${query}`,
      body,
    );

  const hook = <T = Json>(
    interaction: { token: string },
    method: string,
    path: string,
    body?: unknown,
  ) => asApp<T>(method, `/webhooks/${compat(botId)}/${interaction.token}${path}`, body);

  /** The events published for this interaction (by its id, or its messages'). */
  function eventsOf(id: string): Event[] {
    return events.filter(
      (e) =>
        e.data['id'] === id || (e.data['interactionMetadata'] as Json | undefined)?.['id'] === id,
    );
  }

  async function waitForEvent(id: string, event: string, count = 1): Promise<Event[]> {
    await expect
      .poll(() => eventsOf(id).filter((e) => e.event === event).length, { timeout: 3000 })
      .toBeGreaterThanOrEqual(count);
    return eventsOf(id).filter((e) => e.event === event);
  }

  async function storedMessage(id: string) {
    const [row] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, BigInt(id)))
      .limit(1);
    return row ?? null;
  }

  async function clearLimits(): Promise<void> {
    await valkey.del(
      `rl:global:${ana.id}`,
      `rl:interaction:${ana.id}`,
      `rl:interaction-autocomplete:${ana.id}`,
    );
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser(), createUser()]);
    asAna = as(ana);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const guild = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Answers' },
    );
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await as(luis)('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);

    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Dado',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    botId = created.body.application.id;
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
    managedRole = installed.body.roleId ?? '';

    commands['dado'] = await insertCommand(botId, {
      name: 'dado',
      options: [{ type: T.INTEGER, name: 'caras', description: 'Caras', required: true }],
    });
    commands['buscar'] = await insertCommand(botId, {
      name: 'buscar',
      options: [{ type: T.STRING, name: 'texto', description: 'Texto', autocomplete: true }],
    });
    commands['Saludar'] = await insertCommand(botId, { name: 'Saludar', type: 2 });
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
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    await listener.quit();
    await sql.end();
    valkey.disconnect();
  });

  describe('the callback', () => {
    it('4: a message in the channel, from the bot, with what was used; then SUCCESS to Ana', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const answer = await callback(interaction, { type: 4, data: { content: '🎲 4' } });
      expect(answer.status).toBe(204);

      const [created] = await waitForEvent(interaction.id, 'MESSAGE_CREATE');
      const message = created?.data as unknown as Message;
      expect(created?.channel).toBe(`guild:${server}`);
      expect(message.content).toBe('🎲 4');
      expect(message.author?.id).toBe(botId);
      expect(message.type).toBe('chat_input_command');
      expect(message.applicationId).toBe(botId);
      expect(message.interactionMetadata).toMatchObject({
        id: interaction.id,
        type: 2,
        userId: ana.id,
        name: 'dado',
        user: { id: ana.id, username: ana.username },
      });
      // The tab's nonce is the person's, not the channel's.
      expect(message.nonce).toBeUndefined();

      const [success] = await waitForEvent(interaction.id, 'INTERACTION_SUCCESS');
      expect(success?.channel).toBe(`user:${ana.id}`);
      expect(success?.data).toEqual({
        id: interaction.id,
        nonce: interaction.nonce,
        channelId: general,
        applicationId: botId,
      });
      // The message first, then the end of "sending…".
      expect(events.findIndex((e) => e === created)).toBeLessThan(
        events.findIndex((e) => e === success),
      );

      // Stored, with its columns, and read back by the app and by the bot.
      const row = await storedMessage(message.id);
      expect(row?.type).toBe('chat_input_command');
      expect(row?.applicationId?.toString()).toBe(botId);
      expect(row?.interactionMetadata).toEqual({
        id: interaction.id,
        type: 2,
        userId: ana.id,
        name: 'dado',
      });
      const history = await asAna<Message[]>('GET', `/api/v1/channels/${general}/messages?limit=5`);
      const read = history.body.find((m) => m.id === message.id);
      expect(read?.applicationId).toBe(botId);
      expect(read?.interactionMetadata?.user?.id).toBe(ana.id);

      // The record says it was answered, and the deadline is gone.
      const record = parseInteractionRecord(await valkey.get(interactionKey(interaction.id)));
      expect(record?.answered).toBe(true);
      expect(record?.originalMessageId).toBe(message.id);
      expect(
        await valkey.zscore(INTERACTION_DEADLINES_KEY, answerDeadlineMember(interaction.id)),
      ).toBeNull();
    });

    it('?with_response=true (discord.py sends 1): the interaction and the message', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const answer = await callback(
        interaction,
        { type: 4, data: { content: 'con respuesta' } },
        '?with_response=1',
      );
      expect(answer.status).toBe(200);
      const body = answer.body as {
        interaction: Json;
        resource: { type: number; message: Json };
      };
      expect(body.interaction).toMatchObject({
        id: compat(interaction.id),
        type: 2,
        response_message_loading: false,
        response_message_ephemeral: false,
      });
      expect(body.resource.type).toBe(4);
      expect(body.resource.message).toMatchObject({
        content: 'con respuesta',
        type: 20,
        application_id: compat(botId),
        webhook_id: compat(botId),
        author: { id: compat(botId), bot: true },
        interaction_metadata: {
          id: compat(interaction.id),
          type: 2,
          user: { id: compat(ana.id) },
          authorizing_integration_owners: { '0': compat(server) },
        },
        interaction: { id: compat(interaction.id), type: 2, name: 'dado' },
      });
      expect(body.interaction['response_message_id']).toBe(body.resource.message['id']);
    });

    it('twice: 40060; a wrong token or id: 10062; type 1, a component type or none: 50035', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 2 }] });
      const wrongToken = { ...interaction, token: 'x'.repeat(96) };
      expect((await callback(wrongToken, { type: 4, data: { content: 'x' } })).body).toMatchObject({
        code: 10062,
      });
      const shortToken = { ...interaction, token: 'abc' };
      expect((await callback(shortToken, { type: 4, data: { content: 'x' } })).status).toBe(404);
      const unknown = { ...interaction, id: generate().toString() };
      expect((await callback(unknown, { type: 4, data: { content: 'x' } })).body).toMatchObject({
        code: 10062,
      });

      // A command takes 4, 5 and (0.0.27) 9; 6 and 7 are a component's.
      for (const type of [1, 6, 7, 8]) {
        const wrong = await callback(interaction, { type, data: {} });
        expect(wrong.status).toBe(400);
        expect(wrong.body).toMatchObject({ code: 50035, errors: { type: {} } });
      }
      const badModal = await callback(interaction, { type: 9, data: {} });
      expect(badModal.body).toMatchObject({ code: 50035, errors: { data: { title: {} } } });
      const empty = await callback(interaction, { type: 4, data: { content: '' } });
      expect(empty.body).toMatchObject({ code: 50006 });
      const tooLong = await callback(interaction, { type: 4, data: { content: 'a'.repeat(4001) } });
      expect(tooLong.body).toMatchObject({ code: 50035 });

      expect((await callback(interaction, { type: 4, data: { content: 'uno' } })).status).toBe(204);
      const again = await callback(interaction, { type: 4, data: { content: 'dos' } });
      expect(again.status).toBe(400);
      expect(again.body).toMatchObject({ code: 40060 });
      const deferred = await callback(interaction, { type: 5 });
      expect(deferred.body).toMatchObject({ code: 40060 });
    });

    it('after the 3 seconds: 10062, and Ana is told once ("the app didn’t respond")', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 3 }] });
      // Its deadline, already gone (as if 3 s had passed), out of the sweep's reach.
      await valkey.zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(interaction.id));
      const record = parseInteractionRecord(await valkey.get(interactionKey(interaction.id)));
      await valkey.set(
        interactionKey(interaction.id),
        JSON.stringify({ ...record, deadline: Date.now() - 1 }),
        'KEEPTTL',
      );
      const late = await callback(interaction, { type: 4, data: { content: 'tarde' } });
      expect(late.status).toBe(404);
      expect(late.body).toMatchObject({ code: 10062 });
      const [failure] = await waitForEvent(interaction.id, 'INTERACTION_FAILURE');
      expect(failure?.channel).toBe(`user:${ana.id}`);
      expect(failure?.data).toMatchObject({ reason: 'timeout', nonce: interaction.nonce });
      expect((await callback(interaction, { type: 5 })).body).toMatchObject({ code: 10062 });
      await sleep(200);
      expect(
        eventsOf(interaction.id).filter((e) => e.event === 'INTERACTION_FAILURE'),
      ).toHaveLength(1);
      expect(eventsOf(interaction.id).some((e) => e.event === 'MESSAGE_CREATE')).toBe(false);
    });

    it('the bot no longer sees the channel: its error, and it can try again within the 3 s', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 4 }] });
      const hide = (deny: bigint) =>
        asAna('PUT', `/api/v1/channels/${general}/permissions/${managedRole}`, {
          targetType: 'role',
          allow: '0',
          deny: String(deny),
        });
      expect((await hide(Permission.VIEW_CHANNEL)).status).toBe(204);
      const blind = await callback(interaction, { type: 4, data: { content: 'no veo' } });
      expect(blind.status).toBe(404);
      expect(blind.body).toMatchObject({ code: 10003 });
      // Without SEND_MESSAGES it answers anyway, as in Discord: Ana chose to use it there.
      expect((await hide(Permission.SEND_MESSAGES)).status).toBe(204);
      const answered = await callback(interaction, { type: 4, data: { content: 'sí veo' } });
      expect(answered.status).toBe(204);
      expect((await waitForEvent(interaction.id, 'MESSAGE_CREATE'))[0]?.data['content']).toBe(
        'sí veo',
      );
      expect(
        (await asAna('DELETE', `/api/v1/channels/${general}/permissions/${managedRole}`)).status,
      ).toBe(204);
    });

    it('AutoMod reads the bot’s answers like its messages; the ephemeral ones, nobody else reads', async () => {
      const rule = await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/automod/rules`, {
        name: 'Palabras',
        type: 'keyword',
        config: { keywords: ['prohibido'] },
        actions: [{ type: 'block' }],
      });
      expect(rule.status).toBe(201);
      try {
        const interaction = await use('dado', { options: [{ name: 'caras', value: 5 }] });
        const blocked = await callback(interaction, {
          type: 4,
          data: { content: 'algo prohibido' },
        });
        expect(blocked.body).toMatchObject({ code: 200000 });
        const ephemeral = await callback(interaction, {
          type: 4,
          data: { content: 'algo prohibido', flags: 64 },
        });
        expect(ephemeral.status).toBe(204);
        await waitForEvent(interaction.id, 'EPHEMERAL_MESSAGE_CREATE');
      } finally {
        await asAna('DELETE', `/api/v1/guilds/${server}/automod/rules/${rule.body.id}`);
      }
    });
  });

  describe('ephemeral', () => {
    it('never stored, only to Ana (with her nonce), and edited and deleted by the token', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const answer = await callback(
        interaction,
        { type: 4, data: { content: 'solo tú', flags: 64, embeds: [{ title: 'Tirada' }] } },
        '?with_response=true',
      );
      expect(answer.status).toBe(200);
      expect((answer.body as { interaction: Json }).interaction['response_message_ephemeral']).toBe(
        true,
      );
      // The tab's nonce is only the person's: the bot gets the message without it (U8's fix).
      const resource = (answer.body as { resource: { message: Json } }).resource.message;
      expect(resource['flags']).toBe(64);
      expect(resource).not.toHaveProperty('nonce');

      const [created] = await waitForEvent(interaction.id, 'EPHEMERAL_MESSAGE_CREATE');
      const message = created?.data as unknown as Message;
      expect(created?.channel).toBe(`user:${ana.id}`);
      expect(message.flags & MessageFlag.EPHEMERAL).toBe(MessageFlag.EPHEMERAL);
      expect(message.nonce).toBe(interaction.nonce);
      expect(message.richEmbeds?.[0]?.title).toBe('Tirada');
      expect(message.interactionMetadata?.user?.id).toBe(ana.id);
      await waitForEvent(interaction.id, 'INTERACTION_SUCCESS');
      expect(await storedMessage(message.id)).toBeNull();
      expect(
        events.filter(
          (e) => e.channel !== `user:${ana.id}` && eventsOf(interaction.id).includes(e),
        ),
      ).toEqual([]);

      const read = await hook(interaction, 'GET', '/messages/@original');
      expect(read.body).toMatchObject({ id: compat(message.id), content: 'solo tú', flags: 64 });
      const edited = await hook(interaction, 'PATCH', '/messages/@original', {
        content: 'editado',
      });
      expect(edited.body).toMatchObject({ content: 'editado', flags: 64 });
      const [update] = await waitForEvent(interaction.id, 'EPHEMERAL_MESSAGE_UPDATE');
      expect(update?.channel).toBe(`user:${ana.id}`);
      expect(update?.data['content']).toBe('editado');
      expect((update?.data['richEmbeds'] as Json[])[0]?.['title']).toBe('Tirada');
      expect(await valkey.pttl(ephemeralMessageKey(message.id))).toBeGreaterThan(0);

      expect((await hook(interaction, 'DELETE', '/messages/@original')).status).toBe(204);
      await expect
        .poll(() =>
          events.find((e) => e.event === 'EPHEMERAL_MESSAGE_DELETE' && e.data['id'] === message.id),
        )
        .toMatchObject({ channel: `user:${ana.id}`, data: { id: message.id, channelId: general } });
      expect(await valkey.get(ephemeralMessageKey(message.id))).toBeNull();
      expect((await hook(interaction, 'GET', '/messages/@original')).body).toMatchObject({
        code: 10008,
      });
    });
  });

  describe('"thinking…"', () => {
    it('5 then PATCH @original: only Ana sees "thinking…"; the channel gets the message', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      const deferred = await callback(interaction, { type: 5 }, '?with_response=true');
      expect(deferred.status).toBe(200);
      expect((deferred.body as { interaction: Json }).interaction).toMatchObject({
        response_message_loading: true,
        response_message_ephemeral: false,
      });
      const [thinking] = await waitForEvent(interaction.id, 'INTERACTION_DEFERRED');
      expect(thinking?.channel).toBe(`user:${ana.id}`);
      expect(thinking?.data).toMatchObject({ ephemeral: false, nonce: interaction.nonce });
      expect(eventsOf(interaction.id).filter((e) => e.channel !== `user:${ana.id}`)).toEqual([]);
      // Its 3 s are over for the sweep; its 15 minutes, not.
      expect(
        await valkey.zscore(INTERACTION_DEADLINES_KEY, answerDeadlineMember(interaction.id)),
      ).toBeNull();
      expect(await valkey.zscore(INTERACTION_DEADLINES_KEY, `d:${interaction.id}`)).not.toBeNull();
      expect((await hook(interaction, 'GET', '/messages/@original')).body).toMatchObject({
        code: 10008,
      });

      const edited = await hook(interaction, 'PATCH', '/messages/@original', {
        content: '🎲 5',
      });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({ content: '🎲 5', type: 20 });
      const [created] = await waitForEvent(interaction.id, 'MESSAGE_CREATE');
      const [success] = await waitForEvent(interaction.id, 'INTERACTION_SUCCESS');
      expect(events.findIndex((e) => e === created)).toBeLessThan(
        events.findIndex((e) => e === success),
      );
      expect(await valkey.zscore(INTERACTION_DEADLINES_KEY, `d:${interaction.id}`)).toBeNull();

      const again = await hook(interaction, 'PATCH', '/messages/@original', {
        content: '🎲 6',
      });
      expect(again.body).toMatchObject({ id: edited.body['id'], content: '🎲 6' });
      const [update] = await waitForEvent(interaction.id, 'MESSAGE_UPDATE');
      expect(update?.data['content']).toBe('🎲 6');
      expect(update?.data['interactionMetadata']).toMatchObject({ user: { id: ana.id } });
      expect((await hook(interaction, 'GET', '/messages/@original')).body).toMatchObject({
        content: '🎲 6',
      });
    });

    it('5 ephemeral then a follow-up: the follow-up is @original, only for Ana', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      expect((await callback(interaction, { type: 5, data: { flags: 64 } })).status).toBe(204);
      const [thinking] = await waitForEvent(interaction.id, 'INTERACTION_DEFERRED');
      expect(thinking?.data['ephemeral']).toBe(true);
      const followUp = await hook(interaction, 'POST', '?wait=true', { content: 'listo' });
      expect(followUp.status).toBe(200);
      expect(followUp.body).toMatchObject({ content: 'listo', flags: 64 });
      expect(followUp.body).not.toHaveProperty('nonce');
      const [created] = await waitForEvent(interaction.id, 'EPHEMERAL_MESSAGE_CREATE');
      expect(created?.data['nonce']).toBe(interaction.nonce);
      expect((await hook(interaction, 'GET', '/messages/@original')).body).toMatchObject({
        id: followUp.body['id'],
      });
    });

    it('5 then DELETE @original: the "thinking…" ends, nothing is written', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      await callback(interaction, { type: 5 });
      expect((await hook(interaction, 'DELETE', '/messages/@original')).status).toBe(204);
      await waitForEvent(interaction.id, 'INTERACTION_SUCCESS');
      expect(eventsOf(interaction.id).some((e) => e.event === 'MESSAGE_CREATE')).toBe(false);
    });
  });

  describe('follow-ups', () => {
    it('before the callback, 10015; after it, messages of the interaction to edit and delete', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      expect(
        (await hook(interaction, 'POST', '?wait=true', { content: 'pronto' })).body,
      ).toMatchObject({
        code: 10015,
      });
      await callback(interaction, { type: 4, data: { content: 'primero' } });

      const followUp = await hook(interaction, 'POST', '?wait=true', {
        content: 'diez segundos después',
      });
      expect(followUp.status).toBe(200);
      expect(followUp.body).toMatchObject({
        content: 'diez segundos después',
        type: 20,
        interaction_metadata: { id: compat(interaction.id) },
      });
      const followUpId = internal(followUp.body['id']);
      expect((await storedMessage(followUpId))?.interactionMetadata?.id).toBe(interaction.id);
      expect((await hook(interaction, 'POST', '', { content: 'sin esperar' })).status).toBe(204);

      const edited = await hook(interaction, 'PATCH', `/messages/${String(followUp.body['id'])}`, {
        content: 'editado',
      });
      expect(edited.body).toMatchObject({ content: 'editado' });
      const read = await hook(interaction, 'GET', `/messages/${followUpId}`);
      expect(read.body).toMatchObject({ content: 'editado' });

      // Its bucket (5 every 2 s, like a webhook's) is spent by now: emptied for the rest.
      await valkey.del('rl:bot-interaction-webhook:' + interaction.id);
      // A message that isn't this interaction's: 10008, even the channel's.
      const other = await asAna<Message>('POST', `/api/v1/channels/${general}/messages`, {
        content: 'de Ana',
      });
      expect(
        (await hook(interaction, 'PATCH', `/messages/${other.body.id}`, { content: 'x' })).body,
      ).toMatchObject({
        code: 10008,
      });
      expect((await hook(interaction, 'DELETE', `/messages/${other.body.id}`)).body).toMatchObject({
        code: 10008,
      });

      expect((await hook(interaction, 'DELETE', `/messages/${followUpId}`)).status).toBe(204);
      await expect
        .poll(() => events.find((e) => e.event === 'MESSAGE_DELETE' && e.data['id'] === followUpId))
        .toBeTruthy();
      expect((await storedMessage(followUpId))?.deletedAt).not.toBeNull();

      await valkey.del('rl:bot-interaction-webhook:' + interaction.id);
      const ephemeral = await hook(interaction, 'POST', '?wait=true', {
        content: 'solo para Ana',
        flags: 64,
      });
      expect(ephemeral.body).toMatchObject({ flags: 64 });
      const ephemeralId = internal(ephemeral.body['id']);
      expect(await storedMessage(ephemeralId)).toBeNull();
      await expect
        .poll(() =>
          events.find(
            (e) => e.event === 'EPHEMERAL_MESSAGE_CREATE' && e.data['id'] === ephemeralId,
          ),
        )
        .toMatchObject({ channel: `user:${ana.id}` });
    });

    it('a token that isn’t an interaction’s, or another application’s id: 10015', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      await callback(interaction, { type: 4, data: { content: 'hola' } });
      expect(
        (await hook({ token: 'y'.repeat(96) }, 'GET', '/messages/@original')).body,
      ).toMatchObject({
        code: 10015,
      });
      const otherApp = await asApp(
        'GET',
        `/webhooks/${compat(ana.id)}/${interaction.token}/messages/@original`,
      );
      expect(otherApp.body).toMatchObject({ code: 10015 });
      expect((await hook(interaction, 'GET', '')).body).toMatchObject({
        type: 3,
        id: compat(botId),
        application_id: compat(botId),
        channel_id: compat(general),
      });
      // The same routes without the version (Discord's `/api/webhooks/…`) too.
      const plain = await fetch(
        `${API}/api/webhooks/${compat(botId)}/${interaction.token}/messages/@original`,
      );
      expect(((await plain.json()) as Json)['content']).toBe('hola');
    });
  });

  describe('autocomplete', () => {
    it('8: the suggestions to Ana, in her language; anything else, 50035', async () => {
      const answer = await asAna<{ id: string }>('POST', '/api/v1/interactions', {
        kind: 'autocomplete',
        commandId: commands['buscar'],
        commandVersion: await versionOf(commands['buscar'] ?? ''),
        channelId: general,
        nonce: 'ac-1',
        options: [{ name: 'texto', value: 'ro', focused: true }],
      });
      expect(answer.status).toBe(201);
      const id = answer.body.id;
      await expect.poll(() => delivered.some((d) => d['id'] === compat(id))).toBe(true);
      const token = String(delivered.find((d) => d['id'] === compat(id))?.['token']);
      const interaction = { id, token };
      // Not in the sweep: an autocomplete runs out silently.
      expect(await valkey.zscore(INTERACTION_DEADLINES_KEY, answerDeadlineMember(id))).toBeNull();

      expect((await callback(interaction, { type: 4, data: { content: 'x' } })).body).toMatchObject(
        {
          code: 50035,
        },
      );
      const tooMany = Array.from({ length: 26 }, (_, i) => ({
        name: `n${String(i)}`,
        value: `v${String(i)}`,
      }));
      expect(
        (await callback(interaction, { type: 8, data: { choices: tooMany } })).body,
      ).toMatchObject({
        code: 50035,
      });
      const ok = await callback(interaction, {
        type: 8,
        data: {
          choices: [
            { name: 'Red', name_localizations: { 'es-ES': 'Rojo', xx: 'nope' }, value: 'red' },
            { name: 'Pink', value: 3 },
          ],
        },
      });
      expect(ok.status).toBe(204);
      const [result] = await waitForEvent(id, 'INTERACTION_AUTOCOMPLETE_RESULT');
      expect(result?.channel).toBe(`user:${ana.id}`);
      expect(result?.data).toEqual({
        id,
        nonce: 'ac-1',
        channelId: general,
        choices: [
          { name: 'Rojo', value: 'red' },
          { name: 'Pink', value: 3 },
        ],
      });
      expect((await callback(interaction, { type: 8, data: { choices: [] } })).body).toMatchObject({
        code: 40060,
      });
      expect((await hook(interaction, 'POST', '?wait=true', { content: 'x' })).body).toMatchObject({
        code: 10015,
      });
    });
  });

  describe('the timeout sweep', () => {
    it('several deadlines: each unanswered one, once; the answered one, never', async () => {
      const waiting = [
        await use('dado', { options: [{ name: 'caras', value: 2 }] }),
        await use('dado', { options: [{ name: 'caras', value: 3 }] }),
        await use('Saludar', { targetId: luis.id }),
      ];
      const answered = await use('dado', { options: [{ name: 'caras', value: 4 }] });
      await callback(answered, { type: 4, data: { content: 'a tiempo' } });
      // Their 3 s, already gone (the sweep runs every 500 ms in the API).
      for (const interaction of [...waiting, answered]) {
        await valkey.zadd(
          INTERACTION_DEADLINES_KEY,
          Date.now() - 10,
          answerDeadlineMember(interaction.id),
        );
      }
      for (const interaction of waiting) {
        const [failure] = await waitForEvent(interaction.id, 'INTERACTION_FAILURE');
        expect(failure?.channel).toBe(`user:${ana.id}`);
        expect(failure?.data).toEqual({
          id: interaction.id,
          nonce: interaction.nonce,
          channelId: general,
          applicationId: botId,
          reason: 'timeout',
        });
        expect(await valkey.get(interactionAckKey(interaction.id))).toBe('{"s":"timeout"}');
        expect(
          (await callback(interaction, { type: 4, data: { content: 'tarde' } })).body,
        ).toMatchObject({
          code: 10062,
        });
      }
      await sleep(1200);
      for (const interaction of waiting) {
        expect(
          eventsOf(interaction.id).filter((e) => e.event === 'INTERACTION_FAILURE'),
        ).toHaveLength(1);
      }
      expect(eventsOf(answered.id).some((e) => e.event === 'INTERACTION_FAILURE')).toBe(false);
      for (const interaction of [...waiting, answered]) {
        expect(
          await valkey.zscore(INTERACTION_DEADLINES_KEY, answerDeadlineMember(interaction.id)),
        ).toBeNull();
      }
    });

    it('a "thinking…" that never becomes a message: told at its 15 minutes', async () => {
      const interaction = await use('dado', { options: [{ name: 'caras', value: 6 }] });
      await callback(interaction, { type: 5 });
      await waitForEvent(interaction.id, 'INTERACTION_DEFERRED');
      await valkey.zadd(INTERACTION_DEADLINES_KEY, Date.now() - 10, `d:${interaction.id}`);
      const [failure] = await waitForEvent(interaction.id, 'INTERACTION_FAILURE');
      expect(failure?.data).toMatchObject({ reason: 'timeout' });
    });
  });
});
