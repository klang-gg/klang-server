import { eq, schema } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  ErrorCode,
  FREE_ENTITLEMENTS,
  Permission,
  generate,
  interactionsChannel,
  toCompatId,
  type CreatedApplication,
  type GuildBot,
} from '@klang/shared';
import { COMMANDS_INVALIDATION_CHANNEL, interactionModalKey } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * The modal fields of Klang 0.0.28 (U7; docs/12, 12.4, "Los modales nuevos"; docs/09), against the
 * API of the `.env`: a bot opens a modal with a file upload, a radio group, a checkbox group and a
 * checkbox (callback 9), a person uploads files the normal way (signed URL, straight to storage)
 * and sends it, and the bot gets the values and `resolved.attachments`, as Discord sends them. And
 * every forgery: someone else's file, one never uploaded, one already in a message, one that
 * doesn't exist, the wrong extension, bytes that aren't the type it's served as, over the limit,
 * without `ATTACH_FILES`, options that aren't there, too many. The bot is played with `fetch`.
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

const compat = (id: string | bigint): string => toCompatId(BigInt(id)).toString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A 1×1 PNG: its magic bytes are an image's. */
const PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
);
/** Text that says it's an image. */
const NOT_A_PNG = new TextEncoder().encode('<html><script>alert(1)</script></html>');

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
      username: `m${suffix}`,
      displayName: 'Modal tester',
      email: `m${suffix}@example.com`,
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

interface Ticket {
  readonly id: string;
  readonly uploadUrl: string;
  readonly contentType: string;
  readonly contentDisposition: string | null;
  readonly url: string;
}

/** The person uploads a file as the web does: asks for the URL, then puts it in storage. */
async function upload(
  who: ReturnType<typeof as>,
  channelId: string,
  file: { name: string; type: string; bytes: Uint8Array },
  options: { put?: boolean } = {},
): Promise<Ticket> {
  const ticket = await who<Ticket>('POST', `/api/v1/channels/${channelId}/attachments`, {
    filename: file.name,
    contentType: file.type,
    sizeBytes: file.bytes.length,
  });
  expect(ticket.status, JSON.stringify(ticket.body)).toBe(200);
  if (options.put !== false) {
    const headers: Record<string, string> = { 'content-type': ticket.body.contentType };
    if (ticket.body.contentDisposition !== null) {
      headers['content-disposition'] = ticket.body.contentDisposition;
    }
    const put = await fetch(ticket.body.uploadUrl, { method: 'PUT', headers, body: file.bytes });
    expect(put.ok).toBe(true);
  }
  return ticket.body;
}

const FORM = {
  custom_id: 'bug_report',
  title: 'Report a bug',
  components: [
    {
      type: 18,
      label: 'Screenshots',
      component: { type: 19, custom_id: 'shots', max_values: 2, file_types: ['image'] },
    },
    {
      type: 18,
      label: 'Where',
      component: {
        type: 21,
        custom_id: 'where',
        options: [
          { value: 'web', label: 'Web' },
          { value: 'desktop', label: 'Desktop' },
        ],
      },
    },
    {
      type: 18,
      label: 'What broke',
      component: {
        type: 22,
        custom_id: 'what',
        max_values: 2,
        options: [
          { value: 'chat', label: 'Chat' },
          { value: 'voice', label: 'Voice' },
          { value: 'video', label: 'Video' },
        ],
      },
    },
    { type: 18, label: 'Contact me', component: { type: 23, custom_id: 'contact' } },
  ],
};

