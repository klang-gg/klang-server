/**
 * The IGDB client (docs/02, game covers). Only the API uses it: neither the
 * gateway nor any client talks to IGDB, and the keys don't leave here.
 *
 * - **Token.** IGDB is accessed with a Twitch application through *client credentials*
 *   (`POST https://id.twitch.tv/oauth2/token`). It lasts about 60 days and Twitch only
 *   allows 25 live per application, so it's stored in Valkey (all APIs share it) until
 *   shortly before it expires, and only one instance at a time asks for it (lock). If IGDB
 *   answers 401, another one is asked for once.
 * - **Rate.** IGDB accepts 4 requests per second and 8 open at once; otherwise, 429. The
 *   per-second cap is counted in Valkey (it holds for all instances) and the open ones, in
 *   each process (4, half of what it allows). A 429 is retried.
 * - **Queries.** `POST https://api.igdb.com/v4/{endpoint}` with the body in Apicalypse
 *   (`fields …; where …; limit …;`), at most 500 results per request.
 *
 * Everything external (fetch, Valkey, the clock) is injected: the tests fake it.
 *
 * The error texts reach the team panel (the games task's `error`), so they stay in Spanish.
 */
import { z } from 'zod';

/** The little of Valkey that's needed, so it can be faked in the tests. */
export interface Store {
  read(key: string): Promise<string | null>;
  write(key: string, value: string, ms: number): Promise<void>;
  /** `SET NX PX`: true if it took it. */
  acquire(key: string, ms: number): Promise<boolean>;
  release(key: string): Promise<void>;
  /** `INCR`, with expiry the first time. Returns the value after adding. */
  increment(key: string, ms: number): Promise<number>;
}

export interface IgdbOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly store: Store;
  readonly apiUrl?: string;
  readonly tokenUrl?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Requests per second across all instances (IGDB: 4). */
  readonly perSecond?: number;
  /** Open at once in this process (IGDB: 8 across all). */
  readonly concurrency?: number;
}

export interface IgdbClient {
  /** An Apicalypse query to an endpoint (`games`, `external_games`…). */
  query<T = unknown>(endpoint: string, body: string): Promise<T[]>;
  /** How many requests to IGDB this client has made (to measure the sweep). */
  readonly requestCount: () => number;
}

export class IgdbError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    // A test asserts this name (igdb/client.test.ts).
    this.name = 'IgdbError';
  }
}

export const IGDB_API_URL = 'https://api.igdb.com/v4';
export const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';

export const TOKEN_KEY = 'igdb:token';
const TOKEN_LOCK = 'igdb:token:lock';
const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 20_000;
const RETRIES = 4;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});

/** Stored as JSON in Valkey (`igdb:token`): its field names are stored (see the notes). */
const storedTokenSchema = z.object({ token: z.string().min(1), expiresAt: z.number() });
type StoredToken = z.infer<typeof storedTokenSchema>;

/** A string for Apicalypse, quoted and with whatever needs escaping escaped. */
export function apicalypseString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** A minimal semaphore: at most `n` at once, the rest queued. */
function semaphore(n: number): <T>(task: () => Promise<T>) => Promise<T> {
  let busy = 0;
  const queue: (() => void)[] = [];
  return async (task) => {
    if (busy >= n) await new Promise<void>((resolve) => queue.push(resolve));
    busy += 1;
    try {
      return await task();
    } finally {
      busy -= 1;
      queue.shift()?.();
    }
  };
}

