import type { Server } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { channelsToMention } from './channel-mentions.js';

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
