import {
  MessageFlag,
  messageComponentsSchema,
  resolveComponentAttachments,
  type Attachment,
  type MessageComponent,
  type SubmittedModalField,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  componentsFromApi,
  modalFromApi,
  normalizeApiComponents,
  toApiComponents,
  toApiModalSubmitComponents,
} from './components.js';
import { compatId } from './ids.js';
import { toApiMessage } from './messages.js';
import {
  createMessageBodySchema,
  editMessageBodySchema,
  interactionMessageBodySchema,
  parseApiInput,
} from './schemas.js';
import {
  ANA_ID,
  ATTACHMENT_ID,
  CHANNEL_ID,
  CONTEXT,
  EMOJI_ID,
  EVERYONE_ID,
  GUILD_ID,
  message,
  MOD_ROLE_ID,
} from './testing/fixtures.js';

/** What a discord.js bot sends: v2, every kind of component, compatible ids and files. */
const API_V2 = [
  { type: 10, content: `Hi <@${compatId(ANA_ID)}>` },
  {
    type: 17,
    accent_color: 0x5865f2,
    spoiler: false,
    components: [
      {
        type: 9,
        components: [{ type: 10, content: 'Pick your colour' }],
        accessory: {
          type: 11,
          media: { url: 'attachment://cat.png' },
          description: 'A cat',
        },
      },
      { type: 14, divider: true, spacing: 2 },
      {
        type: 12,
        items: [
          { media: { url: 'https://images.example.com/a.png' }, spoiler: true },
          { media: { url: 'attachment://dog.png' } },
        ],
      },
      { type: 13, file: { url: 'attachment://notes.txt' } },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: 'Red',
            custom_id: 'role:red',
            emoji: { id: compatId(EMOJI_ID), name: 'red', animated: false },
          },
          { type: 2, style: 5, label: 'Docs', url: 'https://docs.klang.gg' },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 6,
            custom_id: 'roles',
            placeholder: 'Roles',
            min_values: 0,
            max_values: 2,
            default_values: [
              { id: compatId(MOD_ROLE_ID), type: 'role' },
              // `@everyone` as Discord names it: the guild's id.
              { id: compatId(GUILD_ID), type: 'role' },
            ],
          },
        ],
      },
      {
        type: 1,
        components: [{ type: 8, custom_id: 'where', channel_types: [0, 2], default_values: [] }],
      },
    ],
  },
];

const ATTACHMENTS: Attachment[] = ['cat.png', 'dog.png', 'notes.txt'].map((filename, index) => ({
  id: (BigInt(ATTACHMENT_ID) + BigInt(index)).toString(),
  filename,
  contentType: filename.endsWith('.txt') ? 'text/plain' : 'image/png',
  sizeBytes: 1000 + index,
  width: filename.endsWith('.txt') ? null : 64,
  height: filename.endsWith('.txt') ? null : 48,
  durationMs: null,
  url: `https://cdn.klangcdn.com/attachments/${filename}`,
  placeholder: null,
}));

function resolved(raw: unknown, v2 = true): MessageComponent[] {
  const read = componentsFromApi(raw, { v2, context: CONTEXT });
  if (!read.ok) throw new Error(JSON.stringify(read.issues));
  const byName = new Map(ATTACHMENTS.map((item) => [item.filename, item.id]));
  const out = resolveComponentAttachments(read.components, (name) => byName.get(name) ?? null);
  if (!out.ok) throw new Error(out.missing.join());
  return out.components;
}

/** Drops the keys Discord's way out adds and the ids Klang assigns, to compare with what was sent. */
function asSent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(asSent);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      [
        'id',
        'proxy_url',
        'content_type',
        'width',
        'height',
        'attachment_id',
        'name',
        'size',
      ].includes(key) &&
      typeof item !== 'object'
    ) {
      // An emoji's and a default value's `id` are kept: they're strings.
      if (key === 'id' && typeof item === 'string') out[key] = item;
      else if (key === 'name' && typeof item === 'string' && !('size' in value)) out[key] = item;
      continue;
    }
    out[key] = asSent(item);
  }
  return out;
}

