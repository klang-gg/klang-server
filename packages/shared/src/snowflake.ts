/**
 * Snowflakes: 64-bit identifiers sortable by time.
 * Layout defined in `docs/02-modelo-de-datos.md`:
 *
 *  63                                    22   17   12                     0
 * ┌─────────────────────────────────────┬─────┬─────┬─────────────────────┐
 * │  timestamp ms since EPOCH (42 bits) │ wid │ pid │   sequence (12)     │
 * └─────────────────────────────────────┴─────┴─────┴─────────────────────┘
 *
 * In JSON they always travel as strings; in Postgres they're `bigint`. Here they're
 * handled as JavaScript `bigint` and the conversion happens at the API's edge.
 */

/** 2025-01-01T00:00:00.000Z */
export const EPOCH = 1735689600000;

const TIMESTAMP_BITS = 42n;
const WORKER_ID_BITS = 5n;
const PROCESS_ID_BITS = 5n;
const SEQUENCE_BITS = 12n;

const PROCESS_ID_SHIFT = SEQUENCE_BITS;
const WORKER_ID_SHIFT = PROCESS_ID_SHIFT + PROCESS_ID_BITS;
const TIMESTAMP_SHIFT = WORKER_ID_SHIFT + WORKER_ID_BITS;

const MAX_TIMESTAMP = (1n << TIMESTAMP_BITS) - 1n;
const MAX_SEQUENCE = (1n << SEQUENCE_BITS) - 1n;

export const MAX_WORKER_ID = Number((1n << WORKER_ID_BITS) - 1n);
export const MAX_PROCESS_ID = Number((1n << PROCESS_ID_BITS) - 1n);

let workerId = 0n;
let processId = 0n;
let sequence = 0n;
let lastTimestamp = -1n;

/**
 * Sets this process's generator identifier. Two processes sharing `(workerId, processId)`
 * can emit the same snowflake. The app's processes don't call it by hand: they lease a free
 * one in Valkey on startup (`configureLeasedSnowflake`, leased-snowflake.ts). Only
 * tests set one (31/31, which nobody leases).
 */
export function configureSnowflake(options: { workerId: number; processId: number }): void {
  assertIdInRange(options.workerId, MAX_WORKER_ID, 'workerId');
  assertIdInRange(options.processId, MAX_PROCESS_ID, 'processId');
  workerId = BigInt(options.workerId);
  processId = BigInt(options.processId);
}

/** Generates the next snowflake. Strictly monotonic within the process. */
export function generate(): bigint {
  let timestamp = millisSinceEpoch();

  // If the clock goes backwards (an NTP adjustment, for example) we don't emit IDs below
  // the last one: we busy-wait to win back the lost ground.
  if (timestamp < lastTimestamp) {
    timestamp = waitUntil(lastTimestamp);
  }

  if (timestamp === lastTimestamp) {
    sequence = (sequence + 1n) & MAX_SEQUENCE;
    // The 4096 IDs of this millisecond are used up: we jump to the next one.
    if (sequence === 0n) {
      timestamp = waitUntil(lastTimestamp + 1n);
    }
  } else {
    sequence = 0n;
  }

  if (timestamp > MAX_TIMESTAMP) {
    throw new RangeError('Snowflake: the timestamp no longer fits in 42 bits since EPOCH.');
  }

  lastTimestamp = timestamp;

  return (
    (timestamp << TIMESTAMP_SHIFT) |
    (workerId << WORKER_ID_SHIFT) |
    (processId << PROCESS_ID_SHIFT) |
    sequence
  );
}

/** Unix milliseconds at which the snowflake was generated. */
export function timestampOf(id: bigint): number {
  return Number(id >> TIMESTAMP_SHIFT) + EPOCH;
}

/**
 * Smallest possible snowflake for a given instant. Used to bound pagination ranges and
 * to compute the boundaries of the `messages` partitions.
 */
export function fromTimestamp(milliseconds: number): bigint {
  const offset = BigInt(milliseconds) - BigInt(EPOCH);
  if (offset < 0n) {
    throw new RangeError('Snowflake: the instant is before EPOCH (2025-01-01T00:00:00Z).');
  }
  if (offset > MAX_TIMESTAMP) {
    throw new RangeError('Snowflake: the instant does not fit in 42 bits since EPOCH.');
  }
  return offset << TIMESTAMP_SHIFT;
}

