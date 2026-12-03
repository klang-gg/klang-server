import type { ServerData } from '@klang/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createViewScheduler,
  rawOverwritesOf,
  VIEWS_DEBOUNCE_MS,
  type ViewTargets,
} from './views.js';

/** The views rebuilt after a burst of changes: one rebuild per server, for whom it's needed. */
describe('createViewScheduler', () => {
  const rebuilt: [string, ViewTargets][] = [];
  const watched = new Set(['1', '2']);
  let viewChanged: (guildId: string, userId: string | null) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    rebuilt.length = 0;
    viewChanged = createViewScheduler({
      isWatched: (guildId) => watched.has(guildId),
      rebuild: (guildId, who) => rebuilt.push([guildId, who]),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gathers a burst into one rebuild per server, with the people named', () => {
    viewChanged('1', '9');
    viewChanged('1', '8');
    viewChanged('2', '9');
    expect(rebuilt).toEqual([]);

    vi.advanceTimersByTime(VIEWS_DEBOUNCE_MS);
    expect(rebuilt).toEqual([
      ['1', new Set(['9', '8'])],
      ['2', new Set(['9'])],
    ]);
  });

  it('a change for everyone wins over the named ones, before or after', () => {
    viewChanged('1', '9');
    viewChanged('1', null);
    viewChanged('1', '8');
    vi.advanceTimersByTime(VIEWS_DEBOUNCE_MS);
    expect(rebuilt).toEqual([['1', 'all']]);
  });

  it('a server nobody here is in is not scheduled', () => {
    viewChanged('3', null);
    vi.advanceTimersByTime(VIEWS_DEBOUNCE_MS);
    expect(rebuilt).toEqual([]);
  });

  it('after a rebuild, the next change waits for its own window', () => {
    viewChanged('1', null);
    vi.advanceTimersByTime(VIEWS_DEBOUNCE_MS);
    viewChanged('1', '9');
    expect(rebuilt).toHaveLength(1);
    vi.advanceTimersByTime(VIEWS_DEBOUNCE_MS);
    expect(rebuilt).toEqual([
      ['1', 'all'],
      ['1', new Set(['9'])],
    ]);
  });
});

/** The raw overwrites the bots' gateway needs for `permission_overwrites` (bot-api's `toApiChannel`). */
describe('rawOverwritesOf', () => {
  const row = (channelId: bigint, targetId: bigint, extra: object = {}) => ({
    channelId,
    targetId,
    targetType: 'role' as const,
    allow: 1n,
    deny: 2n,
    compatAllow: null,
    compatDeny: null,
    ...extra,
  });
  // Only what `rawOverwritesOf` reads: the channels' parents and the stored rows.
  const data = {
    channels: [
      { id: 10n, parentId: null },
      { id: 20n, parentId: 10n },
    ],
    overwriteRows: new Map([
      ['10', [row(10n, 1n)]],
      ['20', [row(20n, 5n, { targetType: 'member', compatAllow: 1n << 40n })]],
    ]),
  } as unknown as ServerData;

  it("gives a channel's own and its category's, with the type and the compat bits", () => {
    expect(rawOverwritesOf(data, '20')).toEqual({
      overwrites: [
        { id: '5', type: 'member', allow: 1n, deny: 2n, compatAllow: 1n << 40n, compatDeny: null },
      ],
      categoryOverwrites: [
        { id: '1', type: 'role', allow: 1n, deny: 2n, compatAllow: null, compatDeny: null },
      ],
    });
  });

  it('a channel without a category has none; one without overwrites, an empty list', () => {
    expect(rawOverwritesOf(data, '10').categoryOverwrites).toBeNull();
    expect(rawOverwritesOf({ ...data, overwriteRows: new Map() }, '20')).toEqual({
      overwrites: [],
      categoryOverwrites: [],
    });
  });
});
