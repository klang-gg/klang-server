import type { PrivateChannel } from '@klang/client/gateway-store';
import type { PublicUser, Relationship, Server } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  fold,
  isSwitcherShortcut,
  matchName,
  parseQuery,
  placeOf,
  rankSwitcher,
  switcherItems,
  type SwitcherSource,
} from './quick-switcher.js';

const NOW = Date.UTC(2026, 9, 26, 12);
const DAY = 86_400_000;

function user(id: string, displayName: string, username: string): PublicUser {
  return { id, displayName, username, avatarUrl: null, accentColor: null } as PublicUser;
}

function channel(
  id: string,
  name: string,
  type: 'text' | 'voice' | 'category' = 'text',
): Server['channels'][number] {
  return { id, name, type } as Server['channels'][number];
}

function server(id: string, name: string, channels: Server['channels']): Server {
  return { id, name, iconUrl: null, channels } as Server;
}

function dm(channelId: string, other: PublicUser, lastMessageId: string | null): PrivateChannel {
  return {
    guildId: `g${channelId}`,
    channelId,
    type: 'dm',
    name: null,
    iconUrl: null,
    ownerId: null,
    recipients: [other],
    lastMessageId,
  };
}

const ana = user('1', 'Ana', 'ana_g');
const luis = user('2', 'Luis', 'luisito');
const marta = user('3', 'Marta', 'marta');

function source(overrides: Partial<SwitcherSource> = {}): SwitcherSource {
  return {
    servers: [
      server('100', 'Club de lectura', [
        channel('101', 'Charla', 'category'),
        channel('102', 'general'),
        channel('103', 'anuncios'),
        channel('104', 'Sala de estar', 'voice'),
      ]),
      server('200', 'Gaming', [channel('201', 'general'), channel('202', 'clips')]),
    ],
    privateChannels: [dm('10', ana, '500'), dm('11', luis, '400')],
    relationships: [
      { user: ana, type: 'friend', createdAt: '' },
      { user: marta, type: 'friend', createdAt: '' },
      { user: user('4', 'Bloqueado', 'blk'), type: 'blocked', createdAt: '' },
    ] as Relationship[],
    readStates: {},
    lastMessages: {},
    mutedGuilds: {},
    mutedChannels: {},
    ...overrides,
  };
}

const names = (ranked: ReturnType<typeof rankSwitcher>): string[] =>
  ranked.map(({ item }) => (item.context === null ? item.name : `${item.name} (${item.context})`));

describe('switcherItems', () => {
  it('conversations, servers with their channels (no categories) and friends without a DM', () => {
    const items = switcherItems(source(), NOW);
    expect(items.map((item) => item.key)).toEqual([
      'dm:10',
      'dm:11',
      'server:100',
      'channel:102',
      'channel:103',
      'channel:104',
      'server:200',
      'channel:201',
      'channel:202',
      // Ana has a DM: she isn't twice. The blocked one isn't a friend.
      'friend:3',
    ]);
  });

  it('what is muted does not claim, but keeps its mentions', () => {
    const items = switcherItems(
      source({
        lastMessages: { '102': '900', '201': '900' },
        readStates: { '201': { lastReadMessageId: '100', mentionCount: 2 } },
        mutedGuilds: { '200': NOW + DAY },
        mutedChannels: { '103': Infinity },
      }),
      NOW,
    );
    const byKey = new Map(items.map((item) => [item.key, item]));
    expect(byKey.get('channel:102')).toMatchObject({ unread: true, muted: false });
    expect(byKey.get('channel:103')).toMatchObject({ unread: false, muted: true });
    expect(byKey.get('channel:201')).toMatchObject({ unread: false, muted: true, mentions: 2 });
    expect(byKey.get('server:200')).toMatchObject({ unread: false, muted: true, mentions: 2 });
    expect(byKey.get('server:100')).toMatchObject({ unread: true, muted: false });
  });
});

describe('parseQuery', () => {
  it('reads the prefixes like Discord', () => {
    expect(parseQuery('#gen')).toEqual({ scope: 'channels', text: 'gen' });
    expect(parseQuery(' ! sala ')).toEqual({ scope: 'voice', text: 'sala' });
    expect(parseQuery('@ana')).toEqual({ scope: 'people', text: 'ana' });
    expect(parseQuery('*club')).toEqual({ scope: 'servers', text: 'club' });
    expect(parseQuery('club #1')).toEqual({ scope: 'all', text: 'club #1' });
  });
});

