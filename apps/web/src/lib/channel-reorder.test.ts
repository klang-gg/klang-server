import { describe, expect, it } from 'vitest';

import {
  rowsWithout,
  projectDrop,
  reorderChannels,
  type ChannelNode,
  type DropProjection,
} from './channel-reorder.js';

const loose = (id: string): ChannelNode => ({ id, isCategory: false, level: 0, parent: null });
const category = (id: string): ChannelNode => ({ id, isCategory: true, level: 0, parent: null });
const child = (id: string, parent: string): ChannelNode => ({
  id,
  isCategory: false,
  level: 1,
  parent,
});

/** A partial projection, typed so that renaming its fields follows here too. */
const projection = (expected: Partial<DropProjection>) => expected;

/**
 *   general           (loose)
 *   CHAT
 *     memes
 *     plans
 *   VOICE
 *     room
 *   EMPTY
 */
const FLAT: ChannelNode[] = [
  loose('general'),
  category('chat'),
  child('memes', 'chat'),
  child('plans', 'chat'),
  category('voice'),
  child('room', 'voice'),
  category('empty'),
];
const node = (id: string): ChannelNode => FLAT.find((n) => n.id === id) ?? loose(id);

/** Drops `id` in gap `gap` (counted without it) with `steps` of horizontal movement. */
function drop(id: string, gap: number, steps = 0) {
  const active = node(id);
  const result = projectDrop(rowsWithout(FLAT, active), active, gap, steps);
  return { projection: result, items: reorderChannels(FLAT, active, result) };
}

const parentOf = (items: ReturnType<typeof reorderChannels>, id: string) =>
  items?.find((item) => item.id === id)?.parentId;

describe('projecting a channel', () => {
  it('in the middle of a category it goes inside, however it moves', () => {
    // Without "memes": general, chat, plans, voice, room, empty. Gap 2: before plans.
    const { projection: result } = drop('memes', 2, -5);
    expect(result).toMatchObject(projection({ beforeId: 'plans', level: 1, parent: 'chat' }));

    // Without "general": chat, memes, plans… Gap 2: between memes and plans.
    const inMiddle = drop('general', 2, -1).projection;
    expect(inMiddle).toMatchObject(
      projection({ beforeId: 'plans', level: 1, parent: 'chat', ambiguous: false }),
    );
  });

  it('at the end of the last category you choose: to the right inside, to the left outside', () => {
    // Without "memes": general, chat, plans, voice, room, empty → at the end, after "empty".
    // "empty" is a header: right below it, by default, means putting it in.
    expect(drop('memes', 6).projection).toMatchObject(
      projection({ level: 1, parent: 'empty', ambiguous: true }),
    );
    expect(drop('memes', 6, -1).projection).toMatchObject(projection({ level: 0, parent: null }));

    // Below "room", last channel of VOICE: it comes from inside a category, stays inside.
    const inside = drop('memes', 5);
    expect(inside.projection).toMatchObject(
      projection({ beforeId: 'empty', level: 1, parent: 'voice' }),
    );
    expect(parentOf(inside.items, 'memes')).toBe('voice');

    // A bit to the left, and it stays outside, between VOICE and EMPTY.
    const outside = drop('memes', 5, -1);
    expect(outside.projection).toMatchObject(
      projection({ beforeId: 'empty', level: 0, parent: null }),
    );
    expect(parentOf(outside.items, 'memes')).toBeNull();
  });

  it('a loose channel stays outside unless it is taken to the right', () => {
    // Without "general": chat, memes, plans, voice, room, empty. Gap 3: after "plans".
    expect(drop('general', 3).projection).toMatchObject(projection({ level: 0, parent: null }));
    expect(drop('general', 3, 2).projection).toMatchObject(
      projection({ level: 1, parent: 'chat' }),
    );
  });

  it('between two first-level things there is no choice: outside', () => {
    // Without "memes", gap 1: between general and CHAT.
    expect(drop('memes', 1, 3).projection).toMatchObject(
      projection({ level: 0, ambiguous: false }),
    );
  });

  it('it can be put in an empty category', () => {
    const { items } = drop('general', 6);
    expect(parentOf(items, 'general')).toBe('empty');
  });
});

describe('projecting a category', () => {
  it('never lands in the middle of another one: it jumps to the nearest edge', () => {
    // Without EMPTY (it has no children): general, chat, memes, plans, voice, room.
    // Gap 2 (between CHAT's header and memes): closer to above CHAT.
    expect(drop('empty', 2).projection.beforeId).toBe('chat');
    // Gap 3 (between memes and plans): closer to the end of CHAT, before VOICE.
    expect(drop('empty', 3).projection.beforeId).toBe('voice');
    // Gap 4 (between plans and voice) is already a valid gap.
    expect(drop('empty', 4).projection.beforeId).toBe('voice');
  });

  it('it moves with its channels, which stay inside', () => {
    // Without CHAT nor its own: general, voice, room, empty. At the end.
    const { items } = drop('chat', 4);
    const root = items?.filter((i) => i.parentId === null).map((i) => i.id);
    expect(root).toEqual(['general', 'voice', 'empty', 'chat']);
    expect(parentOf(items, 'memes')).toBe('chat');
    expect(parentOf(items, 'plans')).toBe('chat');
  });

  it('it can end up above the loose channels', () => {
    const { items } = drop('voice', 0);
    const root = items?.filter((i) => i.parentId === null).map((i) => i.id);
    expect(root).toEqual(['voice', 'general', 'chat', 'empty']);
  });
});

describe('reordenar', () => {
  it('dropping where it was sends nothing', () => {
    // Without "plans", gap 3 (after memes, before voice), inside: its usual place.
    expect(drop('plans', 3).items).toBeNull();
    expect(drop('chat', 1).items).toBeNull();
  });

  it('numbers each level from zero, loose channels and categories together', () => {
    const { items } = drop('memes', 5, -1);
    expect(items?.filter((i) => i.parentId === null)).toEqual([
      { id: 'general', position: 0, parentId: null },
      { id: 'chat', position: 1, parentId: null },
      { id: 'voice', position: 2, parentId: null },
      { id: 'memes', position: 3, parentId: null },
      { id: 'empty', position: 4, parentId: null },
    ]);
    expect(items?.filter((i) => i.parentId === 'chat')).toEqual([
      { id: 'plans', position: 0, parentId: 'chat' },
    ]);
  });

  it('what is collapsed and not visible is neither lost nor reordered', () => {
    // CHAT collapsed: only general, chat, voice, room, empty are visible. "room" is dropped
    // right below CHAT's header, inside: it ends up after what's hidden.
    const visible = FLAT.filter((n) => n.parent !== 'chat');
    const active = node('room');
    const result = projectDrop(rowsWithout(visible, active), active, 2, 0);
    expect(result).toMatchObject(projection({ beforeId: 'voice', level: 1, parent: 'chat' }));

    const items = reorderChannels(FLAT, active, result);
    expect(items?.filter((i) => i.parentId === 'chat').map((i) => i.id)).toEqual([
      'memes',
      'plans',
      'room',
    ]);
  });
});
