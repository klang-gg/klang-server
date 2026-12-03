/**
 * A seeded random source for the property tests (mulberry32): the same cases on every run, so a
 * failure can be reproduced, without a dependency.
 */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random bigint in `[0, max)`, from 53-bit pieces. */
export function randomBigInt(random: () => number, max: bigint): bigint {
  let value = 0n;
  for (let i = 0; i < 3; i++) value = (value << 32n) | BigInt(Math.floor(random() * 2 ** 32));
  return value % max;
}

/** One element of a list. */
export function pick<T>(random: () => number, items: readonly T[]): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error('pick: empty list');
  return item;
}
