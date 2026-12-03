/**
 * Each process's snowflake generator, leased in Valkey (docs/02, IDs).
 *
 * A snowflake carries 10 generator bits (worker 5 + process 5): two processes with the
 * same generator can emit the same id in the same millisecond. With a fixed variable per
 * service, two API replicas (or the API and a CLI) shared a generator. Now each process,
 * on startup, **reserves** a free generator in Valkey with a lease (`SET NX PX`) that it
 * renews with a heartbeat, and if it can't get one it doesn't start. API, gateway and CLIs
 * share the same key space, so no two live processes ever have the same combination.
 *
 * Why not the replica id a hosting platform may give: it isn't always documented as stable or
 * unique across services, and it's usually a UUID, not a number from 0 to 1023. Deriving it
 * with a hash would leave possible collisions. The lease works the same on any platform or locally.
 *
 * The guarantees:
 *  - When reserving, `SET NX`: only one gets each generator.
 *  - If a process can't renew before its lease expires in Valkey, it stops being its own:
 *    it's signalled with `onLost` **before** that expiry (with a margin), and the app
 *    exits. The deadline is counted from when the last successful renewal was *sent*,
 *    never from when it was answered, so the other side can't expire earlier.
 *  - On release (on shutdown), the generator stays in quarantine for a few seconds before
 *    it can be reserved again: if the next machine's clock were slightly behind, it
 *    wouldn't repeat a millisecond the previous one already used.
 *  - The last generator (31/31) is never leased: it's the tests' one.
 *
 * Server only (uses timers and Valkey): published in `@klang/shared/server-only`.
 */
import { MAX_PROCESS_ID, MAX_WORKER_ID, configureSnowflake } from './snowflake.js';

/** How many generators there are: 32 × 32. */
export const SNOWFLAKE_GENERATORS = (MAX_WORKER_ID + 1) * (MAX_PROCESS_ID + 1);
/** 31/31, for the tests (the API's vitest.setup.ts): nobody leases it. */
export const TEST_GENERATOR = SNOWFLAKE_GENERATORS - 1;

/**
 * 0.0.20 leased each generator under this name and under its Spanish one at once; a process
 * of 0.0.20 still running while 0.0.21 deploys holds both, so this one alone is enough.
 */
const PREFIX = 'snowflake:generator:';

/**
 * The little that's needed from a Valkey client (iovalkey fulfils it). It's injected so
 * that `packages/shared` doesn't depend on any client.
 */
export interface LeaseValkey {
  /** `SET key value PX ms NX`: true if it set it, false if it already existed. */
  setIfNotExists(key: string, value: string, ms: number): Promise<boolean>;
  /** A Lua script with one key and arguments. */
  evalScript(script: string, key: string, args: string[]): Promise<unknown>;
}

export interface LeaseOptions {
  valkey: LeaseValkey;
  /** Who asks for it (`api`, `gateway`, `cli:games`): it goes in the value, for debugging. */
  owner: string;
  /** How long the lease lasts without renewing. By default, 60 s. */
  durationMs?: number;
  /** How often it's renewed. By default, a quarter of the duration. */
  heartbeatMs?: number;
  /**
   * Margin before the expiry in Valkey at which it's considered lost. By default, 5 s
   * (or a sixth of the duration, if shorter). Covers clock drift between machines.
   */
  marginMs?: number;
  /** Quarantine on release. By default, 10 s. */
  quarantineMs?: number;
  /**
   * Called once if the lease is lost (another process has it, or it couldn't be renewed
   * in time). From then on this process mustn't generate more ids: the app exits and its
   * orchestrator restarts it.
   */
  onLost: (reason: string) => void;
  /** For tests: the clock. */
  now?: () => number;
}

export interface SnowflakeLease {
  /** 0-1022. */
  generator: number;
  workerId: number;
  processId: number;
  /** Stops renewing and leaves it in quarantine (if it's still its own). */
  release(): Promise<void>;
}

/** Renews only if the key still belongs to whoever renews it. */
const RENEW_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`;

/** Releases into quarantine: the value stops belonging to anyone and expires on its own. */
const RELEASE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('SET', KEYS[1], 'quarantine', 'PX', ARGV[2])
  return 1
end
return 0`;