export function createIgdbClient(options: IgdbOptions): IgdbClient {
  const {
    clientId,
    clientSecret,
    store,
    apiUrl = IGDB_API_URL,
    tokenUrl = TWITCH_TOKEN_URL,
    fetch: request = fetch,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    perSecond = 4,
    concurrency = 4,
  } = options;

  let inMemory: StoredToken | null = null;
  let requesting: Promise<string> | null = null;
  let requests = 0;
  const slot = semaphore(concurrency);

  const isValid = (stored: StoredToken | null, rejected: string | null): stored is StoredToken =>
    stored !== null && stored.expiresAt > now() && stored.token !== rejected;

  async function readStored(): Promise<StoredToken | null> {
    const value = await store.read(TOKEN_KEY);
    if (value === null) return null;
    try {
      const stored = storedTokenSchema.safeParse(JSON.parse(value));
      return stored.success ? stored.data : null;
    } catch {
      return null;
    }
  }

  /** Asks Twitch for a new one. The secret goes in the body, not in the URL (which ends up in logs). */
  async function requestToken(): Promise<string> {
    const response = await request(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'client_credentials',
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new IgdbError(
        `Twitch answered ${String(response.status)} when asked for the token.`,
        response.status,
      );
    }
    const data = tokenResponseSchema.parse(await response.json());
    const lifetime = data.expires_in * 1000;
    // It stops being used before it expires: a day before, or 10 % if it lasts less than ten.
    const margin = Math.min(lifetime * 0.1, DAY_MS);
    const stored: StoredToken = { token: data.access_token, expiresAt: now() + lifetime - margin };
    await store.write(TOKEN_KEY, JSON.stringify(stored), lifetime - margin);
    inMemory = stored;
    return stored.token;
  }

  /**
   * The valid token. `rejected`, the one IGDB just rejected: that one doesn't do even if
   * it's stored. Only one instance asks for it at a time; the others wait for it to appear.
   */
  async function token(rejected: string | null = null): Promise<string> {
    if (isValid(inMemory, rejected)) return inMemory.token;
    const stored = await readStored();
    if (isValid(stored, rejected)) {
      inMemory = stored;
      return stored.token;
    }

    requesting ??= (async () => {
      for (let round = 0; round < 60; round += 1) {
        if (await store.acquire(TOKEN_LOCK, TIMEOUT_MS)) {
          try {
            // Another instance may have renewed it while the lock was being waited for.
            const other = await readStored();
            if (isValid(other, rejected)) {
              inMemory = other;
              return other.token;
            }
            return await requestToken();
          } finally {
            await store.release(TOKEN_LOCK);
          }
        }
        await sleep(250);
        const other = await readStored();
        if (isValid(other, rejected)) {
          inMemory = other;
          return other.token;
        }
      }
      throw new IgdbError('Could not get the IGDB token: the lock is never released.');
    })().finally(() => {
      requesting = null;
    });
    return requesting;
  }

  /** Waits until there's room in this second (counted in Valkey, for all APIs). */
  async function waitForRate(): Promise<void> {
    for (;;) {
      const moment = now();
      const second = Math.floor(moment / 1000);
      const used = await store.increment(`igdb:rate:${String(second)}`, 2000);
      if (used <= perSecond) return;
      await sleep(1000 - (moment % 1000) + 5);
    }
  }

  async function query<T>(endpoint: string, body: string): Promise<T[]> {
    return slot(async () => {
      let rejected: string | null = null;
      for (let attempt = 0; attempt < RETRIES; attempt += 1) {
        await waitForRate();
        const used = await token(rejected);
        requests += 1;
        const response = await request(`${apiUrl}/${endpoint}`, {
          method: 'POST',
          headers: {
            'client-id': clientId,
            authorization: `Bearer ${used}`,
            accept: 'application/json',
            'content-type': 'text/plain',
          },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.status === 401 && rejected === null) {
          // Expired early, or revoked: another one is asked for, once.
          rejected = used;
          continue;
        }
        if (response.status === 429 || (response.status >= 500 && attempt < RETRIES - 1)) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        if (!response.ok) {
          throw new IgdbError(
            `IGDB answered ${String(response.status)} on ${endpoint}.`,
            response.status,
          );
        }
        const data: unknown = await response.json();
        if (!Array.isArray(data)) throw new IgdbError(`IGDB didn't return a list on ${endpoint}.`);
        return data as T[];
      }
      throw new IgdbError(
        `IGDB doesn't answer on ${endpoint} after ${String(RETRIES)} attempts.`,
        429,
      );
    });
  }

  return { query, requestCount: () => requests };
}
