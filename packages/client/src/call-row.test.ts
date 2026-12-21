import type { Message } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { callDuration, callRow } from './call-row.js';

const ANA = '2';
const LUIS = '3';
const STARTED = '2026-10-10T12:00:00.000Z';

function message(call: Message['call'] | undefined, author: string | null = ANA): Message {
  return {
    createdAt: STARTED,
    author: author === null ? null : { id: author },
    call,
  } as unknown as Message;
}

const ended = (minutes: number, participantIds: string[]): Message['call'] => ({
  endedAt: new Date(Date.parse(STARTED) + minutes * 60_000).toISOString(),
  participantIds,
});

describe('a call’s row', () => {
  it('going on: "Join" unless you’re in it', () => {
    const ongoing = message({ endedAt: null, participantIds: [ANA] });
    expect(callRow(ongoing, { isMine: false, amInside: false })).toEqual({
      sentence: { kind: 'ongoing' },
      missed: false,
      canJoin: true,
    });
    expect(callRow(ongoing, { isMine: false, amInside: true }).canJoin).toBe(false);
  });

  it('a message without its call yet is told as going on, as the web does', () => {
    expect(callRow(message(undefined), { isMine: true, amInside: true }).sentence).toEqual({
      kind: 'ongoing',
    });
  });

  it('nobody but whoever called joined: missed for the others, "nobody answered" for them', () => {
    const missed = message(ended(1, [ANA]));
    expect(callRow(missed, { isMine: false, amInside: false })).toEqual({
      sentence: { kind: 'missed' },
      missed: true,
      canJoin: false,
    });
    expect(callRow(missed, { isMine: true, amInside: false }).sentence).toEqual({
      kind: 'noAnswer',
    });
  });

  it('someone answered: ended, with how long it lasted', () => {
    expect(callRow(message(ended(12, [ANA, LUIS])), { isMine: false, amInside: false })).toEqual({
      sentence: { kind: 'ended', durationMs: 12 * 60_000 },
      missed: false,
      canJoin: false,
    });
  });
});

describe('how long a call lasted', () => {
  it('under half a minute: a few seconds', () => {
    expect(callDuration(0)).toBeNull();
    expect(callDuration(29_000)).toBeNull();
  });

  it('minutes, rounded', () => {
    expect(callDuration(30_000)).toEqual({ hours: 0, minutes: 1 });
    expect(callDuration(12 * 60_000 + 20_000)).toEqual({ hours: 0, minutes: 12 });
    expect(callDuration(59 * 60_000 + 20_000)).toEqual({ hours: 0, minutes: 59 });
  });

  it('hours and the minutes left', () => {
    expect(callDuration(59 * 60_000 + 40_000)).toEqual({ hours: 1, minutes: 0 });
    expect(callDuration(65 * 60_000)).toEqual({ hours: 1, minutes: 5 });
    expect(callDuration(120 * 60_000)).toEqual({ hours: 2, minutes: 0 });
  });
});
