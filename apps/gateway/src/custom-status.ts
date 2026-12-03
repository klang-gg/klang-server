/**
 * The custom status (Klang 0.0.28, P1; docs/03, "More profile and more privacy"): it's set through
 * the API (`PATCH /users/@me`), which writes Postgres and sends the person their `USER_UPDATE`.
 * The gateway keeps it in the presence hash, so announcing it costs no query, and clears it when it
 * expires.
 *
 * The expiry, like the timeouts (timeouts.ts): an in-memory timer per person **connected here**,
 * set with the `READY`, the `RESUME` and each `USER_UPDATE` of theirs. When it fires, a conditional
 * `UPDATE` (only if it has really expired) clears it in Postgres: of every gateway where the person
 * has a session, only the first one gets the row back, and that one clears the hash and announces
 * it. If nobody is connected, nothing fires and nothing has to be announced: whatever reads it next
 * (the `READY`, the API) skips one already expired.
 */
import { and, eq, isNotNull, lte, schema } from '@klang/db';
import { createTimeoutWatcher } from '@klang/gateway-core';
import { customStatusSchema, type CustomStatus } from '@klang/shared';

import { db } from './db.js';
import { logger } from './logger.js';
import { replaceCustomStatus } from './presence.js';

/** One per process. The "guild" of the watcher's key is always this one. */
const timers = createTimeoutWatcher();
const SCOPE = 'custom-status';

/** Sets (or clears, with none or one that doesn't expire) the timer of someone's status. */
export function watchCustomStatus(userId: bigint, status: CustomStatus | null | undefined): void {
  timers.watch(SCOPE, userId.toString(), status?.expiresAt ? new Date(status.expiresAt) : null);
}

/** Their last session here has closed: whoever is still connected elsewhere has their own timer. */
export function forgetCustomStatus(userId: bigint): void {
  timers.watch(SCOPE, userId.toString(), null);
}

/** How many timers there are. For the tests. */
export function customStatusTimers(): number {
  return timers.count();
}

/**
 * What to do when a status has been cleared and has to be announced: the person, and whether it
 * changed the hash (with no live session there's nobody to tell).
 */
export function onCustomStatusExpired(announce: (userId: bigint) => Promise<void>): void {
  timers.onEnd((_scope, userId) => {
    void expire(BigInt(userId), announce).catch((error: unknown) => {
      logger.error({ err: error, userId }, 'failed to clear an expired custom status');
    });
  });
}

async function expire(userId: bigint, announce: (userId: bigint) => Promise<void>): Promise<void> {
  // Only if it has really expired: a new one set meanwhile (later) stays, and of several gateways
  // only one gets the row.
  const cleared = await db
    .update(schema.users)
    .set({ customStatusText: null, customStatusEmoji: null, customStatusExpiresAt: null })
    .where(
      and(
        eq(schema.users.id, userId),
        isNotNull(schema.users.customStatusExpiresAt),
        lte(schema.users.customStatusExpiresAt, new Date()),
      ),
    )
    .returning({ id: schema.users.id });
  if (cleared.length === 0) return;
  if (await replaceCustomStatus(userId, null)) await announce(userId);
}

/**
 * The custom status in your own `USER_UPDATE` (the API's, after `PATCH /users/@me`, or any other):
 * `undefined` if it doesn't carry it (an API from before 0.0.28), so nothing changes.
 */
export function customStatusInUserUpdate(data: unknown): CustomStatus | null | undefined {
  if (typeof data !== 'object' || data === null || !('customStatus' in data)) return undefined;
  const parsed = customStatusSchema.nullable().safeParse(data.customStatus);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Your `USER_UPDATE` has arrived at a session of yours here: the hash takes the status it carries
 * and, if it changed it (only the first session to get there, of every gateway), it's announced.
 * Each gateway sets its timer.
 */
export async function onOwnUserUpdate(
  userId: bigint,
  data: unknown,
  announce: (userId: bigint) => Promise<void>,
): Promise<void> {
  const status = customStatusInUserUpdate(data);
  if (status === undefined) return;
  watchCustomStatus(userId, status);
  if (await replaceCustomStatus(userId, status)) await announce(userId);
}
