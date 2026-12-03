/**
 * Reading JSON written with the Spanish names it had up to 0.0.19 (docs/17, the English
 * renaming). 0.0.21 and 0.0.22 dropped the rest of that layer (docs/07, dropping the Spanish
 * aliases); what's left reads, for good, the staff's audit log (`staff_audit_logs.details`):
 * the table is append-only, so its rows from before 0.0.20 keep their Spanish keys (the API,
 * `readStaffDetails`).
 *
 * Only names change, never values.
 */

/**
 * English name → the Spanish name (or names) it had. A map is used deep: on every object
 * of the value, at any depth, so a payload type is described by one flat map.
 */
export type LegacyKeyMap = Readonly<Record<string, string | readonly string[]>>;

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  // Also an object whose prototype has none (what Fastify's query parser makes).
  return (
    prototype === Object.prototype ||
    prototype === null ||
    Object.getPrototypeOf(prototype) === null
  );
}

/** `out[key] = value`, also for a key called `__proto__` (which JSON can bring). */
function put(out: PlainObject, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    out[key] = value;
  }
}

function oldNames(map: LegacyKeyMap, key: string): readonly string[] {
  if (!Object.hasOwn(map, key)) return [];
  const old = map[key];
  return typeof old === 'string' ? [old] : (old ?? []);
}

/**
 * How deep the walk goes: nothing of ours comes close. Deeper, the value is left as it is; a
 * body nested thousands of levels (a few KB) would otherwise blow the stack.
 */
const MAX_DEPTH = 64;

const reverseMaps = new WeakMap<LegacyKeyMap, ReadonlyMap<string, string>>();

/** Spanish name → English name. Built once per map. */
function reverseOf(map: LegacyKeyMap): ReadonlyMap<string, string> {
  let reverse = reverseMaps.get(map);
  if (!reverse) {
    const built = new Map<string, string>();
    for (const key of Object.keys(map)) {
      for (const old of oldNames(map, key)) built.set(old, key);
    }
    reverse = built;
    reverseMaps.set(map, reverse);
  }
  return reverse;
}

/**
 * The value with English names only: each Spanish name of the map becomes its English one
 * if the object doesn't already have it (the English one wins when both come, even if they
 * differ), and is dropped. At any depth. The value isn't changed: it's a copy.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- like JSON.parse: a typed reading of JSON
export function fromLegacyKeys<T = unknown>(value: unknown, map: LegacyKeyMap): T {
  return toNewNames(value, reverseOf(map), 0) as T;
}

function toNewNames(value: unknown, reverse: ReadonlyMap<string, string>, depth: number): unknown {
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => toNewNames(item, reverse, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: PlainObject = {};
  for (const [key, inner] of Object.entries(value)) {
    const target = reverse.get(key);
    if (target === undefined) {
      put(out, key, toNewNames(inner, reverse, depth + 1));
    } else if (!Object.hasOwn(value, target) && !Object.hasOwn(out, target)) {
      put(out, target, toNewNames(inner, reverse, depth + 1));
    }
  }
  return out;
}
