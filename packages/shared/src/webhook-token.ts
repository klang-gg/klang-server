/**
 * An incoming webhook's token (Klang 0.0.23, docs/02, incoming webhooks: the token).
 *
 * The token is the only authorization a webhook URL carries, and the people who manage it
 * can copy the URL again whenever they want (as in Discord). So it can't be stored as a
 * hash: it's stored **encrypted**, with AES-256-GCM and a key only the API has
 * (`WEBHOOK_TOKEN_KEY`). A leaked database without the key gives no token.
 *
 * The stored blob is `[version (1 byte)][nonce (12)][ciphertext][tag (16)]`. The version
 * byte says which key encrypted it, so the key can be rotated later without rewriting
 * anything: a new key gets the next version, and the old one stays readable while it's in
 * the keyring. The webhook's id goes in as additional authenticated data: a blob copied
 * onto another webhook's row doesn't decrypt.
 *
 * Server only (it uses `node:crypto`): published in `@klang/shared/server-only`. Pure: the
 * key is an argument, so the tests need no environment.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** Random bytes in a token: 48, which base64url writes in exactly 64 characters. */
export const WEBHOOK_TOKEN_BYTES = 48;
/** The version of the current key (`WEBHOOK_TOKEN_KEY`). The next key would be 2. */
export const WEBHOOK_TOKEN_KEY_VERSION = 1;

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ALGORITHM = 'aes-256-gcm';

/** The keys that can decrypt, by version. Encrypting always uses `current`. */
export interface WebhookTokenKeyring {
  readonly current: { readonly version: number; readonly key: Buffer };
  readonly previous?: ReadonlyMap<number, Buffer> | undefined;
}

/**
 * Any keyring of this shape: the webhook tokens' (`WEBHOOK_TOKEN_KEY`) and, since 0.0.26, the
 * applications' Ed25519 private keys' (`APP_SIGNING_KEY_KEY`, app-signing-key.ts).
 */
export type SecretKeyring = WebhookTokenKeyring;

/** A new token: 48 random bytes in base64url (64 characters, URL safe without escaping). */
export function generateWebhookToken(): string {
  return randomBytes(WEBHOOK_TOKEN_BYTES).toString('base64url');
}

/** Whether a string can be a token at all: 64 base64url characters. Anything else is a 404. */
export function looksLikeWebhookToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{64}$/.test(value);
}

/**
 * The key from the environment: 32 bytes in base64. Throws if it isn't exactly that (the
 * environment check uses it, so a wrong key stops the API from starting).
 */
export function parseWebhookTokenKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== base64.trim()) {
    throw new Error('WEBHOOK_TOKEN_KEY must be 32 bytes in base64');
  }
  return key;
}

/** A keyring with a single key, the usual case. */
export function webhookTokenKeyring(key: Buffer): WebhookTokenKeyring {
  return { current: { version: WEBHOOK_TOKEN_KEY_VERSION, key } };
}

function associatedData(webhookId: bigint): string {
  return `webhook:${webhookId.toString()}`;
}

/**
 * A secret sealed for its row: `[version][nonce][ciphertext][tag]` (AES-256-GCM), with
 * `associated` (which row it belongs to) authenticated but not stored. The one format of the
 * webhook tokens and the applications' signing keys.
 */
export function sealSecret(plaintext: Buffer, associated: string, keyring: SecretKeyring): Buffer {
  const { version, key } = keyring.current;
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(associated, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([version]), nonce, ciphertext, cipher.getAuthTag()]);
}

/**
 * The secret back, or `null` if it can't be read: an unknown key version, a blob too short, or
 * one that doesn't authenticate (tampered, another row's, another key). Never throws.
 */
export function openSecret(
  blob: Uint8Array,
  associated: string,
  keyring: SecretKeyring,
): Buffer | null {
  const data = Buffer.from(blob);
  if (data.length < 1 + NONCE_BYTES + TAG_BYTES + 1) return null;
  const version = data[0] ?? -1;
  const key =
    version === keyring.current.version ? keyring.current.key : keyring.previous?.get(version);
  if (key === undefined) return null;

  const nonce = data.subarray(1, 1 + NONCE_BYTES);
  const tag = data.subarray(data.length - TAG_BYTES);
  const ciphertext = data.subarray(1 + NONCE_BYTES, data.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(associated, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
}

/** Encrypts a webhook's token for its row (`webhooks.token_encrypted`). */
export function encryptWebhookToken(
  token: string,
  webhookId: bigint,
  keyring: WebhookTokenKeyring,
): Buffer {
  return sealSecret(Buffer.from(token, 'utf8'), associatedData(webhookId), keyring);
}

/**
 * The token back from its row, or `null` if it can't be read: an unknown key version, a
 * blob too short, or one that doesn't authenticate (tampered, another webhook's, another
 * key). Never throws: whoever calls answers a 404 the same way as for a wrong token.
 */
export function decryptWebhookToken(
  blob: Uint8Array,
  webhookId: bigint,
  keyring: WebhookTokenKeyring,
): string | null {
  return openSecret(blob, associatedData(webhookId), keyring)?.toString('utf8') ?? null;
}

/**
 * Whether the token in a URL is the webhook's, in constant time. Both sides are hashed
 * first so the comparison takes the same time whatever the length of what was sent
 * (`timingSafeEqual` needs equal lengths, and an early length check would tell it).
 */
export function webhookTokenMatches(expected: string, given: string): boolean {
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(given, 'utf8').digest();
  return timingSafeEqual(a, b);
}
