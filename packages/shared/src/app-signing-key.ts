/**
 * An application's Ed25519 key pair, for the interactions sent to its URL (Klang 0.0.26; docs/12,
 * 6.2; docs/02, `applications`).
 *
 * Discord signs every `POST` to an interactions URL with the application's private key, and the
 * bot checks `X-Signature-Ed25519` over `X-Signature-Timestamp + body` with the public key the
 * portal shows (`verify_key`, 32 bytes in hex). Klang does the same, so libraries such as
 * `discord-interactions` verify our requests unchanged:
 *
 * - `verify_key` is public and stored in clear;
 * - the private key is stored **encrypted** (`signing_key_encrypted`), sealed exactly like the
 *   webhook tokens (`sealSecret`, webhook-token.ts: AES-256-GCM, a version byte for rotating) with
 *   a key only the API has, `APP_SIGNING_KEY_KEY`, and the application's id as additional data (a
 *   blob copied onto another application's row doesn't open);
 * - the pair is made when it's first needed (the portal's General tab, saving a URL): the
 *   applications of 0.0.25 have none, and a migration can't make Ed25519 keys.
 *
 * Server only (`node:crypto`, no dependency): published in `@klang/shared/server-only`. Pure: the
 * key is an argument, so the tests need no environment.
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

import { openSecret, sealSecret, type SecretKeyring } from './webhook-token.js';

/** The version of the current `APP_SIGNING_KEY_KEY`. The next key would be 2. */
export const APP_SIGNING_KEY_KEY_VERSION = 1;

/** A public key in hex: 32 bytes, 64 characters, as Discord's portal shows it. */
export const VERIFY_KEY_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The key from the environment: 32 bytes in base64. Throws if it isn't exactly that (the
 * environment check uses it, so a wrong key stops the API from starting).
 */
export function parseAppSigningKeyKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32 || key.toString('base64') !== base64.trim()) {
    throw new Error('APP_SIGNING_KEY_KEY must be 32 bytes in base64');
  }
  return key;
}

/** A keyring with a single key, the usual case. */
export function appSigningKeyring(key: Buffer): SecretKeyring {
  return { current: { version: APP_SIGNING_KEY_KEY_VERSION, key } };
}

function associatedData(applicationId: bigint): string {
  return `app-signing-key:${applicationId.toString()}`;
}

/** The public key of a `KeyObject`, as `verify_key` stores it (raw, in hex). */
export function verifyKeyOf(key: KeyObject): string {
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('not an Ed25519 key');
  return Buffer.from(jwk.x, 'base64url').toString('hex');
}

/** A new pair: the public key for `verify_key`, and the private one (PKCS#8) to seal. */
export function generateAppSigningKey(): { verifyKey: string; privateKey: KeyObject } {
  const { privateKey } = generateKeyPairSync('ed25519');
  return { verifyKey: verifyKeyOf(privateKey), privateKey };
}

/** The private key sealed for its row (`applications.signing_key_encrypted`). */
export function encryptAppSigningKey(
  privateKey: KeyObject,
  applicationId: bigint,
  keyring: SecretKeyring,
): Buffer {
  const der = privateKey.export({ format: 'der', type: 'pkcs8' });
  return sealSecret(der, associatedData(applicationId), keyring);
}

/**
 * The private key back from its row, or `null` if it can't be opened (another key, another
 * application's blob, tampered). Never throws.
 */
export function decryptAppSigningKey(
  blob: Uint8Array,
  applicationId: bigint,
  keyring: SecretKeyring,
): KeyObject | null {
  const der = openSecret(blob, associatedData(applicationId), keyring);
  if (der === null) return null;
  try {
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

/**
 * The signature of a request to an interactions URL, as Discord makes it: Ed25519 over
 * `timestamp + body` (the exact bytes sent), in hex, for `X-Signature-Ed25519`; the timestamp (Unix
 * seconds, as text) goes in `X-Signature-Timestamp`.
 */
export function signInteraction(privateKey: KeyObject, timestamp: string, body: string): string {
  return sign(null, Buffer.from(timestamp + body, 'utf8'), privateKey).toString('hex');
}

/**
 * What a bot does with it, for the tests and for checking a URL: whether `signature` is
 * `verifyKey`'s over `timestamp + body`. Anything malformed is `false`.
 */
export function verifyInteractionSignature(
  verifyKey: string,
  signature: string,
  timestamp: string,
  body: string,
): boolean {
  if (!VERIFY_KEY_PATTERN.test(verifyKey) || !/^[0-9a-f]{128}$/.test(signature)) return false;
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(verifyKey, 'hex').toString('base64url') },
      format: 'jwk',
    });
    return verify(null, Buffer.from(timestamp + body, 'utf8'), key, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}
