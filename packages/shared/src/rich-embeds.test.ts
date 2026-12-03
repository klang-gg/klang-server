import { describe, expect, it } from 'vitest';

import {
  RICH_EMBED_LIMITS,
  attachmentReference,
  cleanRichEmbeds,
  discordEmbedsInputSchema,
  hasEmbedAttachmentReferences,
  httpsImageUrl,
  linkUrl,
  resolveEmbedAttachments,
  richEmbedSchema,
  richEmbedsLength,
  toDiscordEmbed,
} from './rich-embeds.js';

const parse = (embeds: unknown) => discordEmbedsInputSchema.safeParse(embeds);

describe('Discord’s caps', () => {
  it('at most 10 embeds per message', () => {
    const one = { title: 'x' };
    expect(parse(Array.from({ length: 10 }, () => one)).success).toBe(true);
    expect(parse(Array.from({ length: 11 }, () => one)).success).toBe(false);
  });

  it('each field’s cap', () => {
    expect(parse([{ title: 'x'.repeat(256) }]).success).toBe(true);
    expect(parse([{ title: 'x'.repeat(257) }]).success).toBe(false);
    expect(parse([{ description: 'x'.repeat(4096) }]).success).toBe(true);
    expect(parse([{ description: 'x'.repeat(4097) }]).success).toBe(false);
    expect(parse([{ footer: { text: 'x'.repeat(2049) } }]).success).toBe(false);
    expect(parse([{ author: { name: 'x'.repeat(257) } }]).success).toBe(false);
    expect(parse([{ fields: [{ name: 'x'.repeat(257), value: 'y' }] }]).success).toBe(false);
    expect(parse([{ fields: [{ name: 'x', value: 'y'.repeat(1025) }] }]).success).toBe(false);
    const field = { name: 'n', value: 'v' };
    expect(parse([{ fields: Array.from({ length: 25 }, () => field) }]).success).toBe(true);
    expect(parse([{ fields: Array.from({ length: 26 }, () => field) }]).success).toBe(false);
  });

  it('fields need a name and a value, like in Discord', () => {
    expect(parse([{ fields: [{ name: '', value: 'v' }] }]).success).toBe(false);
    expect(parse([{ fields: [{ name: 'n', value: '' }] }]).success).toBe(false);
  });

  it('6000 characters across every embed of the message', () => {
    const half = { description: 'x'.repeat(3000) };
    expect(parse([half, half]).success).toBe(true);
    expect(parse([half, half, { title: 'x' }]).success).toBe(false);
    expect(
      richEmbedsLength([
        {
          title: 'ab',
          description: 'cde',
          author: { name: 'f' },
          footer: { text: 'gh' },
          fields: [{ name: 'i', value: 'jk' }],
        },
      ]),
    ).toBe(11);
  });

  it('the colour is an RGB integer', () => {
    expect(parse([{ title: 'x', color: 0xffffff }]).success).toBe(true);
    expect(parse([{ title: 'x', color: 0x1000000 }]).success).toBe(false);
    expect(parse([{ title: 'x', color: -1 }]).success).toBe(false);
  });
});