describe('matchName', () => {
  it('without accents or case', () => {
    expect(fold('Él ÑANDÚ')).toBe('el nandu');
    expect(matchName('ela', 'Élan')?.score).toBe(800 - 4);
    expect(matchName('cafe', 'Café')?.score).toBe(1000);
  });

  it('in tiers: whole, start, word start, anywhere, letters in order', () => {
    const score = (query: string, name: string): number => matchName(query, name)?.score ?? -1;
    expect(score('general', 'general')).toBeGreaterThan(score('gen', 'general'));
    expect(score('gen', 'general')).toBeGreaterThan(score('gen', 'off-general'));
    expect(score('gen', 'off-general')).toBeGreaterThan(score('ner', 'general'));
    expect(score('ner', 'general')).toBeGreaterThan(score('gnrl', 'general'));
    expect(score('gnrl', 'general')).toBeGreaterThan(0);
    expect(matchName('xyz', 'general')).toBeNull();
    expect(matchName('lareneg', 'general')).toBeNull();
  });

  it('the highlighted letters are those of the original name', () => {
    expect(matchName('sala', 'Sala de estar')?.ranges).toEqual([[0, 4]]);
    expect(matchName('de', 'Sala de estar')?.ranges).toEqual([[5, 7]]);
    // `ú` is one letter of the original even if folding it gives one too.
    expect(matchName('nandu', 'Ñandú')?.ranges).toEqual([[0, 5]]);
    expect(matchName('sde', 'Sala de estar')?.ranges).toEqual([
      [0, 1],
      [5, 7],
    ]);
  });
});

describe('rankSwitcher', () => {
  const items = switcherItems(source(), NOW);

  it('by how well it matches, the shortest first on a tie', () => {
    expect(names(rankSwitcher(items, 'gen', {}, NOW, null))).toEqual([
      'general (Club de lectura)',
      'general (Gaming)',
    ]);
    expect(names(rankSwitcher(items, 'a', {}, NOW, null)).slice(0, 2)).toEqual([
      'Ana',
      'anuncios (Club de lectura)',
    ]);
  });

  it('a person by their username too, a step below their name', () => {
    expect(names(rankSwitcher(items, 'luisito', {}, NOW, null))).toEqual(['Luis']);
    expect(names(rankSwitcher(items, 'marta', {}, NOW, null))).toEqual(['Marta']);
  });

  it('with a prefix, only that kind', () => {
    expect(names(rankSwitcher(items, '#a', {}, NOW, null))).toEqual([
      'anuncios (Club de lectura)',
      'Sala de estar (Club de lectura)',
      'general (Club de lectura)',
      'general (Gaming)',
    ]);
    expect(names(rankSwitcher(items, '!', {}, NOW, null))).toEqual([
      'Sala de estar (Club de lectura)',
    ]);
    expect(names(rankSwitcher(items, '*', {}, NOW, null))).toEqual(['Club de lectura', 'Gaming']);
    expect(names(rankSwitcher(items, '@', {}, NOW, null))).toEqual(['Ana', 'Luis', 'Marta']);
  });

  it('what calls you and where you have been go up; where you are goes down', () => {
    const calling = switcherItems(
      source({
        lastMessages: { '201': '900' },
        readStates: { '201': { lastReadMessageId: '100', mentionCount: 0 } },
      }),
      NOW,
    );
    expect(names(rankSwitcher(calling, 'general', {}, NOW, null))[0]).toBe('general (Gaming)');
    expect(
      names(rankSwitcher(items, 'general', { 'channel:201': NOW - 60_000 }, NOW, null))[0],
    ).toBe('general (Gaming)');
    expect(names(rankSwitcher(items, 'general', {}, NOW, 'channel:102'))[0]).toBe(
      'general (Gaming)',
    );
  });

  it('empty: mentions, unread, recent, then your conversations and servers; not every channel', () => {
    const state = switcherItems(
      source({
        lastMessages: { '103': '900', '202': '900' },
        readStates: {
          '10': { lastReadMessageId: '500', mentionCount: 0 },
          '11': { lastReadMessageId: '400', mentionCount: 0 },
          '202': { lastReadMessageId: '1', mentionCount: 3 },
        },
      }),
      NOW,
    );
    const recents = { 'channel:201': NOW - DAY, 'dm:11': NOW - 1000, 'channel:102': NOW - 10 };
    expect(names(rankSwitcher(state, '', recents, NOW, 'channel:102'))).toEqual([
      'clips (Gaming)',
      'anuncios (Club de lectura)',
      'Luis',
      'general (Gaming)',
      'Ana',
      'Club de lectura',
      'Gaming',
      // Where you are, last.
      'general (Club de lectura)',
    ]);
  });

  it('nothing for what nothing is called', () => {
    expect(rankSwitcher(items, 'zzz', {}, NOW, null)).toEqual([]);
  });
});