// --- The compatible id (Klang 0.0.25; docs/02, IDs, and docs/12, 11.1) ----------------------

/** Discord's epoch: 2015-01-01T00:00:00.000Z. */
const DISCORD_EPOCH = 1420070400000n;

/**
 * Discord's epoch (2015-01-01) minus ours (2025-01-01), in ms, shifted like a snowflake.
 *
 * Adding it moves an id's clock ten years back without touching its worker, process and
 * sequence bits: read with Discord's epoch, a compatible id gives the real date. It's what goes
 * out to bots, to webhook URLs and to "Copy ID"; Postgres, `/api/v1` and the people's gateway
 * keep the internal one.
 */
export const COMPAT_ID_OFFSET = (BigInt(EPOCH) - DISCORD_EPOCH) << TIMESTAMP_SHIFT; // 1323802873036800000n

/** The largest id a Postgres `bigint` holds, and so the largest id anywhere. */
export const MAX_ID = (1n << 63n) - 1n;

/**
 * The internal id that becomes the largest compatible one: above it, `toCompatId` would no
 * longer fit in 63 bits. Its clock is in 2084, the same limit Discord's own ids have.
 */
export const MAX_COMPAT_SOURCE_ID = MAX_ID - COMPAT_ID_OFFSET;

/**
 * An internal id → its compatible one: what always goes **out** (`/api/v10`, the bot gateway,
 * webhook URLs, "Copy ID"). Throws on a negative id or one past 2084 (it wouldn't fit in a
 * `bigint`), which no generator produces.
 */
export function toCompatId(id: bigint): bigint {
  if (id < 0n || id > MAX_COMPAT_SOURCE_ID) {
    throw new RangeError('Snowflake: that id has no compatible id.');
  }
  return id + COMPAT_ID_OFFSET;
}

/**
 * A compatible id → the internal one, or `null` if it can't be ours (it's below the offset, so
 * the result would be negative; or it doesn't fit in a `bigint`): the caller answers 404.
 */
export function fromCompatId(id: bigint): bigint | null {
  if (id < COMPAT_ID_OFFSET || id > MAX_ID) return null;
  return id - COMPAT_ID_OFFSET;
}

/**
 * Either id → the internal one: what comes **in** where both are accepted (`/api/v10`, the bot
 * gateway, the webhook routes and `?thread_id=`, the web's `/channels/…` routes, the staff
 * panel's searches). From the offset up it's compatible and the offset is taken away; below it,
 * it's internal and stays. `null` for what isn't an id (negative, or past a `bigint`).
 *
 * The two ranges don't overlap while an internal id's clock is below 315 619 200 000 ms from our
 * epoch (the offset's own clock, Discord's ten years with three leap days): **until
 * 2035-01-02T00:00:00Z** (`COMPAT_AMBIGUOUS_FROM`; our ten years have only two leap days, so
 * it's the 2nd and not the 1st). From then on an internal id would be read as a compatible one,
 * so before that date the public edges have to stop taking the internal id (docs/12, 16).
 */
export function fromAnyId(id: bigint): bigint | null {
  if (id < 0n || id > MAX_ID) return null;
  return id >= COMPAT_ID_OFFSET ? id - COMPAT_ID_OFFSET : id;
}

/**
 * When `fromAnyId` stops telling the two kinds apart: the first instant whose internal ids reach
 * `COMPAT_ID_OFFSET` (Unix ms; 2035-01-02T00:00:00.000Z).
 */
export const COMPAT_AMBIGUOUS_FROM = Number(BigInt(EPOCH) + (COMPAT_ID_OFFSET >> TIMESTAMP_SHIFT));

function millisSinceEpoch(): bigint {
  return BigInt(Date.now()) - BigInt(EPOCH);
}

function waitUntil(target: bigint): bigint {
  let now = millisSinceEpoch();
  while (now < target) {
    now = millisSinceEpoch();
  }
  return now;
}

function assertIdInRange(value: number, max: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`Snowflake: ${name} must be an integer between 0 and ${String(max)}.`);
  }
}
