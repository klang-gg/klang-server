import type { Server } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { convertTypedChannels, channelsToMention } from './channel-mentions.js';
import type { MentionCandidate } from './suggestions.js';

const channels: MentionCandidate[] = [
  { kind: 'channel', id: '1', name: 'general' },
  { kind: 'channel', id: '2', name: 'normas' },
  { kind: 'channel', id: '3', name: 'español' },
];
const search = (query: string) => channels.filter((c) => c.name.startsWith(query.toLowerCase()));

describe('convertTypedChannels', () => {
  it('#name of a channel that exists becomes <#id>; one that does not, stays', () => {
    expect(convertTypedChannels('lee #normas y #General, no #nada.', search)).toBe(
      'lee <#2> y <#1>, no #nada.',
    );
    expect(convertTypedChannels('(#español)', search)).toBe('(<#3>)');
  });

  it('inside code, or stuck to a word, no', () => {
    expect(convertTypedChannels('`#general` y ```\n#normas\n``` y a#general', search)).toBe(
      '`#general` y ```\n#normas\n``` y a#general',
    );
  });

  it('without a search (a DM), as is', () => {
    expect(convertTypedChannels('#general', undefined)).toBe('#general');
  });

  it('a channel with an emoji in front is mentioned without typing it, if there are not two alike', () => {
    const withEmojis: MentionCandidate[] = [
      { kind: 'channel', id: '4', name: '🙋help' },
      { kind: 'channel', id: '5', name: '💬general' },
      { kind: 'channel', id: '6', name: 'general' },
      { kind: 'channel', id: '7', name: '🎨temas' },
      { kind: 'channel', id: '8', name: '🖌️temas' },
    ];
    const includes = (query: string) =>
      withEmojis.filter((c) => c.name.toLowerCase().includes(query.toLowerCase()));
    // The exact one wins; `temas` is there twice with different emojis and isn't guessed.
    expect(convertTypedChannels('#help, #general y #temas', includes)).toBe('<#4>, <#6> y #temas');
  });
});

describe('channelsToMention', () => {
  const server = (names: readonly string[]) =>
    ({
      channels: names.map((name, i) => ({
        id: String(i + 1),
        type: 'text',
        name,
        position: i,
        parentId: null,
      })),
    }) as unknown as Server;

  it('with just the # they all show, not the first 8', () => {
    const names = Array.from({ length: 20 }, (_, i) => `canal-${String(i + 1)}`);
    expect(channelsToMention(server(names), '')).toHaveLength(20);
  });

  it('first those that start with what is typed, even if they have an emoji in front', () => {
    const list = channelsToMention(server(['🐛bug-reports', '🙋help', 'chat-help']), 'h');
    expect(list.map((c) => c.name)).toEqual(['🙋help', 'chat-help']);
  });
});
