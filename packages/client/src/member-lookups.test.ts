import { MEMBERS_CHUNK_LIMIT } from '@klang/protocol';
import { describe, expect, it } from 'vitest';

import { LOOKUP_GATHER_MS, LOOKUP_INTERVAL_MS, MemberLookups } from './member-lookups.js';

/**
 * Who came online without being loaded, gathered per server (Klang 0.0.32): one request per
 * server every few seconds at most, up to a hundred ids, and the rest dropped.
 */
describe('MemberLookups', () => {
  it('gathers a burst into one request per server', () => {
    const lookups = new MemberLookups();
    lookups.add('100', '7', 0);
    lookups.add('100', '8', 200);
    lookups.add('101', '9', 300);
    lookups.add('100', '7', 400);

    expect(lookups.take(LOOKUP_GATHER_MS - 1)).toEqual([]);
    expect(lookups.wait(0)).toBe(LOOKUP_GATHER_MS);
    expect(lookups.take(LOOKUP_GATHER_MS)).toEqual([{ guildId: '100', userIds: ['7', '8'] }]);
    expect(lookups.take(300 + LOOKUP_GATHER_MS)).toEqual([{ guildId: '101', userIds: ['9'] }]);
    expect(lookups.wait(10_000)).toBeNull();
  });

  it('at most one request per server every interval', () => {
    const lookups = new MemberLookups();
    lookups.add('100', '7', 0);
    expect(lookups.take(LOOKUP_GATHER_MS)).toHaveLength(1);

    lookups.add('100', '8', LOOKUP_GATHER_MS + 10);
    const next = LOOKUP_GATHER_MS + LOOKUP_INTERVAL_MS;
    expect(lookups.wait(LOOKUP_GATHER_MS + 10)).toBe(next - (LOOKUP_GATHER_MS + 10));
    expect(lookups.take(next - 1)).toEqual([]);
    expect(lookups.take(next)).toEqual([{ guildId: '100', userIds: ['8'] }]);
  });

  it('drops whoever does not fit in a request instead of queueing forever', () => {
    const lookups = new MemberLookups();
    for (let id = 1; id <= MEMBERS_CHUNK_LIMIT + 30; id++) lookups.add('100', String(id), 0);
    const [request] = lookups.take(LOOKUP_GATHER_MS);
    expect(request?.userIds).toHaveLength(MEMBERS_CHUNK_LIMIT);
    expect(lookups.wait(LOOKUP_GATHER_MS)).toBeNull();
  });

  it('a server that is gone, or a connection that closes, forgets what was waiting', () => {
    const lookups = new MemberLookups();
    lookups.add('100', '7', 0);
    lookups.add('101', '8', 0);
    lookups.forget('100');
    expect(lookups.take(LOOKUP_GATHER_MS)).toEqual([{ guildId: '101', userIds: ['8'] }]);

    lookups.add('101', '9', LOOKUP_GATHER_MS);
    lookups.clear();
    expect(lookups.wait(LOOKUP_GATHER_MS)).toBeNull();
    // Nor does it hold the next one back by the interval.
    lookups.add('101', '9', LOOKUP_GATHER_MS + 1);
    expect(lookups.take(2 * LOOKUP_GATHER_MS + 1)).toHaveLength(1);
  });
});