describe('placeOf', () => {
  it('a server channel and its server, or a conversation', () => {
    expect(placeOf('/servers/100/102', [])).toEqual(['channel:102', 'server:100']);
    expect(placeOf('/messages/10', [dm('10', ana, null)])).toEqual(['dm:10']);
    expect(placeOf('/messages', [])).toEqual([]);
    expect(placeOf('/servers/100/stats', [])).toEqual([]);
  });
});

describe('isSwitcherShortcut', () => {
  const press = (overrides: Partial<Parameters<typeof isSwitcherShortcut>[0]>) => ({
    key: 'k',
    code: 'KeyK',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  });

  it('Ctrl+K, and ⌘K on macOS', () => {
    expect(isSwitcherShortcut(press({ ctrlKey: true }), false)).toBe(true);
    expect(isSwitcherShortcut(press({ ctrlKey: true, key: 'K' }), false)).toBe(true);
    expect(isSwitcherShortcut(press({ metaKey: true }), true)).toBe(true);
    expect(isSwitcherShortcut(press({ ctrlKey: true }), true)).toBe(false);
    expect(isSwitcherShortcut(press({ metaKey: true }), false)).toBe(false);
  });

  it('not with Alt (AltGr), Shift, another key or while composing', () => {
    expect(isSwitcherShortcut(press({ ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isSwitcherShortcut(press({ ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isSwitcherShortcut(press({ ctrlKey: true, key: 'j', code: 'KeyJ' }), false)).toBe(false);
    expect(isSwitcherShortcut(press({ ctrlKey: true, isComposing: true }), false)).toBe(false);
  });

  it('the K of the layout, and on a non-Latin one the key where the K is', () => {
    // Dvorak: the K is elsewhere, and the key that is K in QWERTY types "t".
    expect(isSwitcherShortcut(press({ ctrlKey: true, key: 't' }), false)).toBe(false);
    expect(isSwitcherShortcut(press({ ctrlKey: true, key: 'k', code: 'KeyV' }), false)).toBe(true);
    // Russian: that key types "л".
    expect(isSwitcherShortcut(press({ ctrlKey: true, key: 'л' }), false)).toBe(true);
  });
});

describe('what is noise does not match', () => {
  it('a username only matches whole, by its start, a word start or a piece of it', () => {
    expect(matchName('gen', 'guest-w5ns9vgr9m', false)).toBeNull();
    expect(matchName('w5ns', 'guest-w5ns9vgr9m', false)?.score).toBeGreaterThan(0);
    expect(matchName('guest', 'guest-w5ns9vgr9m', false)?.score).toBeGreaterThan(0);
  });

  it('"gen" does not bring someone whose only hit is a guest-… username', () => {
    const guest = user('9', 'Pablo', 'guest-w5ns9vgr9m');
    const items = switcherItems(
      source({
        privateChannels: [dm('12', guest, '300')],
        relationships: [
          { user: user('8', 'Marta', 'guest-g7en2kq'), type: 'friend', createdAt: '' },
        ],
      }),
      NOW,
    );
    expect(names(rankSwitcher(items, 'gen', {}, NOW, null))).toEqual([
      'general (Club de lectura)',
      'general (Gaming)',
    ]);
    // By a real piece of their username, they do.
    expect(names(rankSwitcher(items, 'w5ns', {}, NOW, null))).toEqual(['Pablo']);
  });

  it('letters scattered over a long name are not a match, an acronym is', () => {
    expect(matchName('gen', 'Gran Bretaña neutral')).toBeNull();
    expect(matchName('gbn', 'Gran Bretaña neutral')?.score).toBeGreaterThan(100);
    expect(matchName('cdl', 'Club de lectura')?.score).toBeGreaterThan(100);
    expect(matchName('gnrl', 'general')?.score).toBeGreaterThan(100);
  });
});