describe('a bot’s components, in', () => {
  it('snake_case to camelCase, nulls dropped, media to url or attachmentFilename', () => {
    expect(
      normalizeApiComponents([
        {
          type: 17,
          accent_color: null,
          components: [
            {
              type: 9,
              components: [{ type: 10, content: 'x' }],
              accessory: {
                type: 11,
                media: { url: 'attachment://a.png', proxy_url: 'p', width: 1 },
                description: null,
              },
            },
          ],
        },
        {
          type: 1,
          components: [{ type: 5, custom_id: 'u', default_values: [{ id: 10, type: 'user' }] }],
        },
      ]),
    ).toEqual([
      {
        type: 17,
        components: [
          {
            type: 9,
            components: [{ type: 10, content: 'x' }],
            accessory: { type: 11, media: { attachmentFilename: 'a.png' } },
          },
        ],
      },
      {
        type: 1,
        components: [{ type: 5, customId: 'u', defaultValues: [{ id: '10', type: 'user' }] }],
      },
    ]);
  });

  it('internal ids everywhere: emojis, default values (@everyone included) and mentions', () => {
    const [text, container] = resolved(API_V2);
    expect(text).toMatchObject({ type: 10, content: `Hi <@${ANA_ID}>` });
    const json = JSON.stringify(container);
    expect(json).toContain(`"id":"${EMOJI_ID}"`);
    expect(json).toContain(`{"id":"${MOD_ROLE_ID}","type":"role"}`);
    expect(json).toContain(`{"id":"${EVERYONE_ID}","type":"role"}`);
    expect(json).not.toContain(compatId(EMOJI_ID));
    expect(messageComponentsSchema.safeParse([text, container]).success).toBe(true);
  });

  it('every component gets its id, as Discord', () => {
    const tree = resolved(API_V2);
    const ids: number[] = [];
    const visit = (node: { id?: number; components?: unknown[]; accessory?: unknown }): void => {
      ids.push(node.id ?? 0);
      for (const child of node.components ?? []) visit(child as typeof node);
      if (node.accessory !== undefined) visit(node.accessory as typeof node);
    };
    for (const node of tree) visit(node as Parameters<typeof visit>[0]);
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, n) => n + 1));
    expect(ids).toHaveLength(15);
  });

  it('refuses with the bot’s paths and field names', () => {
    const result = componentsFromApi(
      [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'x' },
            { type: 2, style: 6, sku_id: '1' },
          ],
        },
      ],
      { v2: false },
    );
    expect(result).toEqual({
      ok: false,
      issues: [
        expect.objectContaining({
          path: ['components', 0, 'components', 0, 'custom_id'],
          message: 'This button needs a custom ID.',
        }),
        expect.objectContaining({
          path: ['components', 0, 'components', 1, 'style'],
          message: 'Premium buttons aren’t supported.',
        }),
      ],
    });
    const media = componentsFromApi([
      {
        type: 9,
        components: [{ type: 10, content: 'x' }],
        accessory: { type: 11, media: { url: 'http://a.b/c.png' } },
      },
    ]);
    expect(media.ok ? [] : media.issues.map((issue) => issue.path.join('.'))).toEqual([
      'components.0.accessory.media.url',
    ]);
  });

  it('v2 components without the flag are refused; with it, they fit', () => {
    const withoutFlag = componentsFromApi(API_V2, { v2: false });
    expect(withoutFlag.ok).toBe(false);
    expect(componentsFromApi(API_V2, { v2: true }).ok).toBe(true);
    // An edit without `flags`: only the structure here; the route checks the flag.
    expect(componentsFromApi(API_V2).ok).toBe(true);
  });
});

