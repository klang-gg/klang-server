import { GatewayEvent } from '@klang/protocol';
import { describe, expect, it } from 'vitest';

import { dispatchFrame, seqOf, serializePayload } from './frames.js';

describe('frames', () => {
  it('builds a valid DISPATCH from the already serialized payload', () => {
    const payload = serializePayload({ id: '224569921596555264', username: 'david' });
    const frame = dispatchFrame(GatewayEvent.USER_UPDATE, payload, 7);

    expect(JSON.parse(frame)).toEqual({
      op: 0,
      t: 'USER_UPDATE',
      s: 7,
      d: { id: '224569921596555264', username: 'david' },
    });
  });

  it('serializes the payload only once and reuses it in every session', () => {
    const payload = serializePayload({ hello: 'world' });

    const frames = [1, 2, 3].map((seq) => dispatchFrame(GatewayEvent.USER_UPDATE, payload, seq));
    const parsed = frames.map((frame) => JSON.parse(frame) as { s: number; d: { hello: string } });

    expect(parsed.map((frame) => frame.s)).toEqual([1, 2, 3]);
    expect(new Set(parsed.map((frame) => frame.d.hello))).toEqual(new Set(['world']));
  });

  it('accepts a null payload', () => {
    const frame = JSON.parse(dispatchFrame(GatewayEvent.RESUMED, serializePayload(null), 1)) as {
      d: unknown;
    };
    expect(frame.d).toBeNull();
  });

  it('finds the sequence number without parsing the frame', () => {
    expect(seqOf('{"op":0,"t":"USER_UPDATE","s":7,"d":{"id":"1"}}')).toBe(7);
    expect(seqOf('{"op":0,"t":"X","s":1234567,"d":{}}')).toBe(1234567);
  });

  it('is not fooled by an "s" inside the payload', () => {
    // The envelope always comes before the `d`: the first occurrence is the right one.
    expect(seqOf('{"op":0,"t":"X","s":3,"d":{"s":99}}')).toBe(3);
  });

  it('returns null when there is no sequence', () => {
    expect(seqOf('{"op":11}')).toBeNull();
    expect(seqOf('{"op":0,"s":}')).toBeNull();
    expect(seqOf('')).toBeNull();
  });
});
