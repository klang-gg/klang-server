import { describe, expect, it } from 'vitest';

import { TOKEN_KEY, createIgdbClient, apicalypseString, type Store } from './client.js';

/**
 * The IGDB client with mocked fetch, Valkey and clock: the token cache (in Valkey and
 * shared, renewed before it expires and after a 401), the pace of 4 per second and the
 * retries of a 429.
 */

/** A toy Valkey, with expirations that follow the test's clock. */
function testStore(clock: { now: number }): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const expires = new Map<string, number>();
  const alive = (key: string): boolean => {
    const until = expires.get(key);
    if (until !== undefined && until <= clock.now) {
      data.delete(key);
      expires.delete(key);
    }
    return data.has(key);
  };
  return {
    data,
    read: (key) => Promise.resolve(alive(key) ? (data.get(key) ?? null) : null),
    write: (key, value, ms) => {
      data.set(key, value);
      expires.set(key, clock.now + ms);
      return Promise.resolve();
    },
    acquire: (key, ms) => {
      if (alive(key)) return Promise.resolve(false);
      data.set(key, '1');
      expires.set(key, clock.now + ms);
      return Promise.resolve(true);
    },
    release: (key) => {
      data.delete(key);
      return Promise.resolve();
    },
    increment: (key, ms) => {
      const n = (alive(key) ? Number(data.get(key)) : 0) + 1;
      if (n === 1) expires.set(key, clock.now + ms);
      data.set(key, String(n));
      return Promise.resolve(n);
    },
  };
}

/** A fake fetch built from a function that answers right away. */
function fakeFetch(answer: (url: string, options?: RequestInit) => Response): typeof fetch {
  return (input: string | URL | Request, options?: RequestInit) =>
    Promise.resolve(answer(input instanceof Request ? input.url : input.toString(), options));
}

interface Call {
  readonly url: string;
  readonly body: string;
  readonly headers: Record<string, string>;
}

/** A fake Twitch and IGDB. `igdb` decides what each query gets back. */
function setup(
  igdb: (call: Call, n: number) => Response = () => Response.json([{ id: 1 }]),
  { lifetime = 60 * 24 * 60 * 60 } = {},
) {
  const clock = { now: Date.UTC(2026, 9, 10, 12) };
  const store = testStore(clock);
  const calls: Call[] = [];
  let tokens = 0;
  let queries = 0;
  const fetchMock = fakeFetch((url, options) => {
    const call: Call = {
      url,
      body: typeof options?.body === 'string' ? options.body : '',
      headers: (options?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    if (url.startsWith('https://id.twitch.tv/')) {
      tokens += 1;
      return Response.json({
        access_token: `t${String(tokens)}`,
        expires_in: lifetime,
        token_type: 'bearer',
      });
    }
    queries += 1;
    return igdb(call, queries);
  });
  const sleeps: number[] = [];
  const client = createIgdbClient({
    clientId: 'id-de-prueba',
    clientSecret: 'secreto-de-prueba',
    store,
    fetch: fetchMock,
    now: () => clock.now,
    sleep: (ms) => {
      sleeps.push(ms);
      clock.now += ms;
      return Promise.resolve();
    },
  });
  return { client, store, clock, calls, sleeps, tokens: () => tokens };
}

describe('the token', () => {
  it('is requested once, with the secret in the body, and kept in Valkey until before it expires', async () => {
    const { client, store, calls, tokens } = setup();
    await client.query('games', 'fields name;');
    await client.query('games', 'fields name;');
    expect(tokens()).toBe(1);

    const request = calls.find((l) => l.url.startsWith('https://id.twitch.tv/'));
    expect(request?.url).toBe('https://id.twitch.tv/oauth2/token');
    expect(request?.body).toContain('grant_type=client_credentials');
    expect(request?.body).toContain('client_secret=secreto-de-prueba');

    const query = calls.find((l) => l.url === 'https://api.igdb.com/v4/games');
    expect(query?.headers['client-id']).toBe('id-de-prueba');
    expect(query?.headers['authorization']).toBe('Bearer t1');
    expect(query?.body).toBe('fields name;');

    const saved = JSON.parse(store.data.get(TOKEN_KEY) ?? '{}') as { token: string };
    expect(saved.token).toBe('t1');
  });

  it('another instance (another client, the same Valkey) uses the saved one', async () => {
    const first = setup();
    await first.client.query('games', 'fields name;');
    const second = createIgdbClient({
      clientId: 'id-de-prueba',
      clientSecret: 'secreto-de-prueba',
      store: first.store,
      fetch: fakeFetch(() => Response.json([])),
      now: () => first.clock.now,
    });
    await second.query('games', 'fields name;');
    expect(first.tokens()).toBe(1);
  });

  it('is renewed only one day before it expires', async () => {
    const { client, clock, tokens } = setup();
    await client.query('games', 'fields name;');
    clock.now += 58 * 24 * 60 * 60 * 1000;
    await client.query('games', 'fields name;');
    expect(tokens()).toBe(1);
    clock.now += 1.5 * 24 * 60 * 60 * 1000;
    await client.query('games', 'fields name;');
    expect(tokens()).toBe(2);
  });

  it('on a 401, another one is requested and the query is repeated, once', async () => {
    const { client, tokens, calls } = setup((call) =>
      call.headers['authorization'] === 'Bearer t1'
        ? new Response('', { status: 401 })
        : Response.json([{ id: 9 }]),
    );
    expect(await client.query('games', 'fields name;')).toEqual([{ id: 9 }]);
    expect(tokens()).toBe(2);
    expect(calls.filter((l) => l.url.includes('api.igdb.com'))).toHaveLength(2);
  });

  it('if Twitch says no, it fails with its status', async () => {
    const clock = { now: 0 };
    const client = createIgdbClient({
      clientId: 'x',
      clientSecret: 'y',
      store: testStore(clock),
      fetch: fakeFetch(() => new Response('', { status: 403 })),
      now: () => clock.now,
    });
    await expect(client.query('games', 'fields name;')).rejects.toMatchObject({
      name: 'IgdbError',
      status: 403,
    });
  });
});

describe('the pace', () => {
  it('at most 4 per second: the fifth waits for the next second', async () => {
    const { client, sleeps } = setup();
    for (let i = 0; i < 5; i += 1) await client.query('games', 'fields name;');
    expect(sleeps).toHaveLength(1);
    expect(client.requestCount()).toBe(5);
  });

  it('a 429 is retried after waiting', async () => {
    const { client, sleeps } = setup((_call, n) =>
      n === 1 ? new Response('', { status: 429 }) : Response.json([{ id: 3 }]),
    );
    expect(await client.query('games', 'fields name;')).toEqual([{ id: 3 }]);
    expect(sleeps.some((ms) => ms >= 1000)).toBe(true);
  });

  it('a 400 is not retried: it fails with its status', async () => {
    const { client } = setup(() => new Response('[]', { status: 400 }));
    await expect(client.query('games', 'fields x;')).rejects.toMatchObject({ status: 400 });
    expect(client.requestCount()).toBe(1);
  });
});

describe('Apicalypse', () => {
  it('escapes quotes and backslashes in names', () => {
    expect(apicalypseString('Assassin\'s "Creed" \\ II')).toBe('"Assassin\'s \\"Creed\\" \\\\ II"');
  });
});
