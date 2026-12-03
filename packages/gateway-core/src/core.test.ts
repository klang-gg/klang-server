/**
 * The pieces of the core that need neither Postgres nor Valkey: the mirror of a frame, the
 * event queue, the invalidation notices and that each process keeps its own instances.
 */
import type { Database } from '@klang/db';
import { describe, expect, it } from 'vitest';

import { createPermissionCache } from './permissions.js';
import { MAX_MIRRORED_FRAME_BYTES, mirrorOf } from './resume-buffer.js';
import { createSerialQueue } from './serial-queue.js';
import { createTimeoutWatcher } from './timeouts.js';
import type { CoreLogger } from './types.js';

describe('mirrorOf', () => {
  const small = '{"op":0,"t":"X","s":7,"d":{}}';

  it('keeps a small frame and leaves only its `s` for a big or non-replayable one', () => {
    expect(mirrorOf(small)).toBe(small);
    expect(mirrorOf(small, false)).toBe('{"gap":true,"s":7}');
    const big = `{"op":0,"t":"X","s":8,"d":"${'a'.repeat(MAX_MIRRORED_FRAME_BYTES)}"}`;
    expect(mirrorOf(big)).toBe('{"gap":true,"s":8}');
  });

  it('takes another limit (the bots’ gateway may use its own)', () => {
    expect(mirrorOf(small, true, 10)).toBe('{"gap":true,"s":7}');
  });
});

describe('createSerialQueue', () => {
  it('runs the tasks in arrival order, and one that fails does not stop the rest', async () => {
    const queue = createSerialQueue();
    const order: string[] = [];
    const errors: unknown[] = [];
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });

    queue.run(async () => {
      await slow;
      order.push('slow');
    }, errors.push.bind(errors));
    queue.run(() => Promise.reject(new Error('boom')), errors.push.bind(errors));
    queue.run(() => {
      order.push('fast');
      return Promise.resolve();
    }, errors.push.bind(errors));

    release();
    await new Promise<void>((resolve) => {
      queue.run(() => {
        resolve();
        return Promise.resolve();
      }, errors.push.bind(errors));
    });
    expect(order).toEqual(['slow', 'fast']);
    expect(errors).toHaveLength(1);
  });
});

describe('createPermissionCache, invalidation notices', () => {
  const warnings: string[] = [];
  const logger: CoreLogger = { warn: (_details, message) => warnings.push(message) };
  // These paths don't query: a database that isn't there is enough.
  const cache = createPermissionCache({ db: {} as Database, logger });

  it('reads the server and, if there is one, the person', () => {
    expect(cache.receiveInvalidation('{"guildId":"10"}')).toEqual({ guildId: '10', userId: null });
    expect(cache.receiveInvalidation('{"guildId":"10","userId":"5"}')).toEqual({
      guildId: '10',
      userId: '5',
    });
  });

  it('an unreadable one empties everything and says so', () => {
    expect(cache.receiveInvalidation('{nope')).toBeNull();
    expect(cache.size()).toBe(0);
    expect(warnings).toEqual(['unreadable invalidation notice: the whole cache is emptied']);
  });
});

describe('one instance per process', () => {
  it("two watchers don't share timers", () => {
    const people = createTimeoutWatcher();
    const bots = createTimeoutWatcher();
    people.watch('1', '9', new Date(Date.now() + 60_000));
    expect(people.count()).toBe(1);
    expect(bots.count()).toBe(0);
    people.watch('1', '9', null);
  });
});
