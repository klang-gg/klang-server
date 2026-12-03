import { describe, expect, it } from 'vitest';

import {
  CLOSE_REASONS,
  CloseCode,
  Opcode,
  canResumeAfter,
  isClientOpcode,
  shouldReconnect,
} from './opcodes.js';

describe('opcodes', () => {
  it('only accepts the opcodes that belong to the client', () => {
    for (const op of [
      Opcode.HEARTBEAT,
      Opcode.IDENTIFY,
      Opcode.PRESENCE_UPDATE,
      Opcode.VOICE_STATE_UPDATE,
      Opcode.RESUME,
      Opcode.TYPING_START,
      Opcode.REQUEST_MEMBERS,
    ]) {
      expect(isClientOpcode(op), String(op)).toBe(true);
    }
  });

  it('rejects the server ones and the ones that do not exist', () => {
    for (const op of [
      Opcode.DISPATCH,
      Opcode.RECONNECT,
      Opcode.INVALID_SESSION,
      Opcode.HELLO,
      Opcode.HEARTBEAT_ACK,
      5,
      8,
      99,
      -1,
    ]) {
      expect(isClientOpcode(op), String(op)).toBe(false);
    }
  });
});

describe('close codes', () => {
  it('all have a readable reason', () => {
    for (const code of Object.values(CloseCode)) {
      expect(CLOSE_REASONS[code], String(code)).toBeTruthy();
    }
  });

  it('does not reconnect when the problem is the identity', () => {
    expect(shouldReconnect(CloseCode.NOT_AUTHENTICATED)).toBe(false);
    expect(shouldReconnect(CloseCode.INVALID_TOKEN)).toBe(false);
    expect(shouldReconnect(CloseCode.ACCOUNT_SANCTIONED)).toBe(false);
    expect(shouldReconnect(CloseCode.ACCOUNT_DELETED)).toBe(false);
    expect(shouldReconnect(CloseCode.SESSION_REVOKED)).toBe(false);
    // Reconnecting would close the next oldest session, and so on in a loop.
    expect(shouldReconnect(CloseCode.TOO_MANY_SESSIONS)).toBe(false);
  });

  it('reconnects on everything else, rate limit included', () => {
    for (const code of [
      CloseCode.UNKNOWN_ERROR,
      CloseCode.INVALID_OPCODE,
      CloseCode.INVALID_PAYLOAD,
      CloseCode.ALREADY_AUTHENTICATED,
      CloseCode.INVALID_SEQUENCE,
      CloseCode.RATE_LIMITED,
      CloseCode.SESSION_EXPIRED,
      CloseCode.IDENTIFY_TIMEOUT,
    ]) {
      expect(shouldReconnect(code), String(code)).toBe(true);
    }
  });

  it('only resumes when the session is still valid', () => {
    // A network drop or a server close: there is nothing wrong with the session.
    expect(canResumeAfter(CloseCode.UNKNOWN_ERROR)).toBe(true);
    expect(canResumeAfter(CloseCode.RATE_LIMITED)).toBe(true);

    // Here the session is no longer valid and retrying the resume would waste another round trip.
    for (const code of [
      CloseCode.INVALID_OPCODE,
      CloseCode.INVALID_PAYLOAD,
      CloseCode.ALREADY_AUTHENTICATED,
      CloseCode.INVALID_SEQUENCE,
      CloseCode.SESSION_EXPIRED,
      CloseCode.IDENTIFY_TIMEOUT,
    ]) {
      expect(canResumeAfter(code), String(code)).toBe(false);
    }
  });
});
