import { MIN_WEB_VERSION } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { HEARTBEAT_INTERVAL, hello, helloPayloadSchema } from './envelope.js';
import { Opcode } from './opcodes.js';

describe('HELLO', () => {
  it('carries the oldest web the gateway serves', () => {
    const frame = hello('session-1');
    expect(frame.op).toBe(Opcode.HELLO);
    expect(helloPayloadSchema.parse(frame.d)).toEqual({
      heartbeatInterval: HEARTBEAT_INTERVAL,
      sessionId: 'session-1',
      minWebVersion: MIN_WEB_VERSION,
    });
  });

  it('a gateway before 0.0.21 sends it without the minimum, and that is still valid', () => {
    expect(
      helloPayloadSchema.safeParse({ heartbeatInterval: HEARTBEAT_INTERVAL, sessionId: 's' })
        .success,
    ).toBe(true);
  });
});