describe('a bot’s components, out', () => {
  it('round trip: what a bot sends comes back the same, with Discord’s output fields', () => {
    const out = toApiComponents(resolved(API_V2), { attachments: ATTACHMENTS, context: CONTEXT });
    expect(asSent(out)).toEqual(
      asSent(
        // What goes out: files as their URLs; everything else as sent.
        JSON.parse(
          JSON.stringify(API_V2)
            .replaceAll('attachment://cat.png', ATTACHMENTS[0]?.url ?? '')
            .replaceAll('attachment://dog.png', ATTACHMENTS[1]?.url ?? '')
            .replaceAll('attachment://notes.txt', ATTACHMENTS[2]?.url ?? ''),
        ),
      ),
    );
  });

  it('a file is Discord’s unfurled media item, with the attachment’s data; the ids compatible', () => {
    const out = toApiComponents(resolved(API_V2), { attachments: ATTACHMENTS, context: CONTEXT });
    const json = JSON.stringify(out);
    const [cat, , notes] = ATTACHMENTS;
    expect(json).toContain(
      JSON.stringify({
        url: cat?.url,
        proxy_url: cat?.url,
        content_type: 'image/png',
        attachment_id: compatId(cat?.id ?? '0'),
        width: 64,
        height: 48,
      }),
    );
    expect(json).toContain(`"name":"notes.txt","size":${String(notes?.sizeBytes)}`);
    expect(json).toContain(`{"id":"${compatId(GUILD_ID)}","type":"role"}`);
    expect(json).toContain(`"emoji":{"id":"${compatId(EMOJI_ID)}","name":"red","animated":false}`);
    expect(json).toContain(`Hi <@${compatId(ANA_ID)}>`);
    expect(json).not.toContain('attachmentId');
    expect(json).not.toContain('customId');
  });

  it('an external image carries the proxy’s address the API added', () => {
    const [component] = toApiComponents([
      {
        type: 12,
        id: 1,
        items: [
          {
            media: {
              url: 'https://images.example.com/a.png',
              proxyUrl: 'https://img.klangcdn.com/s/x',
            },
          },
        ],
      },
    ]);
    expect(component).toEqual({
      type: 12,
      id: 1,
      items: [
        {
          media: {
            url: 'https://images.example.com/a.png',
            proxy_url: 'https://img.klangcdn.com/s/x',
          },
        },
      ],
    });
  });

  it('the message: its flag and its components; [] on every other', () => {
    expect(toApiMessage(message()).components).toEqual([]);
    const components = resolved(API_V2);
    const out = toApiMessage(
      message({
        content: '',
        flags: MessageFlag.IS_COMPONENTS_V2,
        components,
        attachments: ATTACHMENTS,
      }),
      { context: CONTEXT },
    );
    expect(out.flags).toBe(1 << 15);
    expect(out.components).toEqual(
      toApiComponents(components, { attachments: ATTACHMENTS, context: CONTEXT }),
    );
    expect(out.channel_id).toBe(compatId(CHANNEL_ID));
  });
});

describe('the bodies with components', () => {
  const rows = [{ type: 1, components: [{ type: 2, style: 1, label: 'Go', custom_id: 'go' }] }];

  it('a create: v1 next to the text; v2 alone', () => {
    const v1 = parseApiInput(createMessageBodySchema, { content: 'Hi', components: rows });
    expect(v1.ok && v1.data.components).toEqual([
      { type: 1, id: 1, components: [{ type: 2, id: 2, style: 1, label: 'Go', customId: 'go' }] },
    ]);
    const none = parseApiInput(createMessageBodySchema, { content: 'Hi' });
    expect(none.ok && none.data.components).toEqual([]);
    const v2 = parseApiInput(createMessageBodySchema, {
      flags: 1 << 15,
      components: [{ type: 10, content: 'Hi' }],
    });
    expect(v2.ok && v2.data.flags).toBe(MessageFlag.IS_COMPONENTS_V2);
  });

  it('with IS_COMPONENTS_V2: no content, embeds, stickers or poll, and some components', () => {
    const result = parseApiInput(createMessageBodySchema, {
      flags: 1 << 15,
      content: 'Hi',
      embeds: [{ title: 'x' }],
      sticker_ids: ['1'],
      poll: { question: { text: 'q' } },
    });
    expect(result.ok ? null : result.error.body.errors).toEqual({
      content: {
        _errors: [{ code: 'INVALID', message: 'Not allowed with the IS_COMPONENTS_V2 flag.' }],
      },
      embeds: {
        _errors: [{ code: 'INVALID', message: 'Not allowed with the IS_COMPONENTS_V2 flag.' }],
      },
      sticker_ids: {
        _errors: [{ code: 'INVALID', message: 'Not allowed with the IS_COMPONENTS_V2 flag.' }],
      },
      poll: {
        _errors: [{ code: 'INVALID', message: 'Not allowed with the IS_COMPONENTS_V2 flag.' }],
      },
      components: {
        _errors: [
          {
            code: 'INVALID',
            message: 'A message with the IS_COMPONENTS_V2 flag needs components.',
          },
        ],
      },
    });
  });

  it('without the flag, a v2 component points at its type', () => {
    const result = parseApiInput(createMessageBodySchema, {
      content: 'Hi',
      components: [{ type: 10, content: 'x' }],
    });
    expect(result.ok ? null : result.error.body.errors).toEqual({
      components: {
        0: {
          type: {
            _errors: [
              { code: 'INVALID', message: 'Only action rows without the IS_COMPONENTS_V2 flag.' },
            ],
          },
        },
      },
    });
  });

  it('an interaction’s answer and an edit carry them too; an edit without them, null', () => {
    const answer = parseApiInput(interactionMessageBodySchema, { content: 'Hi', components: rows });
    expect(answer.ok && answer.data.components).toHaveLength(1);
    const notSent = parseApiInput(interactionMessageBodySchema, { content: 'Hi' });
    expect(notSent.ok && notSent.data.components).toBeNull();
    const edit = parseApiInput(editMessageBodySchema, { components: [] });
    expect(edit.ok && edit.data.components).toEqual([]);
    const untouched = parseApiInput(editMessageBodySchema, { content: 'x' });
    expect(untouched.ok && untouched.data.components).toBeNull();
    // Without `flags`, a v2 tree passes the body: the route checks it with the message's flag.
    const v2Edit = parseApiInput(editMessageBodySchema, {
      components: [{ type: 10, content: 'x' }],
    });
    expect(v2Edit.ok).toBe(true);
  });
});

