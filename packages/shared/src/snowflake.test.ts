import { describe, expect, it } from 'vitest';

import {
  COMPAT_AMBIGUOUS_FROM,
  COMPAT_ID_OFFSET,
  EPOCH,
  MAX_COMPAT_SOURCE_ID,
  MAX_ID,
  MAX_PROCESS_ID,
  MAX_WORKER_ID,
  configureSnowflake,
  fromAnyId,
  fromCompatId,
  fromTimestamp,
  generate,
  timestampOf,
  toCompatId,
} from './snowflake.js';

describe('snowflake', () => {
  it('generates 10,000 IDs without collisions and strictly monotonic', () => {
    const total = 10_000;
    const ids: bigint[] = [];

    // The result is accumulated instead of firing 10,000 assertions: if it fails, what
    // matters is the count, not which of the ten thousand went wrong.
    let strictlyIncreasing = true;
    let previous = -1n;

    for (let i = 0; i < total; i++) {
      const id = generate();
      if (id <= previous) {
        strictlyIncreasing = false;
      }
      previous = id;
      ids.push(id);
    }

    expect(ids).toHaveLength(total);
    expect(new Set(ids).size).toBe(total);
    expect(strictlyIncreasing).toBe(true);
  });

  it('timestampOf(generate()) lands within 1000 ms of Date.now()', () => {
    const before = Date.now();
    const id = generate();
    const after = Date.now();

    const ts = timestampOf(id);
    expect(ts).toBeGreaterThanOrEqual(before - 1000);
    expect(ts).toBeLessThanOrEqual(after + 1000);
    expect(Math.abs(ts - Date.now())).toBeLessThan(1000);
  });

  it('fromTimestamp returns the smallest ID of that millisecond and is reversible', () => {
    const ms = EPOCH + 1_234_567;
    const id = fromTimestamp(ms);

    expect(timestampOf(id)).toBe(ms);
    // Smallest ID of the millisecond: worker, process and sequence at zero.
    expect(id & ((1n << 22n) - 1n)).toBe(0n);
    expect(fromTimestamp(ms + 1) > id).toBe(true);
  });

  it('rejects instants before EPOCH', () => {
    expect(() => fromTimestamp(EPOCH - 1)).toThrow(RangeError);
  });

  it('encodes worker and process in their bits', () => {
    configureSnowflake({ workerId: MAX_WORKER_ID, processId: MAX_PROCESS_ID });
    const id = generate();

    expect(Number((id >> 17n) & 0b11111n)).toBe(MAX_WORKER_ID);
    expect(Number((id >> 12n) & 0b11111n)).toBe(MAX_PROCESS_ID);

    configureSnowflake({ workerId: 0, processId: 0 });
  });

  it('rejects worker and process out of range', () => {
    expect(() => {
      configureSnowflake({ workerId: MAX_WORKER_ID + 1, processId: 0 });
    }).toThrow(RangeError);
    expect(() => {
      configureSnowflake({ workerId: 0, processId: -1 });
    }).toThrow(RangeError);
  });
});

