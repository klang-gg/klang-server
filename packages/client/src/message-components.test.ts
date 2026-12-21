import { MessageFlag, type Attachment, type Message, type SelectComponent } from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
vi.mock('./api.js', () => ({
  api: { post: (path: string, body: unknown) => post(path, body) },
  ApiRequestError: class extends Error {},
}));

const { useInteractions } = await import('./interactions.js');
const {
  canSubmitSelect,
  componentsText,
  galleryRows,
  isV2Message,
  onlyComponents,
  pressComponent,
  resolveMedia,
  selectDefaults,
  selectSendsOnChoose,
  shownComponents,
  toggleValue,
} = await import('./message-components.js');

function message(extra: Partial<Message> = {}): Message {
  return {
    id: '700',
    channelId: '500',
    guildId: '1',
    author: {
      id: '9',
      username: 'dado',
      displayName: 'Dado',
      avatarUrl: null,
      bannerUrl: null,
      accentColor: null,
      bio: null,
      isAnonymous: false,
      status: 'offline',
      flags: '0',
      overture: null,
      createdAt: new Date().toISOString(),
      bot: true,
    } as unknown as Message['author'],
    type: 'default',
    content: '',
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    flags: 0,
    attachments: [],
    reactions: [],
    embeds: null,
    editedAt: null,
    deletedAt: null,
    createdAt: new Date().toISOString(),
    call: null,
    pinnedAt: null,
    automod: null,
    ...extra,
  };
}

const V2 = MessageFlag.IS_COMPONENTS_V2;

let nonces = 0;
const nonce = (): string => `nonce-${String(++nonces)}`;

describe('the text a message reads as outside the conversation', () => {
  it('a v2 message: its text displays, the nested ones too, one per line', () => {
    const m = message({
      flags: V2,
      components: [
        { type: 10, id: 1, content: '## Hola' },
        {
          type: 17,
          id: 2,
          components: [
            {
              type: 9,
              id: 3,
              components: [{ type: 10, id: 4, content: 'dentro' }],
              accessory: { type: 2, id: 5, style: 1, label: 'x', customId: 'x' },
            },
          ],
        },
      ],
    });
    expect(isV2Message(m)).toBe(true);
    expect(componentsText(m)).toBe('## Hola\ndentro');
    expect(onlyComponents(m)).toBe(false);
  });

  it('without the flag, or without text, none; only components says "View message"', () => {
    const v1 = message({
      content: '',
      components: [
        { type: 1, id: 1, components: [{ type: 2, id: 2, style: 1, label: 'a', customId: 'a' }] },
      ],
    });
    expect(componentsText(v1)).toBeNull();
    expect(onlyComponents(v1)).toBe(true);
    expect(onlyComponents({ ...v1, content: 'hola' })).toBe(false);
    const gallery = message({
      flags: V2,
      components: [{ type: 12, id: 1, items: [{ media: { url: 'https://x.test/a.png' } }] }],
    });
    expect(componentsText(gallery)).toBeNull();
    expect(onlyComponents(gallery)).toBe(true);
    expect(isV2Message(message({ flags: V2 }))).toBe(false);
  });
});

describe('media', () => {
  const attachment: Attachment = {
    id: '42',
    filename: 'a.png',
    contentType: 'image/png',
    sizeBytes: 10,
    width: 10,
    height: 10,
    durationMs: null,
    url: 'https://attachments.test/a.png',
    placeholder: null,
  };

  it('an attachment of the message, or an external image through the proxy', () => {
    expect(resolveMedia({ attachmentId: '42' }, [attachment])).toEqual({
      kind: 'attachment',
      attachment,
    });
    expect(resolveMedia({ attachmentId: '43' }, [attachment])).toBeNull();
    expect(
      resolveMedia({ url: 'https://images.example.com/a.png', proxyUrl: 'https://img.test/x' }, []),
    ).toEqual({
      kind: 'external',
      src: 'https://img.test/x',
      url: 'https://images.example.com/a.png',
    });
    // What Klang doesn't show isn't painted.
    expect(resolveMedia({ url: 'http://127.0.0.1/a.png' }, [])).toBeNull();
  });

  it('a gallery’s rows: up to three each, the odd one first', () => {
    expect(galleryRows(1)).toEqual([1]);
    expect(galleryRows(3)).toEqual([1, 2]);
    expect(galleryRows(5)).toEqual([2, 3]);
    expect(galleryRows(10)).toEqual([1, 3, 3, 3]);
    expect(galleryRows(0)).toEqual([]);
    for (let n = 1; n <= 10; n++) {
      expect(galleryRows(n).reduce((a, b) => a + b, 0)).toBe(n);
    }
  });
});