describe('what gets stored', () => {
  it('Discord’s snake_case as camelCase, with every part', () => {
    const [embed] = cleanRichEmbeds(
      discordEmbedsInputSchema.parse([
        {
          type: 'rich',
          title: 'Deploy finished',
          url: 'https://ci.example.com/runs/12',
          description: '**api** is live',
          color: 0x2ecc71,
          timestamp: '2026-11-08T10:00:00+01:00',
          author: {
            name: 'CI',
            url: 'https://ci.example.com',
            icon_url: 'https://ci.example.com/icon.png',
          },
          footer: { text: 'main', icon_url: 'https://ci.example.com/branch.png' },
          image: { url: 'https://ci.example.com/graph.png' },
          thumbnail: { url: 'https://ci.example.com/thumb.png' },
          fields: [
            { name: 'Duration', value: '3 min', inline: true },
            { name: 'Commit', value: 'abc1234' },
          ],
        },
      ]),
    );
    expect(embed).toEqual({
      title: 'Deploy finished',
      url: 'https://ci.example.com/runs/12',
      description: '**api** is live',
      color: 0x2ecc71,
      timestamp: '2026-11-08T09:00:00.000Z',
      author: {
        name: 'CI',
        url: 'https://ci.example.com/',
        iconUrl: 'https://ci.example.com/icon.png',
      },
      footer: { text: 'main', iconUrl: 'https://ci.example.com/branch.png' },
      image: { url: 'https://ci.example.com/graph.png' },
      thumbnail: { url: 'https://ci.example.com/thumb.png' },
      fields: [
        { name: 'Duration', value: '3 min', inline: true },
        { name: 'Commit', value: 'abc1234', inline: false },
      ],
    });
    expect(richEmbedSchema.safeParse(embed).success).toBe(true);
  });

  it('images and icons only by https: the rest are dropped and the embed stays', () => {
    const [embed] = cleanRichEmbeds(
      discordEmbedsInputSchema.parse([
        {
          title: 'x',
          image: { url: 'http://insecure.example.com/a.png' },
          thumbnail: { url: 'data:image/png;base64,AAAA' },
          author: { name: 'a', icon_url: 'javascript:alert(1)' },
          footer: { text: 'f', icon_url: 'ftp://example.com/x.png' },
        },
      ]),
    );
    expect(embed).toEqual({ title: 'x', author: { name: 'a' }, footer: { text: 'f' } });
  });

  it('links only http or https', () => {
    expect(linkUrl('http://example.com/a')).toBe('http://example.com/a');
    expect(linkUrl('https://example.com/a')).toBe('https://example.com/a');
    expect(linkUrl('javascript:alert(1)')).toBeNull();
    expect(linkUrl('data:text/html,hi')).toBeNull();
    expect(linkUrl('not a url')).toBeNull();
    expect(httpsImageUrl('http://example.com/a.png')).toBeNull();
    expect(httpsImageUrl(`https://example.com/${'a'.repeat(RICH_EMBED_LIMITS.url)}`)).toBeNull();
    const [embed] = cleanRichEmbeds([{ title: 'x', url: 'javascript:alert(1)' }]);
    expect(embed).toEqual({ title: 'x' });
  });

  it('images only from the Internet, as the link previews (docs/09, the 0.0.25 review)', () => {
    expect(httpsImageUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
    expect(httpsImageUrl('https://cdn.example.com:443/a.png')).toBe(
      'https://cdn.example.com/a.png',
    );
    // What each reader's browser would request on their own network, or with credentials.
    for (const url of [
      'https://192.168.1.1/cgi-bin/reboot.png',
      'https://10.0.0.1/a.png',
      'https://[::1]/a.png',
      'https://localhost/a.png',
      'https://router/a.png',
      'https://printer.local/a.png',
      'https://nas.lan/a.png',
      'https://intranet.corp/a.png',
      'https://example.com:8443/a.png',
      'https://user:secret@example.com/a.png',
    ]) {
      expect(httpsImageUrl(url), url).toBeNull();
    }
    const [embed] = cleanRichEmbeds([
      {
        title: 'x',
        image: { url: 'https://192.168.1.1/a.png' },
        thumbnail: { url: 'https://example.com/t.png' },
      },
    ]);
    expect(embed).toEqual({ title: 'x', thumbnail: { url: 'https://example.com/t.png' } });
  });

  it('ignores video, provider and the types that are not rich', () => {
    const embeds = cleanRichEmbeds(
      discordEmbedsInputSchema.parse([
        { type: 'video', title: 'a video' },
        { type: 'rich', title: 'kept', video: { url: 'https://x' }, provider: { name: 'y' } },
        { title: 'no type is rich' },
      ]),
    );
    expect(embeds).toEqual([{ title: 'kept' }, { title: 'no type is rich' }]);
  });

  it('drops the embeds with nothing to show, and the dates that cannot be read', () => {
    expect(cleanRichEmbeds([{}])).toEqual([]);
    expect(cleanRichEmbeds([{ color: 0xff0000 }])).toEqual([]);
    expect(cleanRichEmbeds([{ image: { url: 'http://x.example/a.png' } }])).toEqual([]);
    expect(cleanRichEmbeds([{ title: '   ' }])).toEqual([]);
    expect(cleanRichEmbeds([{ title: 'x', timestamp: 'yesterday' }])).toEqual([{ title: 'x' }]);
  });

  it('a link without a title has nowhere to go', () => {
    expect(cleanRichEmbeds([{ description: 'd', url: 'https://x.example' }])).toEqual([
      { description: 'd' },
    ]);
  });

  it('goes back to Discord’s shape for the response', () => {
    expect(
      toDiscordEmbed({
        title: 't',
        author: { name: 'a', iconUrl: 'https://x.example/i.png' },
        footer: { text: 'f' },
        fields: [{ name: 'n', value: 'v', inline: true }],
      }),
    ).toEqual({
      type: 'rich',
      title: 't',
      author: { name: 'a', icon_url: 'https://x.example/i.png' },
      footer: { text: 'f' },
      fields: [{ name: 'n', value: 'v', inline: true }],
    });
  });
});

describe('the image proxy (Klang 0.0.25)', () => {
  it('drops the images of Discord’s CDNs when storing them (docs/12, 1.4)', () => {
    const [embed] = cleanRichEmbeds([
      {
        title: 'x',
        author: { name: 'a', icon_url: 'https://cdn.discordapp.com/avatars/1/a.png' },
        footer: { text: 'f', icon_url: 'https://media.discordapp.net/a.png' },
        image: { url: 'https://images-ext-1.discordapp.net/external/a.png' },
        thumbnail: { url: 'https://example.com/t.png' },
      },
    ]);
    expect(embed).toEqual({
      title: 'x',
      author: { name: 'a' },
      footer: { text: 'f' },
      thumbnail: { url: 'https://example.com/t.png' },
    });
  });

  it('never stores a proxy address the service sent', () => {
    const [embed] = cleanRichEmbeds(
      discordEmbedsInputSchema.parse([
        { title: 'x', image: { url: 'https://example.com/a.png', proxy_url: 'https://evil' } },
      ]),
    );
    expect(embed).toEqual({ title: 'x', image: { url: 'https://example.com/a.png' } });
  });

  it('hands out proxy_url and proxy_icon_url in Discord’s shape', () => {
    expect(
      toDiscordEmbed({
        author: { name: 'a', iconUrl: 'https://x.example/i.png', proxyIconUrl: 'https://p/1' },
        footer: { text: 'f', iconUrl: 'https://x.example/f.png', proxyIconUrl: 'https://p/2' },
        image: { url: 'https://x.example/a.png', proxyUrl: 'https://p/3' },
        thumbnail: { url: 'https://x.example/t.png', proxyUrl: 'https://p/4' },
      }),
    ).toEqual({
      type: 'rich',
      author: { name: 'a', icon_url: 'https://x.example/i.png', proxy_icon_url: 'https://p/1' },
      footer: { text: 'f', icon_url: 'https://x.example/f.png', proxy_icon_url: 'https://p/2' },
      image: { url: 'https://x.example/a.png', proxy_url: 'https://p/3' },
      thumbnail: { url: 'https://x.example/t.png', proxy_url: 'https://p/4' },
    });
  });
});

describe('attachment:// (a bot’s files, Klang 0.0.27, U7)', () => {
  const embed = {
    title: 'A cat',
    image: { url: 'attachment://cat.png' },
    thumbnail: { url: 'attachment://missing.png' },
    author: { name: 'Ana', icon_url: 'attachment://cat.png' },
    footer: { text: 'f', icon_url: 'https://x.example/f.png' },
  };

  it('reads the file name of a reference, and nothing else', () => {
    expect(attachmentReference('attachment://cat.png')).toBe('cat.png');
    expect(attachmentReference('  attachment://a b.png ')).toBe('a b.png');
    expect(attachmentReference('attachment://')).toBeNull();
    expect(attachmentReference('https://x.example/a.png')).toBeNull();
    expect(attachmentReference(undefined)).toBeNull();
  });

  it('without the option, a reference is dropped like any image Klang doesn’t show', () => {
    const [clean] = cleanRichEmbeds([embed]);
    expect(clean?.image).toBeUndefined();
    expect(clean?.author).toEqual({ name: 'Ana' });
  });

  it('with it, kept until the message is written, then resolved to the file or dropped', () => {
    const kept = cleanRichEmbeds([embed], { attachments: true });
    expect(kept[0]?.image).toEqual({ url: 'attachment://cat.png' });
    expect(hasEmbedAttachmentReferences(kept)).toBe(true);

    const url = 'https://cdn.example/adjuntos/1/2-x';
    const resolved = resolveEmbedAttachments(kept, (name) => (name === 'cat.png' ? url : null));
    expect(resolved).toEqual([
      {
        title: 'A cat',
        image: { url },
        author: { name: 'Ana', iconUrl: url },
        footer: { text: 'f', iconUrl: 'https://x.example/f.png' },
      },
    ]);
    expect(hasEmbedAttachmentReferences(resolved)).toBe(false);
  });

  it('an embed left with nothing to show goes', () => {
    const onlyImage = cleanRichEmbeds([{ image: { url: 'attachment://x.png' } }], {
      attachments: true,
    });
    expect(onlyImage).toHaveLength(1);
    expect(resolveEmbedAttachments(onlyImage, () => null)).toEqual([]);
  });
});