describe('the compatible id (docs/02, IDs; docs/12, 11.1)', () => {
  const DISCORD_EPOCH = 1420070400000;
  /** The instant a Discord-epoch reader sees in an id. */
  const discordTimestampOf = (id: bigint): number => Number(id >> 22n) + DISCORD_EPOCH;
  /** A small deterministic generator, so a failure can be replayed. */
  function* randomIds(seed: number, count: number, max: bigint): Generator<bigint> {
    let state = BigInt(seed);
    for (let i = 0; i < count; i++) {
      state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
      yield state % (max + 1n);
    }
  }

  it('is ten years of Discord, shifted like a snowflake', () => {
    expect(COMPAT_ID_OFFSET).toBe(1323802873036800000n);
    expect(COMPAT_ID_OFFSET).toBe((1735689600000n - 1420070400000n) << 22n);
    // Only the clock moves: the worker, process and sequence bits stay at zero.
    expect(COMPAT_ID_OFFSET & ((1n << 22n) - 1n)).toBe(0n);
    expect(MAX_ID).toBe(9_223_372_036_854_775_807n);
  });

  it('read with Discord’s epoch, a compatible id gives the real date', () => {
    const ms = Date.UTC(2026, 10, 14, 12, 34, 56, 789);
    const internal = fromTimestamp(ms) | (7n << 17n) | (3n << 12n) | 42n;
    const compat = toCompatId(internal);
    expect(timestampOf(internal)).toBe(ms);
    expect(discordTimestampOf(compat)).toBe(ms);
    // The low 22 bits travel as they are.
    expect(compat & ((1n << 22n) - 1n)).toBe(internal & ((1n << 22n) - 1n));
    // Today an internal id has 18 digits and a compatible one 19 (docs/12, 11.1).
    expect(internal.toString()).toHaveLength(18);
    expect(compat.toString()).toHaveLength(19);
  });

  it('goes there and back for any id a generator can produce, and fromAnyId takes both', () => {
    const ids = [
      0n,
      1n,
      generate(),
      fromTimestamp(Date.UTC(2034, 11, 31, 23, 59, 59, 999)) | ((1n << 22n) - 1n),
      COMPAT_ID_OFFSET - 1n,
      ...randomIds(20261114, 2000, COMPAT_ID_OFFSET - 1n),
    ];
    for (const id of ids) {
      const compat = toCompatId(id);
      expect(compat).toBe(id + COMPAT_ID_OFFSET);
      expect(fromCompatId(compat)).toBe(id);
      expect(fromAnyId(compat)).toBe(id);
      // Below the offset, an id is internal and stays.
      expect(fromAnyId(id)).toBe(id);
    }
  });

  it('round-trips up to the largest id that still fits once shifted (2084)', () => {
    expect(MAX_COMPAT_SOURCE_ID).toBe(MAX_ID - COMPAT_ID_OFFSET);
    for (const id of [MAX_COMPAT_SOURCE_ID, MAX_COMPAT_SOURCE_ID - 1n, COMPAT_ID_OFFSET]) {
      expect(fromCompatId(toCompatId(id))).toBe(id);
    }
    expect(toCompatId(MAX_COMPAT_SOURCE_ID)).toBe(MAX_ID);
    expect(new Date(discordTimestampOf(MAX_ID)).getUTCFullYear()).toBe(2084);
  });

  it('refuses what has no compatible id, and what can’t be ours', () => {
    expect(() => toCompatId(-1n)).toThrow(RangeError);
    expect(() => toCompatId(MAX_COMPAT_SOURCE_ID + 1n)).toThrow(RangeError);
    // Below the offset the result would be negative: not one of ours (the caller answers 404).
    expect(fromCompatId(0n)).toBeNull();
    expect(fromCompatId(COMPAT_ID_OFFSET - 1n)).toBeNull();
    expect(fromCompatId(COMPAT_ID_OFFSET)).toBe(0n);
    expect(fromCompatId(MAX_ID + 1n)).toBeNull();
    expect(fromAnyId(-1n)).toBeNull();
    expect(fromAnyId(MAX_ID + 1n)).toBeNull();
    expect(fromAnyId(MAX_ID)).toBe(MAX_COMPAT_SOURCE_ID);
  });

  it('the boundary: the offset is the first compatible id, one below is the last internal one', () => {
    expect(fromAnyId(COMPAT_ID_OFFSET)).toBe(0n);
    expect(fromAnyId(COMPAT_ID_OFFSET - 1n)).toBe(COMPAT_ID_OFFSET - 1n);
  });

  it('tells both kinds apart until 2035-01-02, and no longer from then (the limit, documented)', () => {
    expect(new Date(COMPAT_AMBIGUOUS_FROM).toISOString()).toBe('2035-01-02T00:00:00.000Z');
    // The last millisecond before: every internal id is still below the offset.
    const lastSafe = fromTimestamp(COMPAT_AMBIGUOUS_FROM - 1) | ((1n << 22n) - 1n);
    expect(lastSafe).toBe(COMPAT_ID_OFFSET - 1n);
    expect(fromAnyId(lastSafe)).toBe(lastSafe);
    // From then on, an internal id is taken for a compatible one: that's the 2035 limit.
    const firstAmbiguous = fromTimestamp(COMPAT_AMBIGUOUS_FROM);
    expect(firstAmbiguous).toBe(COMPAT_ID_OFFSET);
    expect(fromAnyId(firstAmbiguous)).not.toBe(firstAmbiguous);
  });
});
