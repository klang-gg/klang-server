import { Permission } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { channelPermissionCatalog } from './permission-catalog.js';

const bitsOf = (type: 'text' | 'voice' | 'category'): bigint[] =>
  channelPermissionCatalog(type).flatMap((group) =>
    group.permissions.map((permission) => permission.bit),
  );

describe('channelPermissionCatalog', () => {
  it('a voice channel shows the voice ones and also the text ones, because it has chat', () => {
    const voice = bitsOf('voice');
    for (const bit of [
      Permission.VIEW_CHANNEL,
      Permission.SEND_MESSAGES,
      Permission.ATTACH_FILES,
      Permission.ADD_REACTIONS,
      Permission.PIN_MESSAGES,
      Permission.MANAGE_MESSAGES,
      Permission.MENTION_EVERYONE,
      Permission.CONNECT,
      Permission.SPEAK,
    ]) {
      expect(voice).toContain(bit);
    }
  });

  it('the three thread ones (0.0.24) go in text and voice channels and in categories', () => {
    for (const type of ['text', 'voice', 'category'] as const) {
      const bits = bitsOf(type);
      expect(bits).toContain(Permission.CREATE_THREADS);
      expect(bits).toContain(Permission.SEND_MESSAGES_IN_THREADS);
      expect(bits).toContain(Permission.MANAGE_THREADS);
    }
  });

  it('using commands (0.0.26) goes in text and voice channels and in categories', () => {
    for (const type of ['text', 'voice', 'category'] as const) {
      expect(bitsOf(type)).toContain(Permission.USE_APPLICATION_COMMANDS);
    }
  });

  it('a text one does not show the voice ones', () => {
    const text = bitsOf('text');
    expect(text).toContain(Permission.SEND_MESSAGES);
    expect(text).not.toContain(Permission.CONNECT);
    expect(text).not.toContain(Permission.SPEAK);
  });

  it('a category, both (what is inside inherits them), and never the server ones', () => {
    const category = bitsOf('category');
    expect(category).toContain(Permission.SEND_MESSAGES);
    expect(category).toContain(Permission.CONNECT);
    expect(category).not.toContain(Permission.MANAGE_GUILD);
    expect(category).not.toContain(Permission.ADMINISTRATOR);
  });
});
