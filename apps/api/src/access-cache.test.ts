import { Valkey } from 'iovalkey';
import { afterAll, describe, expect, it } from 'vitest';

import {
  INVALIDATION_CHANNEL,
  AccessCache,
  unsubscribeFromInvalidations,
  subscribeToAccessInvalidations,
  registerCache,
} from './access-cache.js';

/**
 * The conversation access cache (docs/04, cache): what's stored, how long it lives and,
 * above all, that it's thrown away whole when it should be. Serving a stale permission is a
 * leak.
 */
const GUILD = 1n;
const OTHER_GUILD = 2n;
const CHANNEL = 10n;
const OTHER_CHANNEL = 11n;
const DM = 20n;
const ANA = 100n;
const LUIS = 101n;
const MARTA = 102n;

function create(now = { t: 0 }, ttl = 60_000, max = 1000) {
  return { cache: new AccessCache<string>(ttl, max, () => now.t), now };
}

function store(
  cache: AccessCache<string>,
  channelId: bigint,
  userId: bigint,
  guildId: bigint,
  otherInDm: bigint | null = null,
) {
  cache.set(
    {
      channelId,
      userId,
      guildId,
      dmOtherUserId: otherInDm,
      value: `${channelId.toString()}:${userId.toString()}`,
    },
    cache.generation,
  );
}

describe('access cache', () => {
  it('stores per channel and person, and expires by itself', () => {
    const { cache, now } = create();
    store(cache, CHANNEL, ANA, GUILD);
    expect(cache.get(CHANNEL, ANA)).toBe(`${CHANNEL.toString()}:${ANA.toString()}`);
    expect(cache.get(CHANNEL, LUIS)).toBeNull();
    expect(cache.get(OTHER_CHANNEL, ANA)).toBeNull();

    now.t = 59_999;
    expect(cache.get(CHANNEL, ANA)).not.toBeNull();
    now.t = 60_000;
    expect(cache.get(CHANNEL, ANA)).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('invalidating a server drops everyone’s in it, and nothing from others', () => {
    const { cache } = create();
    store(cache, CHANNEL, ANA, GUILD);
    store(cache, OTHER_CHANNEL, LUIS, GUILD);
    store(cache, 30n, ANA, OTHER_GUILD);

    cache.forget({ guildId: GUILD.toString() });
    expect(cache.get(CHANNEL, ANA)).toBeNull();
    expect(cache.get(OTHER_CHANNEL, LUIS)).toBeNull();
    expect(cache.get(30n, ANA)).not.toBeNull();
  });

  it('invalidating a person drops theirs and the DMs they are in, whoever is asking', () => {
    const { cache } = create();
    // The DM between Ana and Luis, seen by each one, and a server channel of Marta's.
    store(cache, DM, ANA, 5n, LUIS);
    store(cache, DM, LUIS, 5n, ANA);
    store(cache, CHANNEL, MARTA, GUILD);
    store(cache, CHANNEL, ANA, GUILD);

    // Luis blocks Ana (or changes who can write to him): the notice reaches him.
    cache.forget({ userId: LUIS.toString() });
    expect(cache.get(DM, ANA)).toBeNull();
    expect(cache.get(DM, LUIS)).toBeNull();
    expect(cache.get(CHANNEL, MARTA)).not.toBeNull();
    expect(cache.get(CHANNEL, ANA)).not.toBeNull();
  });

  it('without a scope, everything goes', () => {
    const { cache } = create();
    store(cache, CHANNEL, ANA, GUILD);
    store(cache, DM, LUIS, 5n, ANA);
    cache.forget(null);
    expect(cache.size).toBe(0);
  });

  it('does not store what was resolved if something was invalidated while resolving', () => {
    const { cache } = create();
    const atStart = cache.generation;
    // While Postgres was being queried, someone changed a role elsewhere.
    cache.forget({ guildId: OTHER_GUILD.toString() });
    cache.set(
      { channelId: CHANNEL, userId: ANA, guildId: GUILD, dmOtherUserId: null, value: 'viejo' },
      atStart,
    );
    expect(cache.get(CHANNEL, ANA)).toBeNull();
  });

  it('has a cap: when exceeded the oldest go, and the indexes are not left dangling', () => {
    const { cache } = create({ t: 0 }, 60_000, 3);
    store(cache, 1n, ANA, GUILD);
    store(cache, 2n, ANA, GUILD);
    store(cache, 3n, ANA, GUILD);
    store(cache, 4n, ANA, GUILD);
    expect(cache.size).toBe(3);
    expect(cache.get(1n, ANA)).toBeNull();
    expect(cache.get(4n, ANA)).not.toBeNull();
    cache.forget({ guildId: GUILD.toString() });
    expect(cache.size).toBe(0);
  });

  describe('across processes', () => {
    const publisher = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
    afterAll(async () => {
      await unsubscribeFromInvalidations();
      await publisher.quit();
    });

    it('what another API invalidates arrives through Valkey and drops what is here', async () => {
      const cache = registerCache(new AccessCache<string>());
      subscribeToAccessInvalidations();
      // However long it takes to subscribe.
      await new Promise((r) => setTimeout(r, 300));

      store(cache, CHANNEL, ANA, GUILD);
      store(cache, DM, LUIS, 5n, MARTA);
      await publisher.publish(INVALIDATION_CHANNEL, JSON.stringify({ guildId: GUILD.toString() }));
      await publisher.publish(INVALIDATION_CHANNEL, JSON.stringify({ userId: MARTA.toString() }));
      await expect.poll(() => cache.size, { timeout: 2000 }).toBe(0);

      // An unreadable notice drops everything.
      store(cache, 30n, ANA, OTHER_GUILD);
      await publisher.publish(INVALIDATION_CHANNEL, '{roto');
      await expect.poll(() => cache.size, { timeout: 2000 }).toBe(0);
    });
  });
});
