import { describe, expect, it } from 'vitest';

import {
  assignComponentIds,
  ButtonStyle,
  COMPONENT_LIMITS,
  componentFlagIssues,
  componentsInputSchema,
  componentTexts,
  ComponentType,
  countComponents,
  findInteractiveComponent,
  isComponentsV2,
  mapComponentMedia,
  messageComponentsSchema,
  pendingAttachmentFilenames,
  referencedAttachmentIds,
  resolveComponentAttachments,
  textDisplayContents,
  type InputComponent,
} from './components.js';
import { MessageFlag } from './links.js';

const button = (customId: string, extra: Record<string, unknown> = {}) => ({
  type: 2,
  style: 1,
  label: 'Press',
  customId,
  ...extra,
});
const row = (...components: unknown[]) => ({ type: 1, components });
const text = (content: string) => ({ type: 10, content });
const stringSelect = (customId: string, extra: Record<string, unknown> = {}) => ({
  type: 3,
  customId,
  options: [
    { label: 'Red', value: 'red' },
    { label: 'Blue', value: 'blue' },
  ],
  ...extra,
});

/** The messages of the issues, to read what was refused and why. */
function problems(input: unknown): string[] {
  const result = componentsInputSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

/** The issues' paths, joined, to check where each problem points. */
function paths(input: unknown): string[] {
  const result = componentsInputSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

describe('the flag', () => {
  it('IS_COMPONENTS_V2 is Discord’s 1 << 15, and doesn’t collide with Klang’s own bits', () => {
    expect(MessageFlag.IS_COMPONENTS_V2).toBe(32768);
    expect(isComponentsV2(MessageFlag.IS_COMPONENTS_V2 | MessageFlag.SUPPRESS_EMBEDS)).toBe(true);
    expect(isComponentsV2(MessageFlag.REMOVED | MessageFlag.HAS_POLL)).toBe(false);
    const all = Object.values(MessageFlag);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('buttons', () => {
  it('a normal button needs a custom ID, a link one a URL and no custom ID', () => {
    expect(problems([row(button('a'))])).toEqual([]);
    expect(problems([row({ type: 2, style: 1, label: 'x' })])).toEqual([
      'This button needs a custom ID.',
    ]);
    expect(problems([row({ type: 2, style: 5, label: 'Docs', url: 'https://klang.gg' })])).toEqual(
      [],
    );
    expect(problems([row({ type: 2, style: 5, label: 'Docs' })])).toEqual([
      'A link button needs a URL.',
    ]);
    expect(
      problems([row({ type: 2, style: 5, label: 'x', url: 'https://a.b', customId: 'c' })]),
    ).toEqual(['A link button can’t have a custom ID.']);
    expect(problems([row(button('a', { url: 'https://a.b' }))])).toEqual([
      'Only link buttons have a URL.',
    ]);
  });

  it('a link is http or https, up to 512 characters', () => {
    expect(problems([row({ type: 2, style: 5, label: 'x', url: 'javascript:alert(1)' })])).toEqual([
      'Only http and https links.',
    ]);
    expect(problems([row({ type: 2, style: 5, label: 'x', url: 'http://a.b/' })])).toEqual([]);
    const long = `https://a.b/${'x'.repeat(COMPONENT_LIMITS.linkUrlLength)}`;
    expect(problems([row({ type: 2, style: 5, label: 'x', url: long })])).not.toEqual([]);
  });

  it('premium (6) isn’t supported, and other styles don’t exist', () => {
    expect(problems([row({ type: 2, style: ButtonStyle.PREMIUM, skuId: '1' })])).toEqual([
      'Premium buttons aren’t supported.',
    ]);
    expect(problems([row(button('a', { style: 7 }))])).toEqual(['A button style is 1 to 5.']);
  });

  it('a label or an emoji; the label up to 80', () => {
    expect(problems([row({ type: 2, style: 1, customId: 'a' })])).toEqual([
      'A button needs a label or an emoji.',
    ]);
    expect(problems([row({ type: 2, style: 1, customId: 'a', emoji: { name: '🎲' } })])).toEqual(
      [],
    );
    expect(problems([row({ type: 2, style: 1, customId: 'a', emoji: {} })])).toEqual([
      'An emoji needs an id or a name.',
    ]);
    expect(problems([row(button('a', { label: 'x'.repeat(81) }))])).toHaveLength(1);
    expect(problems([row(button('a', { label: 'x'.repeat(80) }))])).toEqual([]);
  });

  it('custom IDs: 1 to 100, unique in the whole message', () => {
    expect(problems([row(button(''))])).toHaveLength(1);
    expect(problems([row(button('x'.repeat(101)))])).toHaveLength(1);
    expect(problems([row(button('x'.repeat(100)))])).toEqual([]);
    expect(paths([row(button('a')), row(button('b'), button('a'))])).toEqual([
      '1.components.1.customId',
    ]);
    // Also across a section's accessory and a container's rows (v2).
    expect(
      problems([
        { type: 9, components: [text('t')], accessory: button('a') },
        { type: 17, components: [row(button('a'))] },
      ]),
    ).toEqual(['Custom IDs must be unique.']);
  });
});

describe('action rows', () => {
  it('up to 5 buttons, or one select alone', () => {
    const five = [1, 2, 3, 4, 5].map((n) => button(`b${String(n)}`));
    expect(problems([row(...five)])).toEqual([]);
    expect(problems([row(...five, button('b6'))])).toHaveLength(1);
    expect(problems([row(stringSelect('s'))])).toEqual([]);
    expect(problems([row(stringSelect('s'), button('b'))])).toEqual([
      'An action row holds up to 5 buttons or a single select.',
    ]);
    expect(problems([row()])).toHaveLength(1);
  });

  it('a text input or a v2 component inside a row is refused with a clear message', () => {
    expect(problems([row({ type: 4, customId: 'x', style: 1 })])).toEqual([
      'Text inputs only go in modals.',
    ]);
    expect(problems([row(text('hi'))])).toEqual(['Component type 10 can’t go in an action row.']);
    expect(problems([row({ type: 19, customId: 'f' })])).toEqual([
      'File uploads only go in modals, inside a label.',
    ]);
    expect(problems([row({ type: 23, customId: 'c' })])).toEqual([
      'Checkboxes only go in modals, inside a label.',
    ]);
  });
});

describe('select menus', () => {
  it('a string select: 1-25 options, unique values, min ≤ max ≤ 25', () => {
    expect(problems([row(stringSelect('s', { options: [] }))])).not.toEqual([]);
    const many = Array.from({ length: 26 }, (_, n) => ({
      label: `L${String(n)}`,
      value: `v${String(n)}`,
    }));
    expect(problems([row(stringSelect('s', { options: many }))])).toHaveLength(1);
    expect(problems([row(stringSelect('s', { options: many.slice(0, 25) }))])).toEqual([]);
    expect(
      problems([
        row(
          stringSelect('s', {
            options: [
              { label: 'a', value: 'x' },
              { label: 'b', value: 'x' },
            ],
          }),
        ),
      ]),
    ).toEqual(['Option values must be unique.']);
    expect(problems([row(stringSelect('s', { minValues: 2 }))])).toEqual([
      'min_values can’t be greater than max_values.',
    ]);
    expect(problems([row(stringSelect('s', { minValues: 2, maxValues: 2 }))])).toEqual([]);
    expect(problems([row(stringSelect('s', { minValues: 3, maxValues: 3 }))])).toEqual([
      'min_values can’t be greater than the number of options.',
    ]);
    expect(problems([row(stringSelect('s', { maxValues: 26 }))])).toHaveLength(1);
    expect(problems([row(stringSelect('s', { maxValues: 0 }))])).not.toEqual([]);
  });

  it('the option and placeholder lengths', () => {
    const option = (extra: Record<string, unknown>) =>
      row(stringSelect('s', { options: [{ label: 'a', value: 'a', ...extra }] }));
    expect(problems([option({ label: 'x'.repeat(101) })])).toHaveLength(1);
    expect(problems([option({ value: 'x'.repeat(101) })])).toHaveLength(1);
    expect(problems([option({ description: 'x'.repeat(101) })])).toHaveLength(1);
    expect(problems([option({ description: 'x'.repeat(100), default: true })])).toEqual([]);
    expect(problems([row(stringSelect('s', { placeholder: 'x'.repeat(151) }))])).toHaveLength(1);
  });

  it('no more default options than max_values', () => {
    const options = [
      { label: 'a', value: 'a', default: true },
      { label: 'b', value: 'b', default: true },
    ];
    expect(problems([row(stringSelect('s', { options }))])).toEqual([
      'More default options than max_values.',
    ]);
    expect(problems([row(stringSelect('s', { options, maxValues: 2 }))])).toEqual([]);
  });

  it('the auto-populated ones: default values of their kind, within min and max', () => {
    const user = { id: '10', type: 'user' };
    const role = { id: '11', type: 'role' };
    const channel = { id: '12', type: 'channel' };
    expect(problems([row({ type: 5, customId: 'u', defaultValues: [user] })])).toEqual([]);
    expect(problems([row({ type: 5, customId: 'u', defaultValues: [role] })])).toEqual([
      'This select only takes user default values.',
    ]);
    expect(problems([row({ type: 6, customId: 'r', defaultValues: [role] })])).toEqual([]);
    expect(
      problems([row({ type: 7, customId: 'm', defaultValues: [user, role], maxValues: 2 })]),
    ).toEqual([]);
    expect(problems([row({ type: 7, customId: 'm', defaultValues: [channel] })])).toEqual([
      'This select only takes user or role default values.',
    ]);
    expect(problems([row({ type: 8, customId: 'c', defaultValues: [channel] })])).toEqual([]);
    expect(problems([row({ type: 5, customId: 'u', defaultValues: [user, user] })])).toEqual([
      'The number of default values must be between min_values and max_values.',
    ]);
    expect(
      problems([row({ type: 5, customId: 'u', defaultValues: [{ id: 'x', type: 'user' }] })]),
    ).toContain('Invalid ID.');
  });

  it('a channel select filters by Discord’s channel types', () => {
    expect(problems([row({ type: 8, customId: 'c', channelTypes: [0, 2, 15] })])).toEqual([]);
    expect(problems([row({ type: 8, customId: 'c', channelTypes: [99] })])).toEqual([
      'Not a channel type.',
    ]);
  });
});

describe('components v2', () => {
  const gallery = (count: number) => ({
    type: 12,
    items: Array.from({ length: count }, (_, n) => ({
      media: { url: `https://images.example.com/${String(n)}.png` },
    })),
  });

  it('every layout component, nested as Discord allows', () => {
    const message = [
      {
        type: 17,
        accentColor: 0x5865f2,
        spoiler: false,
        components: [
          {
            type: 9,
            components: [text('# Title'), text('Body')],
            accessory: { type: 11, media: { url: 'https://images.example.com/a.png' } },
          },
          { type: 14, divider: true, spacing: 2 },
          gallery(2),
          { type: 13, file: { attachmentFilename: 'notes.txt' } },
          row(button('a'), button('b')),
        ],
      },
      text('Outside'),
      { type: 9, components: [text('x')], accessory: button('c') },
    ];
    expect(problems(message)).toEqual([]);
  });

  it('a section: 1-3 text displays and a button or a thumbnail as accessory', () => {
    const section = (components: unknown[], accessory: unknown) => ({
      type: 9,
      components,
      accessory,
    });
    expect(problems([section([], button('a'))])).toHaveLength(1);
    expect(
      problems([section([text('1'), text('2'), text('3'), text('4')], button('a'))]),
    ).toHaveLength(1);
    expect(problems([section([text('1')], stringSelect('s'))])).toEqual([
      'Component type 3 can’t go in a section’s accessory.',
    ]);
  });

  it('text displays: 1-4000 each, and 4000 in all', () => {
    expect(problems([text('')])).toHaveLength(1);
    expect(problems([text('x'.repeat(4000))])).toEqual([]);
    expect(problems([text('x'.repeat(4001))])).not.toEqual([]);
    expect(problems([text('x'.repeat(2000)), text('x'.repeat(2001))])).toEqual([
      'Text displays can have up to 4000 characters in all.',
    ]);
  });

  it('a gallery: 1-10 items, alt text up to 1024', () => {
    expect(problems([gallery(0)])).toHaveLength(1);
    expect(problems([gallery(10)])).toEqual([]);
    expect(problems([gallery(11)])).toHaveLength(1);
    const item = (description: string) => ({
      type: 12,
      items: [{ media: { url: 'https://images.example.com/a.png' }, description }],
    });
    expect(problems([item('x'.repeat(1024))])).toEqual([]);
    expect(problems([item('x'.repeat(1025))])).toHaveLength(1);
  });

  it('media: an https URL on the Internet or attachment://, never Discord’s CDN or a local host', () => {
    const thumbnail = (media: unknown) => ({
      type: 9,
      components: [text('x')],
      accessory: { type: 11, media },
    });
    expect(problems([thumbnail({ attachmentFilename: 'cat.png' })])).toEqual([]);
    for (const url of [
      'http://images.example.com/a.png',
      'https://cdn.discordapp.com/a.png',
      'https://localhost/a.png',
      'https://192.168.1.1/a.png',
      'ftp://images.example.com/a.png',
    ]) {
      expect(problems([thumbnail({ url })]), url).toEqual([
        'Must be an https URL on the Internet, or attachment://filename.',
      ]);
    }
  });

  it('a file component only takes a file of the message', () => {
    expect(problems([{ type: 13, file: { attachmentFilename: 'a.pdf' } }])).toEqual([]);
    expect(
      problems([{ type: 13, file: { url: 'https://images.example.com/a.pdf' } }]),
    ).toHaveLength(1);
  });

  it('a separator: spacing 1 or 2; a container: a colour in RGB and at least one child', () => {
    expect(problems([{ type: 14, spacing: 3 }])).toHaveLength(1);
    expect(problems([{ type: 17, components: [] }])).toHaveLength(1);
    expect(problems([{ type: 17, components: [text('x')], accentColor: 0x1000000 }])).toHaveLength(
      1,
    );
    expect(problems([{ type: 17, components: [{ type: 17, components: [text('x')] }] }])).toEqual([
      'Component type 17 can’t go in a container.',
    ]);
  });

  it('a thumbnail only goes as a section’s accessory', () => {
    expect(problems([{ type: 11, media: { url: 'https://images.example.com/a.png' } }])).toEqual([
      'Component type 11 can’t go in a message.',
    ]);
  });

  it('the optional numeric id: a 32-bit integer, unique', () => {
    expect(problems([{ ...text('a'), id: 2_147_483_647 }])).toEqual([]);
    expect(problems([{ ...text('a'), id: 2_147_483_648 }])).toHaveLength(1);
    expect(problems([{ ...text('a'), id: -1 }])).toHaveLength(1);
    expect(
      problems([
        { ...text('a'), id: 3 },
        { ...text('b'), id: 3 },
      ]),
    ).toEqual(['IDs must be unique.']);
    // 0 is "none": several can carry it.
    expect(
      problems([
        { ...text('a'), id: 0 },
        { ...text('b'), id: 0 },
      ]),
    ).toEqual([]);
  });
});

describe('the rules that depend on the flag', () => {
  const parse = (input: unknown): InputComponent[] => componentsInputSchema.parse(input);

  it('without IS_COMPONENTS_V2: only action rows, up to 5', () => {
    const rows = [1, 2, 3, 4, 5].map((n) => row(button(`b${String(n)}`)));
    expect(componentFlagIssues(parse(rows), false)).toEqual([]);
    expect(componentFlagIssues(parse([...rows, row(button('b6'))]), false)).toEqual([
      { path: [], message: 'Up to 5 action rows without the IS_COMPONENTS_V2 flag.' },
    ]);
    expect(componentFlagIssues(parse([text('hi')]), false)).toEqual([
      { path: [0, 'type'], message: 'Only action rows without the IS_COMPONENTS_V2 flag.' },
    ]);
  });

  it('with it: up to 40 components counting the nested ones', () => {
    // 8 rows of 5 buttons: 8 + 40 = 48 components.
    const rows = Array.from({ length: 8 }, (_, r) =>
      row(...[0, 1, 2, 3, 4].map((b) => button(`${String(r)}-${String(b)}`))),
    );
    const parsed = parse(rows);
    expect(countComponents(parsed)).toBe(48);
    expect(componentFlagIssues(parsed, true)).toHaveLength(1);
    // 6 rows of 5 + 6 = 36, and a container with 3 texts: 40.
    const fits = parse([
      ...rows.slice(0, 6),
      { type: 17, components: [text('a'), text('b'), text('c')] },
    ]);
    expect(countComponents(fits)).toBe(40);
    expect(componentFlagIssues(fits, true)).toEqual([]);
  });

  it('more than 40 at the top is refused by the schema itself', () => {
    expect(problems(Array.from({ length: 41 }, () => ({ type: 14 })))).toHaveLength(1);
  });
});

describe('ids, files and lookups', () => {
  const input = componentsInputSchema.parse([
    { type: 10, content: 'hi <@10>', id: 3 },
    {
      type: 17,
      components: [
        {
          type: 9,
          components: [{ type: 10, content: 'beside' }],
          accessory: { type: 11, media: { attachmentFilename: 'cat.png' } },
        },
        {
          type: 12,
          items: [
            { media: { url: 'https://images.example.com/a.png' }, description: 'alt' },
            { media: { attachmentFilename: 'dog.png' } },
          ],
        },
        { type: 13, file: { attachmentFilename: 'cat.png' } },
        row(button('go', { label: 'Go' }), {
          type: 2,
          style: 5,
          label: 'Docs',
          url: 'https://a.b',
        }),
      ],
    },
  ]);

  it('assigns the next free id to every component, depth first, keeping the ones sent', () => {
    const withIds = assignComponentIds(input);
    const ids: number[] = [];
    const visit = (node: { id?: number; components?: unknown[]; accessory?: unknown }) => {
      ids.push(node.id ?? -1);
      for (const child of node.components ?? []) visit(child as typeof node);
      if (node.accessory !== undefined) visit(node.accessory as typeof node);
    };
    for (const node of withIds) visit(node as Parameters<typeof visit>[0]);
    expect(ids).toEqual([3, 1, 2, 4, 5, 6, 7, 8, 9, 10]);
    // The input isn't touched.
    expect((input[1] as { id?: number }).id).toBeUndefined();
  });

  it('lists the files a tree references, once each', () => {
    expect(pendingAttachmentFilenames(input)).toEqual(['cat.png', 'dog.png']);
  });

  it('resolves attachment://filename to the message’s attachments, or says which are missing', () => {
    const ids: Record<string, string> = { 'cat.png': '100', 'dog.png': '101' };
    const resolved = resolveComponentAttachments(input, (name) => ids[name] ?? null);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(messageComponentsSchema.safeParse(resolved.components).success).toBe(true);
    expect(referencedAttachmentIds(resolved.components)).toEqual(['100', '101']);
    expect(JSON.stringify(resolved.components)).not.toContain('attachmentFilename');
    expect(
      resolveComponentAttachments(input, (name) => (name === 'cat.png' ? '100' : null)),
    ).toEqual({ ok: false, missing: ['dog.png'] });
  });

  it('finds an interactive component by its custom ID, never a link button', () => {
    const resolved = resolveComponentAttachments(input, () => '100');
    if (!resolved.ok) throw new Error('unresolved');
    expect(findInteractiveComponent(resolved.components, 'go')).toMatchObject({
      type: ComponentType.BUTTON,
      label: 'Go',
    });
    expect(findInteractiveComponent(resolved.components, 'nope')).toBeNull();
  });

  it('the texts: the text displays for mentions, and everything readable for AutoMod', () => {
    expect(textDisplayContents(input)).toEqual(['hi <@10>', 'beside']);
    const resolved = resolveComponentAttachments(input, () => '100');
    if (!resolved.ok) throw new Error('unresolved');
    expect(componentTexts(resolved.components)).toEqual([
      'hi <@10>',
      'beside',
      'alt',
      'Go',
      'Docs',
    ]);
  });

  it('maps every piece of media, wherever it is', () => {
    const resolved = resolveComponentAttachments(input, () => '100');
    if (!resolved.ok) throw new Error('unresolved');
    const seen: unknown[] = [];
    const mapped = mapComponentMedia(resolved.components, (media) => {
      seen.push(media);
      return 'url' in media ? { ...media, proxyUrl: 'https://img.example/p' } : media;
    });
    expect(seen).toHaveLength(4);
    expect(JSON.stringify(mapped)).toContain('"proxyUrl":"https://img.example/p"');
    expect(messageComponentsSchema.safeParse(mapped).success).toBe(true);
  });
});