describe('what a message shows of its components', () => {
  const row = {
    type: 1 as const,
    id: 1,
    components: [{ type: 2 as const, id: 2, style: 1 as const, label: 'Go', customId: 'go' }],
  };
  const text = { type: 10 as const, id: 3, content: 'hola' };

  it('a v1 message, only its action rows; a v2 one, all of it; none, nothing', () => {
    const components = [row, text] as unknown as NonNullable<Message['components']>;
    expect(shownComponents(message({ components }))).toEqual([row]);
    expect(shownComponents(message({ flags: V2, components }))).toEqual(components);
    expect(shownComponents(message())).toEqual([]);
  });
});

describe('selects', () => {
  const several: SelectComponent = {
    type: 3,
    customId: 's',
    minValues: 1,
    maxValues: 2,
    options: [
      { label: 'A', value: 'a', default: true },
      { label: 'B', value: 'b' },
      { label: 'C', value: 'c' },
    ],
  };

  it('start with their defaults', () => {
    expect(selectDefaults(several)).toEqual(['a']);
    expect(
      selectDefaults({ type: 5, customId: 'u', defaultValues: [{ id: '3', type: 'user' }] }),
    ).toEqual(['3']);
  });

  it('send only what’s within their limits and changed', () => {
    expect(canSubmitSelect(several, ['a'], ['a'])).toBe(false);
    expect(canSubmitSelect(several, ['a', 'b'], ['a'])).toBe(true);
    expect(canSubmitSelect(several, ['b'], ['a'])).toBe(true);
    expect(canSubmitSelect(several, [], ['a'])).toBe(false);
    expect(canSubmitSelect(several, ['a', 'b', 'c'], [])).toBe(false);
  });

  it('send on choosing with one value to choose, and on closing otherwise', () => {
    expect(selectSendsOnChoose({})).toBe(true);
    expect(selectSendsOnChoose({ minValues: 1, maxValues: 1 })).toBe(true);
    expect(selectSendsOnChoose({ minValues: 0, maxValues: 1 })).toBe(false);
    expect(selectSendsOnChoose(several)).toBe(false);
  });

  it('never mark past their maximum', () => {
    expect(toggleValue(['a'], 'b', 2)).toEqual(['a', 'b']);
    expect(toggleValue(['a', 'b'], 'c', 2)).toEqual(['a', 'b']);
    expect(toggleValue(['a', 'b'], 'a', 2)).toEqual(['b']);
  });
});

describe('pressing', () => {
  beforeEach(() => {
    post.mockReset();
    useInteractions.setState({
      pending: {},
      clicks: {},
      ephemeral: {},
      rows: {},
      autocomplete: null,
    });
  });

  it('waits at once and sends the component interaction with the nonce', async () => {
    post.mockResolvedValue({ id: '88' });
    pressComponent({
      message: message(),
      customId: 'red',
      componentType: 2,
      nonce: nonce(),
      onError: vi.fn(),
    });
    const click = useInteractions.getState().clicks['700'];
    expect(click).toMatchObject({
      phase: 'sending',
      customId: 'red',
      application: { id: '9', name: 'Dado' },
    });
    expect(post).toHaveBeenCalledWith('/api/v1/interactions', {
      kind: 'component',
      channelId: '500',
      messageId: '700',
      customId: 'red',
      componentType: 2,
      nonce: click?.nonce,
    });
    await vi.waitFor(() => {
      expect(useInteractions.getState().clicks['700']?.id).toBe('88');
    });
    // A second press while it waits does nothing.
    pressComponent({
      message: message(),
      customId: 'red',
      componentType: 2,
      nonce: nonce(),
      onError: vi.fn(),
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('an ephemeral message says so, and a select sends its values', () => {
    post.mockResolvedValue({ id: '89' });
    pressComponent({
      message: message({ id: '701', flags: MessageFlag.EPHEMERAL }),
      customId: 's',
      componentType: 3,
      values: ['a', 'b'],
      nonce: nonce(),
      onError: vi.fn(),
    });
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      messageId: '701',
      ephemeral: true,
      values: ['a', 'b'],
      componentType: 3,
    });
  });

  it('a refused request gives the controls back', async () => {
    post.mockRejectedValue(new Error('no'));
    pressComponent({
      message: message(),
      customId: 'red',
      componentType: 2,
      nonce: nonce(),
      onError: vi.fn(),
    });
    await vi.waitFor(() => {
      expect(useInteractions.getState().clicks['700']).toBeUndefined();
    });
  });
});