export function generatorKey(generator: number): string {
  return `${PREFIX}${String(generator)}`;
}

export function generatorParts(generator: number): { workerId: number; processId: number } {
  return {
    workerId: Math.floor(generator / (MAX_PROCESS_ID + 1)),
    processId: generator % (MAX_PROCESS_ID + 1),
  };
}

/**
 * Reserves a free generator and renews it until `soltar()`. Throws if none is left (more
 * than 1023 live processes, or Valkey not answering): the process mustn't start.
 *
 * It starts searching from a random one, so two processes starting at the same time don't
 * fight over 0, and walks the rest in order.
 */
export async function leaseGenerator(options: LeaseOptions): Promise<SnowflakeLease> {
  const now = options.now ?? Date.now;
  const duration = options.durationMs ?? 60_000;
  const heartbeat = options.heartbeatMs ?? Math.floor(duration / 4);
  const margin = options.marginMs ?? Math.min(5_000, Math.floor(duration / 6));
  const quarantine = options.quarantineMs ?? 10_000;
  if (heartbeat + margin >= duration) {
    throw new RangeError('Lease: the heartbeat plus the margin has to fit in the duration.');
  }

  const value = `${options.owner}:${randomToken()}`;
  const free = SNOWFLAKE_GENERATORS - 1;
  const start = Math.floor(Math.random() * free);

  let generator: number | null = null;
  let sentAt = 0;
  for (let i = 0; i < free; i++) {
    const candidate = (start + i) % free;
    sentAt = now();
    if (await options.valkey.setIfNotExists(generatorKey(candidate), value, duration)) {
      generator = candidate;
      break;
    }
  }
  if (generator === null) {
    throw new Error('Lease: no snowflake generator is left free in Valkey.');
  }

  const key = generatorKey(generator);
  // Until when it's ours, counting from when it was asked for (not from when it was answered).
  let validUntil = sentAt + duration - margin;
  let lost = false;
  let released = false;

  const lose = (reason: string): void => {
    if (lost || released) return;
    lost = true;
    clearInterval(timer);
    clearTimeout(watchdog);
    options.onLost(reason);
  };

  // The watchdog fires if there's no good renewal before `validUntil`, even if Valkey
  // doesn't answer (a hung promise can't delay it).
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const rescheduleWatchdog = (): void => {
    clearTimeout(watchdog);
    watchdog = setTimeout(
      () => {
        lose('sin renovar a tiempo');
      },
      Math.max(0, validUntil - now()),
    );
    // It doesn't keep the process alive by itself.
    watchdog.unref();
  };
  rescheduleWatchdog();

  const renew = async (): Promise<void> => {
    const requestedAt = now();
    try {
      const reply = await options.valkey.evalScript(RENEW_SCRIPT, key, [value, String(duration)]);
      if (lost || released) return;
      if (Number(reply) !== 1) {
        lose('the generator no longer belongs to this process');
        return;
      }
      validUntil = requestedAt + duration - margin;
      rescheduleWatchdog();
    } catch {
      // Valkey isn't answering: it's retried on the next heartbeat; if it doesn't make it
      // in time, the watchdog fires.
    }
  };

  const timer = setInterval(() => {
    void renew();
  }, heartbeat);
  timer.unref();

  return {
    generator,
    ...generatorParts(generator),
    async release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      clearTimeout(watchdog);
      if (lost) return;
      await options.valkey.evalScript(RELEASE_SCRIPT, key, [value, String(quarantine)]);
    },
  };
}

/**
 * Leases a generator and configures this process's `generate()` with it. It's what the
 * API, the gateway and the CLIs call on startup, before generating anything.
 */
export async function configureLeasedSnowflake(options: LeaseOptions): Promise<SnowflakeLease> {
  const lease = await leaseGenerator(options);
  configureSnowflake({ workerId: lease.workerId, processId: lease.processId });
  return lease;
}

function randomToken(): string {
  // `crypto.randomUUID` is global in Node 22 (and in browsers, though it isn't used there here).
  return globalThis.crypto.randomUUID();
}
