import { describe, expect, it } from 'vitest';

import { toApiChannelPinsUpdateEvent } from './events.js';
import { compatId } from './ids.js';
import { listPinsQuerySchema, pinsPage, toApiPinsPage } from './pins.js';
import { CHANNEL_ID, GUILD_ID } from './testing/fixtures.js';

/** Klang's pins, newest pin first, as `listPinnedMessages` gives them. */
const pins = [
  { id: '3', pinnedAt: '2026-11-26T12:00:00.000Z' },
  { id: '2', pinnedAt: '2026-11-26T11:00:00.000Z' },
  { id: '1', pinnedAt: '2026-11-26T10:00:00.000Z' },
];

describe('the pins page', () => {
  it('50 by default and at most; before is an instant, and anything else a 400', () => {
    expect(listPinsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listPinsQuerySchema.parse({ limit: '2' }).limit).toBe(2);
    expect(listPinsQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
    expect(listPinsQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(listPinsQuerySchema.safeParse({ before: '12345' }).success).toBe(false);
    expect(listPinsQuerySchema.safeParse({ before: '2026-11-26T10:00:00+00:00' }).success).toBe(
      true,
    );
  });

  it('cuts at limit, says whether there are more, and goes on strictly before an instant', () => {
    const first = pinsPage(pins, { limit: 2 });
    expect(first.items.map((pin) => pin.id)).toEqual(['3', '2']);
    expect(first.hasMore).toBe(true);
    const next = pinsPage(pins, { limit: 2, before: first.items[1]?.pinnedAt });
    expect(next.items.map((pin) => pin.id)).toEqual(['1']);
    expect(next.hasMore).toBe(false);
    expect(pinsPage(pins, { limit: 50 })).toEqual({ items: pins, hasMore: false });
  });

  it('skips what isn’t pinned, and the body is Discord’s', () => {
    expect(pinsPage([...pins, { id: '0', pinnedAt: null }], { limit: 50 }).items).toHaveLength(3);
    expect(toApiPinsPage([], false)).toEqual({ items: [], has_more: false });
  });
});

describe('CHANNEL_PINS_UPDATE', () => {
  it('the time of the pin, or null; the guild only in a server', () => {
    const at = '2026-11-26T12:00:00.000Z';
    expect(toApiChannelPinsUpdateEvent({ guildId: GUILD_ID, channelId: CHANNEL_ID }, at)).toEqual({
      guild_id: compatId(GUILD_ID),
      channel_id: compatId(CHANNEL_ID),
      last_pin_timestamp: at,
    });
    expect(
      toApiChannelPinsUpdateEvent(
        { guildId: GUILD_ID, channelId: CHANNEL_ID, private: true },
        null,
      ),
    ).toEqual({ channel_id: compatId(CHANNEL_ID), last_pin_timestamp: null });
  });
});
