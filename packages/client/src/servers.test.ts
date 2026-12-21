import { Permission, type GuildRole, type ServerChannel } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  can,
  channelTree,
  entryChannel,
  hex,
  orderedChannels,
  roleColor,
  toChannelBlocks,
} from './servers.js';

function channel(
  id: string,
  type: ServerChannel['type'],
  position: number,
  parentId: string | null = null,
): ServerChannel {
  return {
    id,
    guildId: '1',
    type,
    name: `c${id}`,
    topic: null,
    position,
    parentId,
    lastMessageId: null,
    userLimit: null,
    permissions: String(Permission.VIEW_CHANNEL),
  };
}

describe('channelTree and toChannelBlocks (the list as the web and the phone paint it)', () => {
  const channels = [
    channel('10', 'text', 0),
    channel('20', 'category', 1),
    channel('21', 'voice', 1, '20'),
    channel('22', 'text', 0, '20'),
    channel('30', 'category', 2),
    channel('31', 'text', 0, '30'),
    // Below the last category, loose: it gets its own block, with room above.
    channel('40', 'text', 3),
    // Hangs from a category this person doesn't see: loose.
    channel('50', 'text', 4, '99'),
  ];

  it('orders by position, categories with their channels, and loose ones where they go', () => {
    const tree = channelTree({ channels });
    expect(
      tree.map((entry) =>
        entry.kind === 'channel'
          ? entry.channel.id
          : `${entry.category.id}[${entry.channels.map((c) => c.id).join(',')}]`,
      ),
    ).toEqual(['10', '20[22,21]', '30[31]', '40', '50']);
  });

  it('at an equal position, the loose channel before the category (servers from before reordering)', () => {
    const tree = channelTree({ channels: [channel('2', 'category', 0), channel('3', 'text', 0)] });
    expect(tree.map((entry) => entry.kind)).toEqual(['channel', 'category']);
  });

  it('groups consecutive loose channels in blocks, the ones after a category marked', () => {
    const blocks = toChannelBlocks(channelTree({ channels }));
    expect(
      blocks.map((block) =>
        block.kind === 'loose'
          ? `loose:${block.channels.map((c) => c.id).join(',')}:${String(block.afterCategory)}`
          : block.category.id,
      ),
    ).toEqual(['loose:10:false', '20', '30', 'loose:40,50:true']);
  });

  it('orderedChannels: the channels as they are seen, without categories', () => {
    expect(orderedChannels({ channels }).map((c) => c.id)).toEqual([
      '10',
      '22',
      '21',
      '31',
      '40',
      '50',
    ]);
  });

  it('entryChannel: the system channel if it is a text one, otherwise the first text one', () => {
    expect(entryChannel({ channels, systemChannelId: '31' })?.id).toBe('31');
    expect(entryChannel({ channels, systemChannelId: '21' })?.id).toBe('10');
    expect(entryChannel({ channels: [channel('21', 'voice', 0)], systemChannelId: null })).toBe(
      null,
    );
  });
});

describe('permissions and colours', () => {
  it('can reads the resolved permissions as they come from the server', () => {
    const permissions = String(Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES);
    expect(can(permissions, Permission.SEND_MESSAGES)).toBe(true);
    expect(can(permissions, Permission.MANAGE_CHANNELS)).toBe(false);
    expect(can(undefined, Permission.VIEW_CHANNEL)).toBe(false);
  });

  it('roleColor is the highest coloured role of the person', () => {
    const role = (id: string, color: number, position: number) =>
      ({ id, color, position }) as GuildRole;
    const roles = [role('a', 0xff0000, 1), role('b', 0, 5), role('c', 0x00ff00, 3)];
    expect(roleColor(roles, ['a', 'b', 'c'])).toBe(0x00ff00);
    expect(roleColor(roles, ['b'])).toBe(null);
    expect(hex(0x00ff00)).toBe('#00ff00');
  });
});
