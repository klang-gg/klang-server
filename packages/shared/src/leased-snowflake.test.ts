import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SNOWFLAKE_GENERATORS,
  TEST_GENERATOR,
  leaseGenerator,
  generatorKey,
  generatorParts,
  type SnowflakeLease,
  type LeaseOptions,
  type LeaseValkey,
} from './leased-snowflake.js';

/**
 * A fake Valkey, with expiry, that understands the lease's two scripts.
 * The tests against the real Valkey are in apps/api/src/snowflake.test.ts.
 */
class FakeValkey implements LeaseValkey {
  readonly keys = new Map<string, { value: string; expiresAt: number }>();
  /** If it doesn't answer (Valkey down or hung): the promises never resolve. */
  hung = false;

  private live(key: string): { value: string; expiresAt: number } | undefined {
    const entry = this.keys.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.keys.delete(key);
      return undefined;
    }
    return entry;
  }

  setIfNotExists(key: string, value: string, ms: number): Promise<boolean> {
    if (this.hung) return new Promise(() => undefined);
    if (this.live(key)) return Promise.resolve(false);
    this.keys.set(key, { value, expiresAt: Date.now() + ms });
    return Promise.resolve(true);
  }

  evalScript(script: string, key: string, args: string[]): Promise<unknown> {
    if (this.hung) return new Promise(() => undefined);
    const [value, ms] = args;
    const entry = this.live(key);
    if (entry === undefined || entry.value !== value) return Promise.resolve(0);
    if (script.includes('PEXPIRE')) entry.expiresAt = Date.now() + Number(ms);
    else this.keys.set(key, { value: 'cuarentena', expiresAt: Date.now() + Number(ms) });
    return Promise.resolve(1);
  }

  /** Another process takes the key (as if it had reserved it after it expired). */
  steal(key: string): void {
    this.keys.set(key, { value: 'otro', expiresAt: Date.now() + 60_000 });
  }
}

const DURATION_MS = 1_000;
const HEARTBEAT_MS = 250;
const MARGIN_MS = 100;
const QUARANTINE_MS = 500;
const OPTIONS: Partial<LeaseOptions> = {
  durationMs: DURATION_MS,
  heartbeatMs: HEARTBEAT_MS,
  marginMs: MARGIN_MS,
  quarantineMs: QUARANTINE_MS,
};

let valkey: FakeValkey;

beforeEach(() => {
  vi.useFakeTimers();
  valkey = new FakeValkey();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('leaseGenerator', () => {
  it('splits the generator into its two 5-bit halves', () => {
    expect(generatorParts(0)).toEqual({ workerId: 0, processId: 0 });
    expect(generatorParts(33)).toEqual({ workerId: 1, processId: 1 });
    expect(generatorParts(TEST_GENERATOR)).toEqual({ workerId: 31, processId: 31 });
  });

  it('two processes never get the same one', async () => {
    const onLost = vi.fn();
    const leases = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        leaseGenerator({ valkey, owner: `p${String(i)}`, onLost, ...OPTIONS }),
      ),
    );
    const generators = leases.map((a) => a.generator);
    expect(new Set(generators).size).toBe(50);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('never hands out the test one, and with none free it does not start', async () => {
    const onLost = vi.fn();
    const leases: SnowflakeLease[] = [];
    for (let i = 0; i < SNOWFLAKE_GENERATORS - 1; i++) {
      leases.push(await leaseGenerator({ valkey, owner: 'p', onLost, ...OPTIONS }));
    }
    expect(leases.map((a) => a.generator)).not.toContain(TEST_GENERATOR);
    await expect(leaseGenerator({ valkey, owner: 'p', onLost, ...OPTIONS })).rejects.toThrow(
      /no snowflake generator is left/,
    );
  });

  it('with a heartbeat, it is still its own long after its duration', async () => {
    const onLost = vi.fn();
    const a = await leaseGenerator({ valkey, owner: 'a', onLost, ...OPTIONS });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onLost).not.toHaveBeenCalled();
    expect(valkey.keys.get(generatorKey(a.generator))?.value).toMatch(/^a:/);
  });

  it('a process that dies (stops beating) frees it when it expires', async () => {
    const a = await leaseGenerator({ valkey, owner: 'a', onLost: vi.fn(), ...OPTIONS });
    // Like a SIGKILL: it neither releases nor renews, but it doesn't signal anything either.
    valkey.hung = true;
    await vi.advanceTimersByTimeAsync(DURATION_MS + 1);
    valkey.hung = false;
    expect(await valkey.setIfNotExists(generatorKey(a.generator), 'b', 1_000)).toBe(true);
  });

  it('unable to renew, it is considered lost before it expires in Valkey', async () => {
    const onLost = vi.fn();
    const a = await leaseGenerator({ valkey, owner: 'a', onLost, ...OPTIONS });
    const expiresAt = valkey.keys.get(generatorKey(a.generator))?.expiresAt ?? 0;
    valkey.hung = true;

    // Until the expiry minus the margin, nothing.
    await vi.advanceTimersByTimeAsync(DURATION_MS - MARGIN_MS - 10);
    expect(onLost).not.toHaveBeenCalled();
    // And it fires before anyone else can reserve it.
    await vi.advanceTimersByTimeAsync(20);
    expect(onLost).toHaveBeenCalledOnce();
    expect(onLost).toHaveBeenCalledWith('sin renovar a tiempo');
    expect(Date.now()).toBeLessThan(expiresAt);
  });

  it('if another process has it when renewing, it is considered lost', async () => {
    const onLost = vi.fn();
    const a = await leaseGenerator({ valkey, owner: 'a', onLost, ...OPTIONS });
    valkey.steal(generatorKey(a.generator));
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS + 1);
    expect(onLost).toHaveBeenCalledWith('the generator no longer belongs to this process');
    // And it doesn't signal again.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onLost).toHaveBeenCalledOnce();
  });

  it('on release it stays in quarantine, and afterwards it can be reserved again', async () => {
    const onLost = vi.fn();
    const a = await leaseGenerator({ valkey, owner: 'a', onLost, ...OPTIONS });
    const key = generatorKey(a.generator);
    await a.release();
    expect(valkey.keys.get(key)?.value).toBe('cuarentena');
    expect(await valkey.setIfNotExists(key, 'b', 1_000)).toBe(false);

    await vi.advanceTimersByTimeAsync(QUARANTINE_MS + 1);
    expect(await valkey.setIfNotExists(key, 'b', 1_000)).toBe(true);
    // Released, it no longer renews nor signals anything.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onLost).not.toHaveBeenCalled();
    expect(valkey.keys.get(key)?.value).toBe('b');
  });

  it('the heartbeat and the margin have to fit in the duration', async () => {
    await expect(
      leaseGenerator({
        valkey,
        owner: 'a',
        onLost: vi.fn(),
        durationMs: 1_000,
        heartbeatMs: 900,
        marginMs: 200,
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe('the name up to 0.0.19', () => {
  it('is no longer written: 0.0.20 holds both names, so the new one is enough', async () => {
    const lease = await leaseGenerator({ valkey, owner: 'new', onLost: vi.fn(), ...OPTIONS });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2);
    expect(valkey.keys.get(generatorKey(lease.generator))?.value).toMatch(/^new:/);
    expect([...valkey.keys.keys()].filter((key) => key.startsWith('snowflake:generador:'))).toEqual(
      [],
    );
    await lease.release();
  });
});
