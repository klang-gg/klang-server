import { describe, expect, it } from 'vitest';

import { consumeLocal, fullLocalBucket, clientIp, type Bucket } from './rate-limit.js';

describe('clientIp', () => {
  it('without trusted proxies, the socket wins even if a header comes', () => {
    expect(clientIp('1.1.1.1', '10.0.0.1', 0)).toBe('10.0.0.1');
  });

  it('without a header, the socket wins', () => {
    expect(clientIp(undefined, '10.0.0.1', 1)).toBe('10.0.0.1');
    expect(clientIp('  ', '10.0.0.1', 1)).toBe('10.0.0.1');
  });

  it('with one proxy, the last entry: the first one can be made up by the client', () => {
    // The client sends "X-Forwarded-For: 6.6.6.6" and Cloudflare appends its real one.
    expect(clientIp('6.6.6.6, 203.0.113.7', '172.64.0.1', 1)).toBe('203.0.113.7');
  });

  it('with two proxies, the second to last', () => {
    expect(clientIp('6.6.6.6, 203.0.113.7, 172.64.0.1', '10.0.0.2', 2)).toBe('203.0.113.7');
  });

  it('with fewer entries than proxies, the oldest there is', () => {
    expect(clientIp('203.0.113.7', '10.0.0.2', 2)).toBe('203.0.113.7');
  });
});

describe('consumeLocal', () => {
  const bucket: Bucket = { name: 'prueba', capacity: 3, windowSeconds: 3 };

  it('allows the capacity in one burst and then cuts off', () => {
    const state = fullLocalBucket(bucket, 0);
    expect([1, 2, 3, 4].map(() => consumeLocal(state, bucket, 0))).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it('refills over time, without going over the capacity', () => {
    const state = fullLocalBucket(bucket, 0);
    for (let i = 0; i < 3; i++) consumeLocal(state, bucket, 0);
    expect(consumeLocal(state, bucket, 999)).toBe(false);
    expect(consumeLocal(state, bucket, 1000)).toBe(true);

    // An hour without asking for anything gives no more than the capacity.
    expect(
      [1, 2, 3, 4].map(() => consumeLocal(state, bucket, 3_600_000)).filter(Boolean),
    ).toHaveLength(3);
  });
});