describe('the modal fields of 0.0.28: file upload, radio group, checkbox group, checkbox', () => {
  let ana: User;
  let luis: User;
  let asAna: ReturnType<typeof as>;
  let asLuis: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let everyoneRole: string;
  let everyonePermissions: bigint;
  let botId: string;
  let commandId: string;
  let listener: Valkey;
  const delivered: Json[] = [];
  const events: { event: string; data: Json }[] = [];

  /** Someone uses /bug; the interaction as the bot got it. */
  async function useCommand(who: ReturnType<typeof as>): Promise<Json> {
    const [command] = await db
      .select({ version: schema.applicationCommands.version })
      .from(schema.applicationCommands)
      .where(eq(schema.applicationCommands.id, BigInt(commandId)))
      .limit(1);
    const answer = await who<{ id: string }>('POST', '/api/v1/interactions', {
      kind: 'command',
      commandId,
      commandVersion: command?.version.toString(),
      channelId: general,
      nonce: `n-${Math.random().toString(36).slice(2, 10)}`,
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const id = answer.body.id;
    await expect.poll(() => delivered.some((d) => d['id'] === compat(id))).toBe(true);
    return { ...(delivered.find((d) => d['id'] === compat(id)) ?? {}), internalId: id };
  }

  const callback = (interaction: Json, body: unknown) =>
    asBot(
      null,
      'POST',
      `/interactions/${String(interaction['id'])}/${String(interaction['token'])}/callback`,
      body,
    );

  /** /bug, then the bot opens the form; the interaction id the modal answers. */
  async function openForm(
    who: ReturnType<typeof as> = asAna,
    form: unknown = FORM,
  ): Promise<string> {
    const used = await useCommand(who);
    const opened = await callback(used, { type: 9, data: form });
    expect(opened.status, JSON.stringify(opened.body)).toBe(204);
    const id = String(used['internalId']);
    await expect
      .poll(() => events.some((e) => e.event === 'INTERACTION_MODAL' && e.data['id'] === id))
      .toBe(true);
    return id;
  }

  /** Sends it; the rate limits go first (5 sends in 10 s per person), so a test can try many. */
  async function submit(who: ReturnType<typeof as>, interactionId: string, fields: Json[]) {
    const keys = await valkey.keys('rl:*');
    if (keys.length > 0) await valkey.del(...keys);
    return who('POST', '/api/v1/interactions', {
      kind: 'modal_submit',
      interactionId,
      fields,
      nonce: 'modal-tab',
    });
  }

  const fieldsWith = (shots: string[], extra: Json[] = []): Json[] => [
    { customId: 'shots', values: shots },
    { customId: 'where', value: 'desktop' },
    { customId: 'what', values: ['voice', 'chat'] },
    { customId: 'contact', value: true },
    ...extra,
  ];

  async function expectProblem(
    interactionId: string,
    fields: Json[],
    code: string,
    customId = 'shots',
    who: ReturnType<typeof as> = asAna,
  ): Promise<void> {
    const answer = await submit(who, interactionId, fields);
    expect(answer.status, JSON.stringify(answer.body)).toBe(400);
    expect(answer.body).toMatchObject({
      code: ErrorCode.INVALID_MODAL_FIELDS,
      details: { problem: { code, customId } },
    });
    // The modal stays open: it can be fixed and sent again.
    expect(await valkey.exists(interactionModalKey(interactionId))).toBe(1);
  }

  beforeAll(async () => {
    [ana, luis] = await Promise.all([createUser(), createUser()]);
    asAna = as(ana);
    asLuis = as(luis);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();
    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean; permissions: string }[];
    }>('POST', '/api/v1/guilds', { name: 'Modal fields' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    const everyone = guild.body.roles.find((role) => role.isEveryone);
    everyoneRole = everyone?.id ?? '';
    everyonePermissions = BigInt(everyone?.permissions ?? '0');
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);

    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Bug desk',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    botId = created.body.application.id;

    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: String(DiscordPermission.VIEW_CHANNEL | DiscordPermission.SEND_MESSAGES),
    });
    expect(installed.status).toBe(201);

    const id = generate();
    await db.insert(schema.applicationCommands).values({
      id,
      applicationId: BigInt(botId),
      guildId: null,
      type: 1,
      name: 'bug',
      description: 'Report a bug',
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
      events.push({ event: parsed.event, data: parsed.data });
    });
    await listener.subscribe(interactionsChannel(botId), `user:${ana.id}`, `user:${luis.id}`);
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

  it('the bot opens it: the web gets the fields in Klang’s form', async () => {
    const id = await openForm();
    const opened = events.find((e) => e.event === 'INTERACTION_MODAL' && e.data['id'] === id);
    expect(opened?.data).toMatchObject({
      components: [
        {
          type: 18,
          component: { type: 19, customId: 'shots', maxValues: 2, fileTypes: ['image'] },
        },
        { type: 18, component: { type: 21, customId: 'where' } },
        { type: 18, component: { type: 22, customId: 'what', maxValues: 2 } },
        { type: 18, component: { type: 23, customId: 'contact' } },
      ],
    });
  });

  it('Discord’s limits when opening it: 50035 with the bot’s paths', async () => {
    const used = await useCommand(asAna);
    const refused = await callback(used, {
      type: 9,
      data: {
        custom_id: 'x',
        title: 'X',
        components: [
          {
            type: 18,
            label: 'One',
            component: { type: 21, custom_id: 'r', options: [{ value: 'a', label: 'A' }] },
          },
          {
            type: 18,
            label: 'Files',
            component: { type: 19, custom_id: 'f', max_values: 11 },
          },
        ],
      },
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      code: 50035,
      errors: {
        data: {
          components: {
            '0': { component: { options: {} } },
            '1': { component: { max_values: {} } },
          },
        },
      },
    });
  });

  it('sent: the bot gets the values and resolved.attachments, as Discord sends them', async () => {
    const id = await openForm();
    const png = await upload(asAna, general, { name: 'bug.png', type: 'image/png', bytes: PNG });
    const sent = await submit(asAna, id, fieldsWith([png.id]));
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const interactionId = String(sent.body['id']);
    await expect.poll(() => delivered.some((d) => d['id'] === compat(interactionId))).toBe(true);
    const interaction = delivered.find((d) => d['id'] === compat(interactionId)) ?? {};
    expect(interaction).toMatchObject({
      type: 5,
      data: {
        custom_id: 'bug_report',
        components: [
          { type: 18, component: { type: 19, custom_id: 'shots', values: [compat(png.id)] } },
          { type: 18, component: { type: 21, custom_id: 'where', value: 'desktop' } },
          { type: 18, component: { type: 22, custom_id: 'what', values: ['voice', 'chat'] } },
          { type: 18, component: { type: 23, custom_id: 'contact', value: true } },
        ],
        resolved: {
          attachments: {
            [compat(png.id)]: {
              id: compat(png.id),
              filename: 'bug.png',
              content_type: 'image/png',
              size: PNG.length,
              url: png.url,
              proxy_url: png.url,
              ephemeral: true,
            },
          },
        },
      },
    });
    // The bot can fetch it.
    expect((await fetch(png.url)).status).toBe(200);
    // The file stays as it was: orphaned, in Ana's storage, for the hourly sweep.
    const [row] = await db
      .select({ messageId: schema.attachments.messageId })
      .from(schema.attachments)
      .where(eq(schema.attachments.id, BigInt(png.id)))
      .limit(1);
    expect(row).toEqual({ messageId: null });
    expect((await callback(interaction, { type: 4, data: { content: 'Thanks!' } })).status).toBe(
      204,
    );
  });

  it('optional fields left empty: null, an empty list, an unticked box, no files', async () => {
    const id = await openForm(asAna, {
      custom_id: 'optional',
      title: 'Optional',
      components: [
        { type: 18, label: 'Files', component: { type: 19, custom_id: 'f', required: false } },
        {
          type: 18,
          label: 'Pick',
          component: {
            type: 21,
            custom_id: 'r',
            required: false,
            options: [
              { value: 'a', label: 'A' },
              { value: 'b', label: 'B' },
            ],
          },
        },
        {
          type: 18,
          label: 'Many',
          component: {
            type: 22,
            custom_id: 'g',
            required: false,
            min_values: 0,
            options: [{ value: 'a', label: 'A' }],
          },
        },
        { type: 18, label: 'Box', component: { type: 23, custom_id: 'c' } },
      ],
    });
    const sent = await submit(asAna, id, [{ customId: 'r', value: null }]);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const interactionId = String(sent.body['id']);
    await expect.poll(() => delivered.some((d) => d['id'] === compat(interactionId))).toBe(true);
    const interaction = delivered.find((d) => d['id'] === compat(interactionId)) ?? {};
    const data = interaction['data'] as Json;
    expect(data['components']).toEqual([
      { type: 18, id: 1, component: { type: 19, id: 2, custom_id: 'f', values: [] } },
      { type: 18, id: 3, component: { type: 21, id: 4, custom_id: 'r', value: null } },
      { type: 18, id: 5, component: { type: 22, id: 6, custom_id: 'g', values: [] } },
      { type: 18, id: 7, component: { type: 23, id: 8, custom_id: 'c', value: false } },
    ]);
    expect(data).not.toHaveProperty('resolved');
  });

  it('forged choices: an option that isn’t there, too many, a checkbox that isn’t a boolean', async () => {
    const id = await openForm();
    const png = await upload(asAna, general, { name: 'a.png', type: 'image/png', bytes: PNG });
    await expectProblem(
      id,
      fieldsWith([png.id]).map((field) =>
        field['customId'] === 'where' ? { customId: 'where', value: 'mobile' } : field,
      ),
      'not_an_option',
      'where',
    );
    await expectProblem(
      id,
      fieldsWith([png.id]).map((field) =>
        field['customId'] === 'what'
          ? { customId: 'what', values: ['chat', 'voice', 'video'] }
          : field,
      ),
      'too_many',
      'what',
    );
    await expectProblem(
      id,
      fieldsWith([png.id]).map((field) =>
        field['customId'] === 'contact' ? { customId: 'contact', value: 'yes' } : field,
      ),
      'wrong_type',
      'contact',
    );
  });

  it('forged files: someone else’s, never uploaded, already sent, unknown, twice, too many', async () => {
    const id = await openForm();
    // Luis's file, in Ana's modal.
    const his = await upload(asLuis, general, { name: 'his.png', type: 'image/png', bytes: PNG });
    await expectProblem(id, fieldsWith([his.id]), 'unknown_file');
    // The URL asked for, but nothing put in storage.
    const never = await upload(
      asAna,
      general,
      { name: 'never.png', type: 'image/png', bytes: PNG },
      { put: false },
    );
    await expectProblem(id, fieldsWith([never.id]), 'unknown_file');
    // A file already sent in a message.
    const posted = await upload(asAna, general, {
      name: 'sent.png',
      type: 'image/png',
      bytes: PNG,
    });
    const message = await asAna('POST', `/api/v1/channels/${general}/messages`, {
      content: 'here',
      attachmentIds: [posted.id],
      nonce: 'x',
    });
    expect(message.status, JSON.stringify(message.body)).toBe(201);
    await expectProblem(id, fieldsWith([posted.id]), 'unknown_file');
    // An id that doesn't exist.
    await expectProblem(id, fieldsWith([generate().toString()]), 'unknown_file');
    // Twice, and more than max_values.
    const png = await upload(asAna, general, { name: 'a.png', type: 'image/png', bytes: PNG });
    await expectProblem(id, fieldsWith([png.id, png.id]), 'duplicate_value');
    const more = await upload(asAna, general, { name: 'b.png', type: 'image/png', bytes: PNG });
    const third = await upload(asAna, general, { name: 'c.png', type: 'image/png', bytes: PNG });
    await expectProblem(id, fieldsWith([png.id, more.id, third.id]), 'too_many');
    // None, when it's required.
    await expectProblem(id, fieldsWith([]), 'missing_required');
  });

  it('the type: the extension against file_types, the bytes against what it’s served as', async () => {
    const id = await openForm();
    const text = await upload(asAna, general, {
      name: 'notes.txt',
      type: 'text/plain',
      bytes: new TextEncoder().encode('hello'),
    });
    await expectProblem(id, fieldsWith([text.id]), 'file_type');
    // Named and declared a PNG, but its bytes aren't one.
    const fake = await upload(asAna, general, {
      name: 'fake.png',
      type: 'image/png',
      bytes: NOT_A_PNG,
    });
    await expectProblem(id, fieldsWith([fake.id]), 'file_type');
  });

  it('over the person’s upload limit where the modal is', async () => {
    const id = await openForm();
    const png = await upload(asAna, general, { name: 'big.png', type: 'image/png', bytes: PNG });
    // As if it had been asked for somewhere with a bigger limit (the row doesn't keep where).
    await db
      .update(schema.attachments)
      .set({ sizeBytes: FREE_ENTITLEMENTS.maxUploadBytes + 1 })
      .where(eq(schema.attachments.id, BigInt(png.id)));
    await expectProblem(id, fieldsWith([png.id]), 'file_too_large');
    await db.delete(schema.attachments).where(eq(schema.attachments.id, BigInt(png.id)));
  });

  it('without ATTACH_FILES there: the upload is refused, and so is a file from elsewhere', async () => {
    const earlier = await upload(asLuis, general, { name: 'l.png', type: 'image/png', bytes: PNG });
    const id = await openForm(asLuis);
    const changed = await asAna('PATCH', `/api/v1/guilds/${server}/roles/${everyoneRole}`, {
      permissions: String(everyonePermissions & ~Permission.ATTACH_FILES),
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    try {
      await expect
        .poll(
          async () =>
            (
              await asLuis('POST', `/api/v1/channels/${general}/attachments`, {
                filename: 'x.png',
                contentType: 'image/png',
                sizeBytes: 10,
              })
            ).status,
        )
        .toBe(403);
      const sent = await submit(asLuis, id, fieldsWith([earlier.id]));
      expect(sent.status).toBe(403);
      expect(sent.body['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
    } finally {
      await asAna('PATCH', `/api/v1/guilds/${server}/roles/${everyoneRole}`, {
        permissions: String(everyonePermissions),
      });
    }
  });
});
