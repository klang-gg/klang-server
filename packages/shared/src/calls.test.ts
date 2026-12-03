import { describe, expect, it } from 'vitest';

import {
  RING_MS,
  stopRinging,
  ring,
  callSummary,
  ringingUserIds,
  type CallSummary,
} from './calls.js';

describe('who it rings', () => {
  const now = Date.parse('2026-10-07T10:00:00.000Z');

  it('rings for 45 seconds and then stops counting', () => {
    const call = ring({ ringing: [] }, ['luis', 'carla'], now);
    expect(ringingUserIds(call, now)).toEqual(['luis', 'carla']);
    expect(ringingUserIds(call, now + RING_MS - 1)).toEqual(['luis', 'carla']);
    expect(ringingUserIds(call, now + RING_MS)).toEqual([]);
  });

  it('joining or declining removes that person and nobody else', () => {
    const call = stopRinging(ring({ ringing: [] }, ['luis', 'carla'], now), 'luis');
    expect(ringingUserIds(call, now)).toEqual(['carla']);
  });

  it('ringing again renews the deadline without duplicating anyone', () => {
    const first = ring({ ringing: [] }, ['luis'], now);
    const again = ring(first, ['luis'], now + 30_000);
    expect(again.ringing).toHaveLength(1);
    expect(ringingUserIds(again, now + RING_MS + 10_000)).toEqual(['luis']);
  });
});

describe('callSummary', () => {
  const startedAt = '2026-10-07T10:00:00.000Z';

  it('not ended, it is ongoing', () => {
    expect(callSummary({ endedAt: null, participantIds: ['ana'] }, 'ana', startedAt)).toEqual({
      kind: 'ongoing',
    } satisfies CallSummary);
  });

  it('if nobody other than the caller joined, it is missed', () => {
    expect(
      callSummary(
        { endedAt: '2026-10-07T10:00:45.000Z', participantIds: ['ana'] },
        'ana',
        startedAt,
      ),
    ).toEqual({ kind: 'missed' } satisfies CallSummary);
  });

  it('if someone else joined, ended and with how long it lasted', () => {
    expect(
      callSummary(
        { endedAt: '2026-10-07T10:12:30.000Z', participantIds: ['ana', 'luis'] },
        'ana',
        startedAt,
      ),
    ).toEqual({ kind: 'ended', durationMs: 750_000 } satisfies CallSummary);
  });
});