describe('modals', () => {
  const API_MODAL = {
    custom_id: 'signup',
    title: 'Sign up',
    components: [
      { type: 10, content: `Hello <@${compatId(ANA_ID)}>` },
      {
        type: 18,
        label: 'Your name',
        description: 'As people will see it',
        component: {
          type: 4,
          custom_id: 'name',
          style: 1,
          min_length: 2,
          max_length: 32,
          required: true,
        },
      },
      {
        type: 18,
        label: 'Your role',
        component: {
          type: 6,
          custom_id: 'role',
          default_values: [{ id: compatId(MOD_ROLE_ID), type: 'role' }],
        },
      },
      // Discord's older form.
      { type: 1, components: [{ type: 4, custom_id: 'bio', style: 2, label: 'About you' }] },
    ],
  };

  it('in Klang’s form: camelCase, internal ids, the older form as a label, ids assigned', () => {
    const result = modalFromApi(API_MODAL, { context: CONTEXT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modal.customId).toBe('signup');
    expect(result.modal.components).toEqual([
      { type: 10, id: 1, content: `Hello <@${ANA_ID}>` },
      {
        type: 18,
        id: 2,
        label: 'Your name',
        description: 'As people will see it',
        component: {
          type: 4,
          id: 3,
          customId: 'name',
          style: 1,
          minLength: 2,
          maxLength: 32,
          required: true,
        },
      },
      {
        type: 18,
        id: 4,
        label: 'Your role',
        component: {
          type: 6,
          id: 5,
          customId: 'role',
          defaultValues: [{ id: MOD_ROLE_ID, type: 'role' }],
        },
      },
      {
        type: 18,
        id: 6,
        label: 'About you',
        fromActionRow: true,
        component: { type: 4, id: 7, customId: 'bio', style: 2 },
      },
    ]);
  });

  it('refuses what doesn’t fit where it is, pointing at it', () => {
    const result = modalFromApi({
      custom_id: 'x',
      title: 'X',
      components: [{ type: 19, custom_id: 'f' }],
    });
    expect(
      result.ok ? [] : result.issues.map((issue) => [issue.path.join('.'), issue.message]),
    ).toEqual([['data.components.0.type', 'File uploads only go in modals, inside a label.']]);
    const long = modalFromApi({ custom_id: 'x', title: 'x'.repeat(46), components: [] });
    expect(long.ok ? [] : long.issues.map((issue) => issue.path.join('.'))).toEqual([
      'data.title',
      'data.components',
    ]);
  });

  it('what was sent goes back to the bot in Discord’s shape, the older form as it came', () => {
    const result = modalFromApi(API_MODAL, { context: CONTEXT });
    if (!result.ok) throw new Error('modal');
    const fields: SubmittedModalField[] = [
      { customId: 'name', componentType: 4, value: 'Ana' },
      { customId: 'role', componentType: 6, values: [EVERYONE_ID, MOD_ROLE_ID] },
      { customId: 'bio', componentType: 4, value: 'Hi' },
    ];
    expect(
      toApiModalSubmitComponents(result.modal.components, fields, { context: CONTEXT }),
    ).toEqual([
      { type: 10, id: 1 },
      { type: 18, id: 2, component: { type: 4, id: 3, custom_id: 'name', value: 'Ana' } },
      {
        type: 18,
        id: 4,
        component: {
          type: 6,
          id: 5,
          custom_id: 'role',
          values: [compatId(GUILD_ID), compatId(MOD_ROLE_ID)],
        },
      },
      { type: 1, id: 6, components: [{ type: 4, id: 7, custom_id: 'bio', value: 'Hi' }] },
    ]);
  });
});
