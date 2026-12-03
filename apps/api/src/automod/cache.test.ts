import { EMPTY_AUTOMOD, compileAutomod, type CompiledAutomod } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { AutomodCache } from './cache.js';

/**
 * The cache of compiled rules, with no database or Valkey: a fake loader that counts how many
 * times it is asked and that can be left half-done.
 */
function withRules(word: string): CompiledAutomod {
  return compileAutomod(
    [
      {
        id: '1',
        name: word,
        type: 'keyword',
        enabled: true,
        config: { keywords: [word], allow: [] },
        actions: [{ type: 'block' }],
        exemptRoleIds: [],
        exemptChannelIds: [],
      },
    ],
    ['https://app.klang.gg'],
  );
}

function loader() {
  const pending: ((automod: CompiledAutomod) => void)[] = [];
  let times = 0;
  return {
    get times() {
      return times;
    },
    load: (_guildId: bigint) => {
      times++;
      return new Promise<CompiledAutomod>((resolve) => pending.push(resolve));
    },
    /** Finishes the oldest load that is still half-done. */
    finish(automod: CompiledAutomod) {
      pending.shift()?.(automod);
    },
  };
}

describe('AutoMod rules cache', () => {
  it('loads the first time (only once even if asked twice), and then answers without waiting', async () => {
    const c = loader();
    const cache = new AutomodCache(c.load);
    const a = cache.get(1n);
    const b = cache.get(1n);
    expect(a).toBeInstanceOf(Promise);
    expect(b).toBe(a);
    c.finish(withRules('feo'));
    await a;
    const warm = cache.get(1n);
    expect(warm).not.toBeInstanceOf(Promise);
    expect((warm as CompiledAutomod).rules).toHaveLength(1);
    expect(c.times).toBe(1);
  });

  it('a server with no rules is stored too: it does not cost a query per message', async () => {
    const c = loader();
    const cache = new AutomodCache(c.load);
    const first = cache.get(2n);
    c.finish(EMPTY_AUTOMOD);
    await first;
    expect(cache.get(2n)).toBe(EMPTY_AUTOMOD);
    expect(c.times).toBe(1);
  });

  it('forgetting a server loads it again; forgetting a person does not touch it', async () => {
    const c = loader();
    const cache = new AutomodCache(c.load);
    const first = cache.get(3n);
    c.finish(withRules('feo'));
    await first;
    cache.forget({ userId: '9' });
    expect(cache.get(3n)).not.toBeInstanceOf(Promise);
    cache.forget({ guildId: '3' });
    expect(cache.get(3n)).toBeInstanceOf(Promise);
    expect(c.times).toBe(2);
  });

  it('a load that started before forgetting is not stored (it would bring the old rules)', async () => {
    const c = loader();
    const cache = new AutomodCache(c.load);
    const old = cache.get(4n);
    cache.forget({ guildId: '4' });
    const fresh = cache.get(4n);
    expect(fresh).not.toBe(old);
    c.finish(withRules('antes'));
    await old;
    // The old one has finished, but it has not been stored: it is still waiting for the new one.
    expect(cache.get(4n)).toBe(fresh);
    c.finish(withRules('despues'));
    const stored = (await fresh).rules[0];
    expect(stored?.name).toBe('despues');
    expect((cache.get(4n) as CompiledAutomod).rules[0]?.name).toBe('despues');
  });

  it('past the refresh time it serves what it has and reloads in the background', async () => {
    let now = 0;
    const c = loader();
    const cache = new AutomodCache(c.load, 1000, 100, () => now);
    const first = cache.get(5n);
    c.finish(withRules('uno'));
    await first;
    now = 2000;
    const served = cache.get(5n);
    expect(served).not.toBeInstanceOf(Promise);
    expect(c.times).toBe(2);
    c.finish(withRules('dos'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((cache.get(5n) as CompiledAutomod).rules[0]?.name).toBe('dos');
  });

  it('at the cap, the least recently used one goes', async () => {
    const c = loader();
    const cache = new AutomodCache(c.load, 60_000, 2);
    for (const id of [1n, 2n]) {
      const p = cache.get(id);
      c.finish(EMPTY_AUTOMOD);
      await p;
    }
    void cache.get(1n); // 1 becomes the most used
    const third = cache.get(3n);
    c.finish(EMPTY_AUTOMOD);
    await third;
    expect(cache.size).toBe(2);
    expect(cache.get(1n)).not.toBeInstanceOf(Promise);
    expect(cache.get(2n)).toBeInstanceOf(Promise);
  });
});
