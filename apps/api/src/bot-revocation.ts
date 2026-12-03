/**
 * Stopping a bot's token everywhere, at once (Klang 0.0.25; docs/02, bots and applications, in
 * Valkey), and the owner's decisions reaching their bots (U20; docs/02, the owner's decisions and
 * their bots).
 *
 * Its own module so the decisions (decisions.ts) can suspend an owner's applications without
 * importing applications.ts, which imports them.
 */
import {
  inArray,
  liftOwnerBlockedApplications,
  schema,
  suspendApplicationsOfOwner,
} from '@klang/db';
import {
  BOT_TOKEN_EPOCH_SECONDS,
  BOT_TOKEN_REVOKED_CHANNEL,
  botTokenCacheKey,
  botTokenEpochKey,
} from '@klang/shared/server-only';

import { announceApplicationCommandsChanged } from './command-catalogue.js';
import { db } from './db.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

/**
 * A token stops working everywhere, at once: its cache in Valkey goes and `bot:token-revoked`
 * tells the bot gateways (they close with `4004`) and the APIs (they drop what they keep).
 * After the change is in Postgres. First the application's epoch goes up
 * (`botTokenEpochKey`): an entry a request writes after the delete, having checked the token
 * just before the change committed, carries the old one and is a miss (bot-rest/auth.ts).
 */
export async function announceRevoked(
  applicationId: bigint,
  hashes: readonly Uint8Array[],
): Promise<void> {
  const epochKey = botTokenEpochKey(applicationId);
  await valkey.multi().incr(epochKey).expire(epochKey, BOT_TOKEN_EPOCH_SECONDS).exec();
  if (hashes.length > 0) await valkey.del(...hashes.map(botTokenCacheKey));
  await valkey.publish(
    BOT_TOKEN_REVOKED_CHANNEL,
    JSON.stringify({ applicationId: applicationId.toString() }),
  );
  // Suspended or deleted (and a reset, harmlessly): its commands leave every list (0.0.26).
  await announceApplicationCommandsChanged(applicationId);
}

/** The live token's hash of each application (by `application_tokens`' primary key). */
export async function tokenHashesOf(
  applicationIds: readonly bigint[],
): Promise<Map<bigint, Buffer>> {
  if (applicationIds.length === 0) return new Map();
  const rows = await db
    .select({
      applicationId: schema.applicationTokens.applicationId,
      tokenHash: schema.applicationTokens.tokenHash,
    })
    .from(schema.applicationTokens)
    .where(inArray(schema.applicationTokens.applicationId, [...applicationIds]))
    .limit(applicationIds.length);
  return new Map(rows.map((row) => [row.applicationId, row.tokenHash]));
}

/** Cuts the tokens of some applications just suspended (after the commit). */
export async function announceSuspended(applicationIds: readonly bigint[]): Promise<void> {
  if (applicationIds.length === 0) return;
  const hashes = await tokenHashesOf(applicationIds);
  for (const id of applicationIds) {
    const hash = hashes.get(id);
    await announceRevoked(id, hash === undefined ? [] : [hash]);
  }
}

/**
 * The owner's account was stopped outside a decision's transaction (they asked to delete it):
 * their live applications are suspended as `owner_blocked` and their bots stop at once.
 */
export async function stopBotsOfOwner(ownerId: bigint): Promise<void> {
  await announceSuspended(await suspendApplicationsOfOwner(db, ownerId));
}

/**
 * Whatever stopped the owner may be over (a decision lifted, the deletion cancelled, or a
 * suspension that ran out): their `owner_blocked` applications work again if nothing else
 * stops them. The token was never changed, so there's nothing to announce: the next `IDENTIFY`
 * or request finds the application live. Never throws: it's a follow-up of something already
 * done, and the next read lifts it anyway.
 */
export async function resumeBotsOfOwner(ownerId: bigint): Promise<bigint[]> {
  try {
    const lifted = await liftOwnerBlockedApplications(db, ownerId);
    for (const id of lifted) await announceApplicationCommandsChanged(id);
    return lifted;
  } catch (error) {
    logger.warn({ err: error, ownerId: ownerId.toString() }, 'cannot lift the owner’s bots');
    return [];
  }
}
