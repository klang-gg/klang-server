import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { leaseGenerator, generatorKey, type SnowflakeLease } from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, describe, expect, it } from 'vitest';

import { leaseValkey } from './snowflake.js';

/**
 * The snowflake generator lease against the real Valkey (the one in `.env`), with real
 * processes: two live processes never have the same one, and the one of a process that dies
 * without releasing it becomes free when it expires. The fine logic (heartbeat, margin,
 * quarantine) is tested with a fake clock in packages/shared.
 */
const VALKEY_URL = process.env['VALKEY_URL'] ?? 'redis://localhost:6379';
const API_FOLDER = fileURLToPath(new URL('..', import.meta.url));

/** Short, so as not to wait a minute: expiry is the same logic with other numbers. */
const SHORT = { durationMs: 1_500, heartbeatMs: 300, marginMs: 300, quarantineMs: 300 };

const valkey = new Valkey(VALKEY_URL);
const processes: ChildProcess[] = [];
const released: SnowflakeLease[] = [];

afterAll(async () => {
  for (const child of processes) child.kill('SIGKILL');
  for (const lease of released) await lease.release();
  await valkey.quit();
});

/**
 * A separate process that leases a generator and says so on stdout. The script is a string:
 * the names of `@klang/shared/server-only` inside it are not followed by the rename tool.
 */
function leasingProcess(): Promise<{ child: ChildProcess; generator: number }> {
  const script = `
    import { leaseGenerator } from '@klang/shared/server-only';
    import { Valkey } from 'iovalkey';
    const valkey = new Valkey(${JSON.stringify(VALKEY_URL)});
    const a = await leaseGenerator({
      valkey: {
        setIfNotExists: async (c, v, ms) => (await valkey.set(c, v, 'PX', ms, 'NX')) === 'OK',
        evalScript: (s, c, args) => valkey.eval(s, 1, c, ...args),
      },
      owner: 'test',
      onLost: () => process.exit(3),
      ...${JSON.stringify(SHORT)},
    });
    console.log('generator=' + a.generator);
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: API_FOLDER,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  processes.push(child);
  return new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const found = /generator=(\d+)/.exec(output);
      if (found?.[1]) resolve({ child, generator: Number(found[1]) });
    });
    child.on('exit', (code) => {
      reject(new Error(`The process exited before leasing (${String(code)}).`));
    });
  });
}

describe('snowflake generator lease (real Valkey)', () => {
  it('five processes at once, five different generators', async () => {
    const leased = await Promise.all(Array.from({ length: 5 }, () => leasingProcess()));
    const generators = leased.map((a) => a.generator);
    expect(new Set(generators).size).toBe(5);
    // And they're in Valkey under the name of whoever asked for them.
    for (const generator of generators) {
      expect(await valkey.get(generatorKey(generator))).toMatch(/^test:/);
      // No longer under its 0.0.19 name (`snowflake:generador:`) since 0.0.21.
      expect(await valkey.exists(`snowflake:generador:${String(generator)}`)).toBe(0);
    }
  }, 20_000);

  it('the one of a process that dies without releasing it is freed on expiry, and not before', async () => {
    const { child, generator } = await leasingProcess();
    const key = generatorKey(generator);
    // Alive and beating: past its duration, it's still theirs.
    await new Promise((resolve) => setTimeout(resolve, SHORT.durationMs + 500));
    expect(await valkey.get(key)).toMatch(/^test:/);

    child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, SHORT.durationMs + 300));
    expect(await valkey.exists(key)).toBe(0);
  }, 20_000);

  it('whoever finds it taken does not keep it: it looks for another', async () => {
    const first = await leaseGenerator({
      valkey: leaseValkey(valkey),
      owner: 'test',
      onLost: () => undefined,
      ...SHORT,
    });
    released.push(first);
    const others = await Promise.all(
      Array.from({ length: 20 }, () =>
        leaseGenerator({
          valkey: leaseValkey(valkey),
          owner: 'test',
          onLost: () => undefined,
          ...SHORT,
        }),
      ),
    );
    released.push(...others);
    const all = [first, ...others].map((a) => a.generator);
    expect(new Set(all).size).toBe(21);
  }, 20_000);

  it('on release it goes into quarantine and then expires', async () => {
    const a = await leaseGenerator({
      valkey: leaseValkey(valkey),
      owner: 'test',
      onLost: () => undefined,
      ...SHORT,
    });
    const key = generatorKey(a.generator);
    await a.release();
    expect(await valkey.get(key)).toBe('quarantine');
    await new Promise((resolve) => setTimeout(resolve, SHORT.quarantineMs + 200));
    expect(await valkey.exists(key)).toBe(0);
  }, 20_000);
});
