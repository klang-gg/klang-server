import { CloseCode, Opcode } from '@klang/protocol';
import { describe, expect, it } from 'vitest';

import { authenticated, initialState, nextSeq, receive, resumed } from './connection.js';
import type { Action, ConnectionState } from './connection.js';

const SESSION = 'session-1';
const USER = 224569921596555264n;

function frame(op: number, d?: unknown): string {
  return JSON.stringify(d === undefined ? { op } : { op, d });
}

function closeCodeOf(actions: readonly Action[]): number | undefined {
  return actions.find((action) => action.type === 'close')?.code;
}

const handshake = initialState(SESSION);
const ready: ConnectionState = authenticated(handshake, USER, SESSION);

describe('receive', () => {
  it('closes with 4002 whatever is not JSON or not shaped like a frame', () => {
    expect(closeCodeOf(receive(handshake, 'not json').actions)).toBe(CloseCode.INVALID_PAYLOAD);
    expect(closeCodeOf(receive(handshake, '"text"').actions)).toBe(CloseCode.INVALID_PAYLOAD);
    expect(closeCodeOf(receive(handshake, '{"op":"two"}').actions)).toBe(CloseCode.INVALID_PAYLOAD);
  });

  it('closes with 4001 an opcode the client cannot send', () => {
    // DISPATCH and HELLO belong to the server: if the client sends them, something is wrong.
    expect(closeCodeOf(receive(handshake, frame(Opcode.DISPATCH)).actions)).toBe(
      CloseCode.INVALID_OPCODE,
    );
    expect(closeCodeOf(receive(handshake, frame(Opcode.HELLO)).actions)).toBe(
      CloseCode.INVALID_OPCODE,
    );
    expect(closeCodeOf(receive(handshake, frame(99)).actions)).toBe(CloseCode.INVALID_OPCODE);
  });

  it('answers the heartbeat during the handshake too', () => {
    expect(receive(handshake, frame(Opcode.HEARTBEAT)).actions).toEqual([{ type: 'heartbeat' }]);
    expect(receive(ready, frame(Opcode.HEARTBEAT)).actions).toEqual([{ type: 'heartbeat' }]);
  });

  it('accepts an IDENTIFY with a token and rejects one without it', () => {
    const good = receive(handshake, frame(Opcode.IDENTIFY, { token: 'tk_1' }));
    expect(good.actions).toEqual([{ type: 'identify', token: 'tk_1' }]);

    expect(closeCodeOf(receive(handshake, frame(Opcode.IDENTIFY, {})).actions)).toBe(
      CloseCode.INVALID_PAYLOAD,
    );
    expect(closeCodeOf(receive(handshake, frame(Opcode.IDENTIFY, { token: '' })).actions)).toBe(
      CloseCode.INVALID_PAYLOAD,
    );
  });

  it('closes with 4005 on an attempt to identify twice', () => {
    expect(closeCodeOf(receive(ready, frame(Opcode.IDENTIFY, { token: 'tk' })).actions)).toBe(
      CloseCode.ALREADY_AUTHENTICATED,
    );
    expect(
      closeCodeOf(
        receive(ready, frame(Opcode.RESUME, { token: 'tk', sessionId: SESSION, seq: 1 })).actions,
      ),
    ).toBe(CloseCode.ALREADY_AUTHENTICATED);
  });

  it('accepts a complete RESUME', () => {
    const transition = receive(
      handshake,
      frame(Opcode.RESUME, { token: 'tk', sessionId: 'other', seq: 7 }),
    );
    expect(transition.actions).toEqual([
      { type: 'resume', token: 'tk', sessionId: 'other', seq: 7 },
    ]);
  });

  it('requires a session for everything that is not handshake or heartbeat', () => {
    for (const op of [Opcode.PRESENCE_UPDATE, Opcode.TYPING_START, Opcode.REQUEST_MEMBERS]) {
      expect(closeCodeOf(receive(handshake, frame(op, {})).actions), String(op)).toBe(
        CloseCode.NOT_AUTHENTICATED,
      );
    }
  });

  it('validates the presence the client sends', () => {
    expect(receive(ready, frame(Opcode.PRESENCE_UPDATE, { status: 'idle' })).actions).toEqual([
      { type: 'presence', presence: { status: 'idle' } },
    ]);

    expect(
      closeCodeOf(receive(ready, frame(Opcode.PRESENCE_UPDATE, { status: 'dancing' })).actions),
    ).toBe(CloseCode.INVALID_PAYLOAD);
  });

  it('op 3 carries the game alone, the status alone or both', () => {
    const game = { name: '  Dead by Daylight ', gameId: '357607133254254632', startedAt: 1 };
    expect(receive(ready, frame(Opcode.PRESENCE_UPDATE, { activity: game })).actions).toEqual([
      // The name arrives trimmed: what gets fanned out is what was validated.
      { type: 'presence', presence: { activity: { ...game, name: 'Dead by Daylight' } } },
    ]);
    expect(receive(ready, frame(Opcode.PRESENCE_UPDATE, { activity: null })).actions).toEqual([
      { type: 'presence', presence: { activity: null } },
    ]);
    expect(
      receive(ready, frame(Opcode.PRESENCE_UPDATE, { status: 'dnd', activity: null })).actions,
    ).toEqual([{ type: 'presence', presence: { status: 'dnd', activity: null } }]);
  });

  it('a malformed game, or an empty op 3, closes with 4002', () => {
    const bad = [
      {},
      { activity: { name: '', gameId: null, startedAt: 1 } },
      { activity: { name: 'x'.repeat(129), gameId: null, startedAt: 1 } },
      { activity: { name: 'with\u0000null', gameId: null, startedAt: 1 } },
      { activity: { name: 'Game', gameId: 'one', startedAt: 1 } },
      { activity: { name: 'Game', gameId: null, startedAt: -5 } },
      { activity: { name: 'Game', gameId: null } },
    ];
    for (const payload of bad) {
      expect(
        closeCodeOf(receive(ready, frame(Opcode.PRESENCE_UPDATE, payload)).actions),
        JSON.stringify(payload),
      ).toBe(CloseCode.INVALID_PAYLOAD);
    }
  });

  it('silently ignores accepted opcodes that nobody handles yet', () => {
    expect(receive(ready, frame(Opcode.TYPING_START, {})).actions).toEqual([]);
  });

  it('validates the members request', () => {
    expect(
      receive(ready, frame(Opcode.REQUEST_MEMBERS, { guildId: '1', query: 'an', limit: 20 }))
        .actions,
    ).toEqual([{ type: 'requestMembers', request: { guildId: '1', query: 'an', limit: 20 } }]);

    // Who is online and some people by id (0.0.32) go alone.
    expect(
      receive(ready, frame(Opcode.REQUEST_MEMBERS, { guildId: '1', online: true })).actions,
    ).toEqual([{ type: 'requestMembers', request: { guildId: '1', online: true } }]);
    expect(
      receive(ready, frame(Opcode.REQUEST_MEMBERS, { guildId: '1', userIds: ['2'] })).actions,
    ).toEqual([{ type: 'requestMembers', request: { guildId: '1', userIds: ['2'] } }]);

    for (const payload of [
      {},
      { guildId: 'one' },
      { guildId: '1', limit: 5000 },
      { guildId: '1', online: true, userIds: ['2'] },
      { guildId: '1', online: true, after: '2' },
      { guildId: '1', userIds: ['2'], query: 'an' },
      { guildId: '1', userIds: [] },
    ]) {
      expect(
        closeCodeOf(receive(ready, frame(Opcode.REQUEST_MEMBERS, payload)).actions),
        JSON.stringify(payload),
      ).toBe(CloseCode.INVALID_PAYLOAD);
    }
  });

  it('validates the voice state: join, leave, and nothing half-done', () => {
    const join = { guildId: '1', channelId: '2', selfMute: false, selfDeaf: false };
    expect(receive(ready, frame(Opcode.VOICE_STATE_UPDATE, join)).actions).toEqual([
      { type: 'voiceState', voice: join },
    ]);

    const leave = { ...join, channelId: null };
    expect(receive(ready, frame(Opcode.VOICE_STATE_UPDATE, leave)).actions).toEqual([
      { type: 'voiceState', voice: leave },
    ]);

    for (const payload of [{}, { ...join, selfMute: 'yes' }, { ...join, channelId: 'one' }]) {
      expect(
        closeCodeOf(receive(ready, frame(Opcode.VOICE_STATE_UPDATE, payload)).actions),
        JSON.stringify(payload),
      ).toBe(CloseCode.INVALID_PAYLOAD);
    }

    expect(closeCodeOf(receive(handshake, frame(Opcode.VOICE_STATE_UPDATE, join)).actions)).toBe(
      CloseCode.NOT_AUTHENTICATED,
    );
  });
});

describe('sequence', () => {
  it('starts at zero and moves forward one by one', () => {
    let state = authenticated(handshake, USER, SESSION);
    const emitted: number[] = [];

    for (let i = 0; i < 5; i++) {
      const next = nextSeq(state);
      state = next.state;
      emitted.push(next.seq);
    }

    expect(emitted).toEqual([1, 2, 3, 4, 5]);
  });

  it('is kept on resume, which is what prevents duplicates', () => {
    const state = resumed(USER, SESSION, 42);
    expect(nextSeq(state).seq).toBe(43);
  });

  it('an event cannot be numbered without a session', () => {
    expect(() => nextSeq(handshake)).toThrow();
  });
});
