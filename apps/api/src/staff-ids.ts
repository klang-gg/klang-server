/**
 * The ids the staff panel takes (Klang 0.0.32; docs/18, docs/02 "IDs"): the internal one or the
 * compatible one, which is what the app's "Copy ID" copies (docs/12, 11.1) and what someone who
 * writes to support pastes. Every id of `/api/admin/v1` (in a path, a query or a body) and its
 * searches go through here, and what comes out is always the internal one.
 */
import { fromAnyId } from '@klang/shared';
import { z } from 'zod';

/**
 * What an id that can't be anybody's becomes (negative, not a number, past a `bigint`): no row
 * has it, so each route's own lookup answers its usual 404 (or an empty page), with its code.
 */
export const NO_ID = -1n;

/** Either id, as text → the internal one; `NO_ID` for anything that can't be an id. */
export function internalId(raw: string): bigint {
  const text = raw.trim();
  if (!/^\d{1,20}$/.test(text)) return NO_ID;
  return fromAnyId(BigInt(text)) ?? NO_ID;
}

/** An optional id (from a shared body or query schema) → the internal one, or `undefined`. */
export function optionalInternalId(raw: string | undefined): bigint | undefined {
  return raw === undefined ? undefined : internalId(raw);
}

/** An id in the staff panel's paths and queries: the internal one comes out (`internalId`). */
export const anyIdSchema = z.string().transform(internalId);

/**
 * A search box's text → the internal id it names, or `null` when it isn't a number that can be
 * an id (then it's searched only as text).
 */
export function searchedId(q: string | undefined): bigint | null {
  if (q === undefined) return null;
  const id = internalId(q);
  return id === NO_ID ? null : id;
}
