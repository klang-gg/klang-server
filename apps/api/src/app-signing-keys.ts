/**
 * Each application's Ed25519 key pair in the API (Klang 0.0.26, U5; docs/02, `applications`;
 * docs/12, 6.2): made the first time it's needed and kept.
 *
 * - **Made lazily** (`ensureVerifyKey`): an application of 0.0.25 has none, and a migration can't
 *   make Ed25519 keys. The portal (it shows the public key), `/api/v10/applications/@me` (it
 *   carries `verify_key`) and saving an interactions URL ask for it. Two at once can't make two:
 *   the `UPDATE` only writes where there's still none, and the loser reads the winner's.
 * - **The private key**, sealed with `APP_SIGNING_KEY_KEY` (`@klang/shared/server-only`), is only
 *   opened here, to sign what goes to the bot's URL (interaction-http.ts). Opened once per
 *   process and kept in memory: there's no "reset" yet, so a pair never changes. When there is
 *   one, it has to drop this cache (and the other APIs' too, by Valkey).
 */
import type { KeyObject } from 'node:crypto';

import { and, eq, isNull, schema } from '@klang/db';
import {
  appSigningKeyring,
  decryptAppSigningKey,
  encryptAppSigningKey,
  generateAppSigningKey,
  parseAppSigningKeyKey,
} from '@klang/shared/server-only';

import { db } from './db.js';
import { env } from './env.js';

/** The key, read once: a wrong one already stopped the API at startup (env.ts). */
const keyring = appSigningKeyring(parseAppSigningKeyKey(env.APP_SIGNING_KEY_KEY));

/** What a row needs to say whether it has its pair. */
interface KeyedRow {
  readonly id: bigint;
  readonly verifyKey: string | null;
}

/**
 * The application's public key, making the pair first if it has none. Returns the public key
 * that's stored (the winner's, if another request made one at the same time).
 */
export async function ensureVerifyKey(row: KeyedRow): Promise<string> {
  if (row.verifyKey !== null) return row.verifyKey;
  const { verifyKey, privateKey } = generateAppSigningKey();
  const a = schema.applications;
  const [written] = await db
    .update(a)
    .set({ verifyKey, signingKeyEncrypted: encryptAppSigningKey(privateKey, row.id, keyring) })
    .where(and(eq(a.id, row.id), isNull(a.verifyKey)))
    .returning({ verifyKey: a.verifyKey });
  if (written?.verifyKey != null) {
    signingKeys.set(row.id.toString(), privateKey);
    return written.verifyKey;
  }
  const [current] = await db
    .select({ verifyKey: a.verifyKey })
    .from(a)
    .where(eq(a.id, row.id))
    .limit(1);
  if (current?.verifyKey == null) throw new Error('the application has no key and none was made');
  return current.verifyKey;
}

/** The public keys of several rows, making the missing ones (the portal's list: 10 at most). */
export async function ensureVerifyKeys(rows: readonly KeyedRow[]): Promise<Map<bigint, string>> {
  const keys = await Promise.all(rows.map(async (row) => [row.id, await ensureVerifyKey(row)]));
  return new Map(keys as [bigint, string][]);
}

/** The opened private keys, by application. Bounded: past it, the oldest go. */
const signingKeys = new Map<string, KeyObject>();
const MAX_CACHED_KEYS = 2000;

/**
 * The private key to sign with, or `null` if the application has none (or it doesn't open: a
 * different `APP_SIGNING_KEY_KEY`, a tampered row). From memory after the first time.
 */
export async function signingKeyOf(applicationId: string): Promise<KeyObject | null> {
  const cached = signingKeys.get(applicationId);
  if (cached !== undefined) return cached;
  const [row] = await db
    .select({ blob: schema.applications.signingKeyEncrypted })
    .from(schema.applications)
    .where(eq(schema.applications.id, BigInt(applicationId)))
    .limit(1);
  if (row?.blob == null) return null;
  const key = decryptAppSigningKey(row.blob, BigInt(applicationId), keyring);
  if (key === null) return null;
  if (signingKeys.size >= MAX_CACHED_KEYS) {
    const oldest = signingKeys.keys().next().value;
    if (oldest !== undefined) signingKeys.delete(oldest);
  }
  signingKeys.set(applicationId, key);
  return key;
}
